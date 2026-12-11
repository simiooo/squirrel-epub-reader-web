import type { ParsedChapter, ReadingProgress } from '../types';
import { clampNumber, clampPdfScale } from '../stores/readerSettingsStore';

export function sanitizeProgress(progress: ReadingProgress): ReadingProgress {
  const safeTotal = Math.round(clampNumber(progress.totalProgress, 0, 100, 0) * 100) / 100;
  const safePosition = Math.max(0, clampNumber(progress.currentPosition, 0, Number.MAX_SAFE_INTEGER, 0));
  const lastReadAt =
    progress.lastReadAt instanceof Date && !Number.isNaN(progress.lastReadAt.getTime())
      ? progress.lastReadAt
      : new Date();

  const sanitized: ReadingProgress = {
    bookId: progress.bookId,
    format: progress.format,
    currentChapter: progress.currentChapter ?? '',
    currentPosition: safePosition,
    lastReadAt,
    totalProgress: safeTotal,
    updatedAt:
      typeof progress.updatedAt === 'number' && Number.isFinite(progress.updatedAt)
        ? progress.updatedAt
        : Date.now(),
  };

  if (typeof progress.currentChapterIndex === 'number' && Number.isFinite(progress.currentChapterIndex)) {
    sanitized.currentChapterIndex = Math.max(0, Math.floor(progress.currentChapterIndex));
  }

  if (typeof progress.scrollRatio === 'number' && Number.isFinite(progress.scrollRatio)) {
    sanitized.scrollRatio = clampNumber(progress.scrollRatio, 0, 1, 0);
  }

  if (typeof progress.currentPage === 'number' && Number.isFinite(progress.currentPage)) {
    sanitized.currentPage = Math.max(1, Math.floor(progress.currentPage));
  }

  if (typeof progress.pageOffsetRatio === 'number' && Number.isFinite(progress.pageOffsetRatio)) {
    sanitized.pageOffsetRatio = clampNumber(progress.pageOffsetRatio, 0, 1, 0);
  }

  if (typeof progress.scale === 'number' && Number.isFinite(progress.scale)) {
    sanitized.scale = clampPdfScale(progress.scale);
  }

  return sanitized;
}

export function resolveRestoredEpubChapterIndex(
  saved: ReadingProgress | undefined,
  chapters: ParsedChapter[]
): number {
  if (!saved || chapters.length === 0) return 0;

  if (saved.currentChapter) {
    const byId = chapters.findIndex((ch) => ch.id === saved.currentChapter);
    if (byId >= 0) return byId;

    const byHref = chapters.findIndex((ch) => ch.href === saved.currentChapter);
    if (byHref >= 0) return byHref;
  }

  if (typeof saved.currentChapterIndex === 'number' && Number.isFinite(saved.currentChapterIndex)) {
    return Math.max(0, Math.min(Math.floor(saved.currentChapterIndex), chapters.length - 1));
  }

  return 0;
}

export function calculateEpubTotalProgress(
  chapterIndex: number,
  totalChapters: number,
  scrollRatio: number
): number {
  if (totalChapters <= 0) return 0;
  const clampedIdx = Math.max(0, Math.min(chapterIndex, totalChapters - 1));
  const clampedRatio = clampNumber(scrollRatio, 0, 1, 0);
  const progress = ((clampedIdx + clampedRatio) / totalChapters) * 100;
  return Math.min(100, Math.max(0, Math.round(progress * 100) / 100));
}

export interface RestoredPdfState {
  page: number;
  pageOffsetRatio: number;
  scale: number;
}

export function resolveRestoredPdfState(
  saved: ReadingProgress | undefined,
  pageCount: number,
  defaultScale: number
): RestoredPdfState {
  const safePageCount = Math.max(1, pageCount);
  const safeDefaultScale = clampPdfScale(defaultScale, 1.0);

  if (!saved) {
    return {
      page: 1,
      pageOffsetRatio: 0,
      scale: safeDefaultScale,
    };
  }

  let page = 1;
  if (typeof saved.currentPage === 'number' && Number.isFinite(saved.currentPage)) {
    page = Math.max(1, Math.min(Math.floor(saved.currentPage), safePageCount));
  } else if (saved.currentChapter?.startsWith('page-')) {
    const parsedPage = parseInt(saved.currentChapter.slice('page-'.length), 10);
    if (!Number.isNaN(parsedPage)) {
      page = Math.max(1, Math.min(parsedPage, safePageCount));
    }
  }

  const pageOffsetRatio =
    typeof saved.pageOffsetRatio === 'number' && Number.isFinite(saved.pageOffsetRatio)
      ? clampNumber(saved.pageOffsetRatio, 0, 1, 0)
      : 0;

  const scale =
    typeof saved.scale === 'number' && Number.isFinite(saved.scale)
      ? clampPdfScale(saved.scale, safeDefaultScale)
      : safeDefaultScale;

  return { page, pageOffsetRatio, scale };
}

export interface ProgressPersister {
  schedule: (progress: ReadingProgress) => void;
  saveNow: (progress: ReadingProgress) => Promise<void>;
  flush: () => Promise<void>;
  cancel: () => void;
}

/**
 * Coalesced, debounced, flush-on-exit progress persister.
 * Prevents high-frequency scroll/zoom events from hammering IndexedDB while guaranteeing
 * that the latest snapshot is never dropped on unmount, route exit, or tab hide.
 */
export function createProgressPersister(
  persistFn: (progress: ReadingProgress) => Promise<void>,
  debounceMs = 350
): ProgressPersister {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let pendingSnapshot: ReadingProgress | null = null;
  let inFlight: Promise<void> = Promise.resolve();

  const writeSnapshot = (snapshot: ReadingProgress): Promise<void> => {
    const sanitized = sanitizeProgress(snapshot);
    inFlight = inFlight
      .then(() => persistFn(sanitized))
      .catch((error) => {
        console.error('[ProgressPersister] Failed to persist reading progress:', error);
      });
    return inFlight;
  };

  const clearTimer = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  return {
    schedule(progress: ReadingProgress) {
      pendingSnapshot = progress;
      clearTimer();
      timerId = setTimeout(() => {
        timerId = null;
        if (pendingSnapshot) {
          const toSave = pendingSnapshot;
          pendingSnapshot = null;
          void writeSnapshot(toSave);
        }
      }, debounceMs);
    },

    async saveNow(progress: ReadingProgress) {
      clearTimer();
      pendingSnapshot = null;
      await writeSnapshot(progress);
    },

    async flush() {
      clearTimer();
      if (pendingSnapshot) {
        const toSave = pendingSnapshot;
        pendingSnapshot = null;
        await writeSnapshot(toSave);
      } else {
        await inFlight;
      }
    },

    cancel() {
      clearTimer();
      pendingSnapshot = null;
    },
  };
}
