import type { PdfPageRotation } from '../types/pdf';

export interface CachedPageEntry {
  key: string;
  pageNumber: number;
  scale: number;
  pixelRatio: number;
  rotation: PdfPageRotation;
  canvas: HTMLCanvasElement;
  cssWidth: number;
  cssHeight: number;
  bytes: number;
  timestamp: number;
}

const DEFAULT_MAX_ENTRIES = 16;
const DEFAULT_MAX_BYTES = 96 * 1024 * 1024; // 96 MB RGBA bitmap budget

function releaseCanvasMemory(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Byte-budgeted LRU cache of raw rendered PDF.js page bitmaps keyed by
 * (pageNumber, scale, pixelRatio, rotation). Stores clean un-filtered bitmaps so theme
 * and scan-enhancement switches reprocess instantaneously without re-running PDF.js,
 * while strictly bounding GPU/RAM usage and pruning stale zoom scales.
 */
export class PdfPageCacheManager {
  private cache = new Map<string, CachedPageEntry>();
  private maxEntries: number;
  private maxBytes: number;
  private currentBytes = 0;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  private buildKey(
    pageNumber: number,
    scale: number,
    pixelRatio: number,
    rotation: PdfPageRotation = 0
  ): string {
    return `${pageNumber}@${scale.toFixed(3)}@${pixelRatio.toFixed(2)}@r${rotation}`;
  }

  get(
    pageNumber: number,
    scale: number,
    pixelRatio: number,
    rotation: PdfPageRotation = 0
  ): CachedPageEntry | null {
    const key = this.buildKey(pageNumber, scale, pixelRatio, rotation);
    const entry = this.cache.get(key);
    if (!entry) return null;

    // Refresh recency (Map insertion order = LRU order)
    entry.timestamp = Date.now();
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  has(
    pageNumber: number,
    scale: number,
    pixelRatio: number,
    rotation: PdfPageRotation = 0
  ): boolean {
    return this.cache.has(this.buildKey(pageNumber, scale, pixelRatio, rotation));
  }

  set(
    pageNumber: number,
    scale: number,
    pixelRatio: number,
    sourceCanvas: HTMLCanvasElement,
    cssWidth: number,
    cssHeight: number,
    rotation: PdfPageRotation = 0
  ): void {
    const width = sourceCanvas.width;
    const height = sourceCanvas.height;
    if (width <= 0 || height <= 0) return;

    const bytes = width * height * 4;
    if (bytes > this.maxBytes) {
      // Single bitmap exceeds entire budget; skip caching to avoid thrashing
      return;
    }

    const key = this.buildKey(pageNumber, scale, pixelRatio, rotation);

    // Free previous entry if overwriting the same key
    const existing = this.cache.get(key);
    if (existing) {
      this.removeEntry(existing);
    }

    while (
      this.cache.size > 0 &&
      (this.cache.size >= this.maxEntries || this.currentBytes + bytes > this.maxBytes)
    ) {
      this.evictOldest();
    }

    const copy = document.createElement('canvas');
    copy.width = width;
    copy.height = height;
    const ctx = copy.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      releaseCanvasMemory(copy);
      return;
    }

    ctx.drawImage(sourceCanvas, 0, 0);

    const entry: CachedPageEntry = {
      key,
      pageNumber,
      scale,
      pixelRatio,
      rotation,
      canvas: copy,
      cssWidth,
      cssHeight,
      bytes,
      timestamp: Date.now(),
    };

    this.cache.set(key, entry);
    this.currentBytes += bytes;
  }

  /**
   * Immediately frees cached bitmaps belonging to superseded zoom scales so
   * zooming never accumulates stale multi-resolution canvases in memory.
   */
  pruneOtherScales(activeScale: number, tolerance = 0.015): void {
    for (const entry of Array.from(this.cache.values())) {
      if (Math.abs(entry.scale - activeScale) > tolerance) {
        this.removeEntry(entry);
      }
    }
  }

  /**
   * Evicts cached bitmaps far outside the active reading window to keep idle RAM low.
   */
  pruneOutsideRange(minPage: number, maxPage: number): void {
    for (const entry of Array.from(this.cache.values())) {
      if (entry.pageNumber < minPage || entry.pageNumber > maxPage) {
        this.removeEntry(entry);
      }
    }
  }

  private removeEntry(entry: CachedPageEntry): void {
    this.cache.delete(entry.key);
    this.currentBytes = Math.max(0, this.currentBytes - entry.bytes);
    releaseCanvasMemory(entry.canvas);
  }

  private evictOldest(): void {
    // Map preserves insertion/refresh order, so first key is the least recently used
    const first = this.cache.values().next();
    if (!first.done && first.value) {
      this.removeEntry(first.value);
    }
  }

  clear(): void {
    for (const entry of this.cache.values()) {
      releaseCanvasMemory(entry.canvas);
    }
    this.cache.clear();
    this.currentBytes = 0;
  }

  clearCache(): void {
    this.clear();
  }
}

export const pdfPageCache = new PdfPageCacheManager();
