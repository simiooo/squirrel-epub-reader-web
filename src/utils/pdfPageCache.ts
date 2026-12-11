interface CachedPageEntry {
  key: string;
  canvas: HTMLCanvasElement;
  cssWidth: number;
  cssHeight: number;
  timestamp: number;
}

/**
 * Lightweight LRU cache of rendered PDF page bitmaps keyed by pageNumber, scale, and devicePixelRatio.
 * Safe to instantiate per PdfReader mount so multiple readers never collide.
 */
export class PdfPageCacheManager {
  private cache = new Map<string, CachedPageEntry>();
  private maxCacheSize: number;

  constructor(maxCacheSize = 12) {
    this.maxCacheSize = maxCacheSize;
  }

  private buildKey(pageNumber: number, scale: number, pixelRatio: number): string {
    return `${pageNumber}@${scale.toFixed(3)}@${pixelRatio.toFixed(2)}`;
  }

  get(pageNumber: number, scale: number, pixelRatio: number): CachedPageEntry | null {
    const key = this.buildKey(pageNumber, scale, pixelRatio);
    const entry = this.cache.get(key);
    if (!entry) return null;

    entry.timestamp = Date.now();
    return entry;
  }

  set(
    pageNumber: number,
    scale: number,
    pixelRatio: number,
    sourceCanvas: HTMLCanvasElement,
    cssWidth: number,
    cssHeight: number
  ): void {
    const key = this.buildKey(pageNumber, scale, pixelRatio);

    if (this.cache.size >= this.maxCacheSize && !this.cache.has(key)) {
      this.evictOldest();
    }

    const copy = document.createElement('canvas');
    copy.width = sourceCanvas.width;
    copy.height = sourceCanvas.height;
    const ctx = copy.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(sourceCanvas, 0, 0);
    this.cache.set(key, {
      key,
      canvas: copy,
      cssWidth,
      cssHeight,
      timestamp: Date.now(),
    });
  }

  private evictOldest(): void {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;

    for (const [key, entry] of this.cache) {
      if (entry.timestamp < oldestTime) {
        oldestTime = entry.timestamp;
        oldestKey = key;
      }
    }

    if (oldestKey !== null) {
      const removed = this.cache.get(oldestKey);
      if (removed) {
        removed.canvas.width = 0;
        removed.canvas.height = 0;
      }
      this.cache.delete(oldestKey);
    }
  }

  clear(): void {
    for (const entry of this.cache.values()) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    }
    this.cache.clear();
  }

  clearCache(): void {
    this.clear();
  }
}

export const pdfPageCache = new PdfPageCacheManager();
