import type { PDFPageProxy } from 'pdfjs-dist';

export interface PdfPageProvider {
  getPage: (pageNumber: number) => Promise<PDFPageProxy | null>;
}

export interface PageLeaseHandle {
  page: PDFPageProxy | null;
  /** Idempotent release; safe to call multiple times or in finally blocks */
  release: (immediate?: boolean) => void;
}

interface PageLease {
  pageNumber: number;
  refCount: number;
  page: PDFPageProxy | null;
  pending: Promise<PDFPageProxy | null> | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

interface ActivePageTask {
  cancel: () => void;
  done: Promise<void>;
}

interface QueuedRenderJob {
  id: number;
  pageNumber: number;
  priority: number;
  signal: AbortSignal;
  execute: () => Promise<void>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
  onAbort: () => void;
}

export class RenderAbortedError extends Error {
  constructor() {
    super('PDF render job aborted');
    this.name = 'RenderAbortedError';
  }
}

const DEFAULT_MAX_CONCURRENCY = 2;
const PAGE_CLEANUP_GRACE_MS = 1200;

/**
 * Coordinates PDF.js page lifecycle, reference-counted cleanup, strict per-page
 * FIFO render serialization, and priority-scheduled concurrency for a single PdfReader.
 *
 * Race-condition guarantees under rapid mount/unmount/remount:
 * 1. Atomic tail-chain per-page mutex: registering the next task synchronously before
 *    awaiting the previous task's teardown guarantees A -> B -> C never overlap even
 *    under StrictMode double-mount or rapid virtualization boundary bouncing.
 * 2. Idempotent ref-counted PDFPageProxy leasing: `page.cleanup()` only runs when
 *    `refCount === 0` and no in-flight `getPage` promise remains.
 * 3. Instant O(k) queue eviction on `AbortSignal` so unmounted pages never touch PDF.js.
 */
export class PdfRenderCoordinator {
  private provider: PdfPageProvider;
  private maxConcurrency: number;
  private destroyed = false;

  private leases = new Map<number, PageLease>();
  private activePageTasks = new Map<number, ActivePageTask>();
  private queue: QueuedRenderJob[] = [];
  private activeWorkers = 0;
  private nextJobId = 1;

  constructor(provider: PdfPageProvider, maxConcurrency = DEFAULT_MAX_CONCURRENCY) {
    this.provider = provider;
    this.maxConcurrency = Math.max(1, maxConcurrency);
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  /**
   * Acquires a reference-counted lease on a PDFPageProxy and returns an idempotent
   * `release()` handle so callers can never double-release or leak a refCount.
   */
  async acquirePage(pageNumber: number): Promise<PageLeaseHandle> {
    if (this.destroyed) {
      return { page: null, release: () => {} };
    }

    let lease = this.leases.get(pageNumber);
    if (!lease) {
      lease = {
        pageNumber,
        refCount: 0,
        page: null,
        pending: null,
        cleanupTimer: null,
      };
      this.leases.set(pageNumber, lease);
    }

    if (lease.cleanupTimer !== null) {
      clearTimeout(lease.cleanupTimer);
      lease.cleanupTimer = null;
    }

    // Increment synchronously before awaiting so no concurrent release/cleanup can drop this lease
    lease.refCount += 1;
    let released = false;
    const release = (immediate = false) => {
      if (released) return;
      released = true;
      this.releasePage(pageNumber, immediate);
    };

    if (lease.page) {
      return { page: lease.page, release };
    }

    if (!lease.pending) {
      const targetLease = lease;
      targetLease.pending = this.provider
        .getPage(pageNumber)
        .then((page) => {
          targetLease.pending = null;
          if (this.destroyed) {
            if (page) {
              try {
                page.cleanup();
              } catch {
                // ignore
              }
            }
            return null;
          }
          targetLease.page = page;
          return page;
        })
        .catch((err) => {
          targetLease.pending = null;
          throw err;
        });
    }

    try {
      const page = await lease.pending;
      if (this.destroyed) {
        release(true);
        return { page: null, release: () => {} };
      }
      return { page, release };
    } catch (error) {
      release(true);
      throw error;
    }
  }

  private releasePage(pageNumber: number, immediate = false): void {
    const lease = this.leases.get(pageNumber);
    if (!lease) return;

    lease.refCount = Math.max(0, lease.refCount - 1);
    if (lease.refCount > 0 || lease.pending !== null) return;

    const finalizeCleanup = () => {
      lease.cleanupTimer = null;
      if (lease.refCount > 0 || lease.pending !== null) return;
      if (this.leases.get(pageNumber) === lease) {
        this.leases.delete(pageNumber);
      }
      if (lease.page) {
        try {
          lease.page.cleanup();
        } catch {
          // ignore
        }
        lease.page = null;
      }
    };

    if (immediate || this.destroyed) {
      if (lease.cleanupTimer !== null) {
        clearTimeout(lease.cleanupTimer);
      }
      finalizeCleanup();
      return;
    }

    if (lease.cleanupTimer === null) {
      lease.cleanupTimer = setTimeout(finalizeCleanup, PAGE_CLEANUP_GRACE_MS);
    }
  }

  /**
   * Immediately cleans up any idle (refCount === 0) PDFPageProxy instances outside
   * `[minPage, maxPage]` so PDF.js releases internal decoded images/fonts promptly.
   */
  cleanupOutsideRange(minPage: number, maxPage: number): void {
    for (const [pageNum, lease] of this.leases) {
      if (pageNum < minPage || pageNum > maxPage) {
        if (lease.refCount === 0 && lease.pending === null) {
          if (lease.cleanupTimer !== null) {
            clearTimeout(lease.cleanupTimer);
            lease.cleanupTimer = null;
          }
          this.leases.delete(pageNum);
          if (lease.page) {
            try {
              lease.page.cleanup();
            } catch {
              // ignore
            }
            lease.page = null;
          }
        }
      }
    }
  }

  /**
   * Updates queued job priorities dynamically as the user scrolls so pages closest
   * to the current viewport always render first.
   */
  reprioritize(centerPage: number): void {
    for (const job of this.queue) {
      job.priority = Math.abs(job.pageNumber - centerPage);
    }
  }

  /**
   * Schedules a cancellable, concurrency-limited, strictly FIFO per-page serialized render job.
   * Lower `priority` numbers run first (0 = visible viewport page).
   */
  scheduleRender(
    pageNumber: number,
    priority: number,
    signal: AbortSignal,
    taskFn: (registerCancel: (cancel: () => void) => void) => Promise<void>
  ): Promise<void> {
    if (this.destroyed || signal.aborted) {
      return Promise.reject(new RenderAbortedError());
    }

    return new Promise<void>((resolve, reject) => {
      const jobId = this.nextJobId++;

      const onAbort = () => {
        const idx = this.queue.findIndex((item) => item.id === jobId);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
          signal.removeEventListener('abort', onAbort);
          reject(new RenderAbortedError());
        }
      };

      const job: QueuedRenderJob = {
        id: jobId,
        pageNumber,
        priority,
        signal,
        resolve,
        reject,
        onAbort,
        execute: async () => {
          signal.removeEventListener('abort', onAbort);

          if (this.destroyed || signal.aborted) {
            throw new RenderAbortedError();
          }

          // Atomic FIFO tail-chain: capture previous entry AND install ours synchronously
          // BEFORE awaiting `previous.done`, so A -> B -> C can never wake up concurrently.
          const previous = this.activePageTasks.get(pageNumber);

          let activeCancel: (() => void) | null = null;
          let resolveDone!: () => void;
          const done = new Promise<void>((r) => {
            resolveDone = r;
          });

          const taskEntry: ActivePageTask = {
            cancel: () => {
              activeCancel?.();
            },
            done,
          };
          this.activePageTasks.set(pageNumber, taskEntry);

          const abortRunning = () => {
            activeCancel?.();
          };
          signal.addEventListener('abort', abortRunning, { once: true });

          try {
            if (previous) {
              try {
                previous.cancel();
              } catch {
                // ignore
              }
              await previous.done.catch(() => {});
            }

            if (this.destroyed || signal.aborted) {
              throw new RenderAbortedError();
            }

            await taskFn((cancelFn) => {
              activeCancel = cancelFn;
              if (signal.aborted || this.destroyed) {
                cancelFn();
              }
            });
          } finally {
            signal.removeEventListener('abort', abortRunning);
            if (this.activePageTasks.get(pageNumber) === taskEntry) {
              this.activePageTasks.delete(pageNumber);
            }
            resolveDone();
          }
        },
      };

      signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(job);
      this.pumpQueue();
    });
  }

  private pumpQueue(): void {
    while (!this.destroyed && this.activeWorkers < this.maxConcurrency && this.queue.length > 0) {
      // Pick job with lowest priority (closest to current viewport)
      let bestIdx = 0;
      for (let i = 1; i < this.queue.length; i++) {
        if (this.queue[i].priority < this.queue[bestIdx].priority) {
          bestIdx = i;
        }
      }

      const [job] = this.queue.splice(bestIdx, 1);
      if (job.signal.aborted) {
        job.signal.removeEventListener('abort', job.onAbort);
        job.reject(new RenderAbortedError());
        continue;
      }

      this.activeWorkers += 1;
      void job
        .execute()
        .then(
          () => job.resolve(),
          (err) => job.reject(err)
        )
        .finally(() => {
          this.activeWorkers -= 1;
          this.pumpQueue();
        });
    }
  }

  destroy(): void {
    this.destroyed = true;

    // Abort all queued jobs immediately
    while (this.queue.length > 0) {
      const job = this.queue.pop()!;
      job.signal.removeEventListener('abort', job.onAbort);
      job.reject(new RenderAbortedError());
    }

    // Cancel all in-flight page tasks
    for (const active of this.activePageTasks.values()) {
      try {
        active.cancel();
      } catch {
        // ignore
      }
    }
    this.activePageTasks.clear();

    // Release all PDFPageProxy leases
    for (const lease of this.leases.values()) {
      if (lease.cleanupTimer !== null) {
        clearTimeout(lease.cleanupTimer);
        lease.cleanupTimer = null;
      }
      if (lease.page) {
        try {
          lease.page.cleanup();
        } catch {
          // ignore
        }
        lease.page = null;
      }
    }
    this.leases.clear();
  }
}
