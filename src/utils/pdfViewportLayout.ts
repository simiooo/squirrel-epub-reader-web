import type { PdfViewport } from '../types/pdf';

export const PDF_PAGE_GAP = 16;
export const PDF_LIST_TOP_PADDING = 28;
export const PDF_LIST_BOTTOM_PADDING = 96;

export interface PdfPageMetrics {
  pageNumber: number;
  viewport: PdfViewport;
}

export interface PdfPageLayout {
  scale: number;
  pageCount: number;
  /** Y coordinate of each page's top edge inside scrollable content (px) */
  pageTops: number[];
  /** Rendered canvas height of each page, excluding page gap (px) */
  pageHeights: number[];
  /** Total scrollable content height including top & bottom padding (px) */
  totalHeight: number;
}

export interface PdfPositionAnchor {
  /** 1-based page number */
  page: number;
  /** Normalized intra-page offset [0, 1] */
  pageOffsetRatio: number;
}

export interface PdfZoomAnchor {
  /** 1-based page number at the focal point */
  page: number;
  /** Normalized vertical position within that page box [0, 1] */
  pageOffsetRatio: number;
  /** Constant unscaled pixel offset when focal point lies in gap or padding */
  extraPx: number;
  /** Distance (px) from the top of the viewport where this point should remain pinned */
  viewportY: number;
}

export interface PdfVisibleRange {
  /** 1-based first visible page */
  start: number;
  /** 1-based last visible page (inclusive) */
  end: number;
}

export const EMPTY_PDF_LAYOUT: PdfPageLayout = {
  scale: 1,
  pageCount: 0,
  pageTops: [],
  pageHeights: [],
  totalHeight: 0,
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function buildPdfPageLayout(
  pages: readonly PdfPageMetrics[],
  scale: number,
  options?: {
    pageGap?: number;
    topPadding?: number;
    bottomPadding?: number;
  }
): PdfPageLayout {
  const pageCount = pages.length;
  if (pageCount === 0) {
    return {
      scale,
      pageCount: 0,
      pageTops: [],
      pageHeights: [],
      totalHeight: 0,
    };
  }

  const pageGap = options?.pageGap ?? PDF_PAGE_GAP;
  const topPadding = options?.topPadding ?? PDF_LIST_TOP_PADDING;
  const bottomPadding = options?.bottomPadding ?? PDF_LIST_BOTTOM_PADDING;

  const pageTops = new Array<number>(pageCount);
  const pageHeights = new Array<number>(pageCount);

  let cursorY = topPadding;
  for (let i = 0; i < pageCount; i++) {
    const height = Math.max(1, pages[i].viewport.height * scale);
    pageTops[i] = cursorY;
    pageHeights[i] = height;
    cursorY += height + pageGap;
  }

  const totalHeight = Math.max(0, cursorY - pageGap + bottomPadding);

  return {
    scale,
    pageCount,
    pageTops,
    pageHeights,
    totalHeight,
  };
}

/**
 * Binary search returning the largest 0-based page index whose top edge is <= docY.
 * Returns 0 when docY is above page 0, and -1 when layout is empty.
 */
export function findPageIndexAtDocY(layout: PdfPageLayout, docY: number): number {
  const { pageCount, pageTops } = layout;
  if (pageCount === 0) return -1;
  if (docY <= pageTops[0]) return 0;

  let low = 0;
  let high = pageCount - 1;
  let best = 0;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (pageTops[mid] <= docY) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best;
}

export function computeVisiblePageRange(
  layout: PdfPageLayout,
  scrollTop: number,
  viewportHeight: number
): PdfVisibleRange {
  const { pageCount, pageTops, pageHeights } = layout;
  if (pageCount === 0) {
    return { start: 1, end: 1 };
  }

  const safeViewportH = Math.max(1, viewportHeight);
  const viewTop = Math.max(0, scrollTop);
  const viewBottom = viewTop + safeViewportH;

  let startIdx = findPageIndexAtDocY(layout, viewTop);
  if (
    startIdx < pageCount - 1 &&
    viewTop >= pageTops[startIdx] + pageHeights[startIdx]
  ) {
    startIdx += 1;
  }

  const endIdx = findPageIndexAtDocY(layout, Math.max(0, viewBottom - 1));
  const start = clamp(startIdx + 1, 1, pageCount);
  const end = clamp(Math.max(start, endIdx + 1), 1, pageCount);

  return { start, end };
}

/**
 * Computes the user's current reading page (page with largest visible height in viewport)
 * and its normalized intra-page offset ratio for progress persistence.
 */
export function computeReadingPosition(
  layout: PdfPageLayout,
  scrollTop: number,
  viewportHeight: number
): PdfPositionAnchor {
  const { pageCount, pageTops, pageHeights } = layout;
  if (pageCount === 0) {
    return { page: 1, pageOffsetRatio: 0 };
  }

  const safeScrollTop = Math.max(0, scrollTop);
  if (safeScrollTop <= pageTops[0]) {
    return { page: 1, pageOffsetRatio: 0 };
  }

  const safeViewportH = Math.max(1, viewportHeight);
  const viewTop = safeScrollTop;
  const viewBottom = viewTop + safeViewportH;
  const visible = computeVisiblePageRange(layout, safeScrollTop, safeViewportH);

  let bestIdx = visible.start - 1;
  let maxVisiblePx = -1;

  for (let p = visible.start; p <= visible.end; p++) {
    const idx = p - 1;
    const pageTop = pageTops[idx];
    const pageBottom = pageTop + pageHeights[idx];
    const overlap = Math.min(viewBottom, pageBottom) - Math.max(viewTop, pageTop);
    if (overlap > maxVisiblePx + 0.5) {
      maxVisiblePx = overlap;
      bestIdx = idx;
    }
  }

  const bestTop = pageTops[bestIdx];
  const bestHeight = pageHeights[bestIdx];
  const intraPx = Math.max(0, safeScrollTop - bestTop);
  const ratio = bestHeight > 0 ? clamp(intraPx / bestHeight, 0, 1) : 0;

  return {
    page: bestIdx + 1,
    pageOffsetRatio: ratio,
  };
}

export function computeScrollTopForReadingAnchor(
  layout: PdfPageLayout,
  anchor: PdfPositionAnchor,
  viewportHeight?: number
): number {
  const { pageCount, pageTops, pageHeights, totalHeight } = layout;
  if (pageCount === 0) return 0;

  const targetPage = clamp(Math.floor(anchor.page), 1, pageCount);
  const ratio = clamp(anchor.pageOffsetRatio, 0, 1);

  if (targetPage === 1 && ratio <= 0) {
    return 0;
  }

  const idx = targetPage - 1;
  const rawOffset = pageTops[idx] + ratio * pageHeights[idx];

  if (typeof viewportHeight === 'number' && Number.isFinite(viewportHeight)) {
    const maxScroll = Math.max(0, totalHeight - Math.max(0, viewportHeight));
    return clamp(rawOffset, 0, maxScroll);
  }

  return Math.max(0, rawOffset);
}

/**
 * Captures an exact focal point inside the current viewport so zooming or layout shifts
 * can relocate back to the same page and exact relative position within that page.
 */
export function captureZoomAnchor(
  layout: PdfPageLayout,
  scrollTop: number,
  viewportHeight: number,
  explicitViewportY?: number
): PdfZoomAnchor {
  const { pageCount, pageTops, pageHeights } = layout;
  if (pageCount === 0) {
    return { page: 1, pageOffsetRatio: 0, extraPx: 0, viewportY: 0 };
  }

  const safeScrollTop = Math.max(0, scrollTop);
  const safeViewportH = Math.max(0, viewportHeight);

  let viewportY: number;
  if (typeof explicitViewportY === 'number' && Number.isFinite(explicitViewportY)) {
    viewportY = clamp(explicitViewportY, 0, safeViewportH);
  } else if (safeScrollTop <= 2) {
    // At very top of document: pin top so page 1 does not drift downward when zooming in
    viewportY = 0;
  } else {
    // If aligned cleanly to a page top (e.g. right after goToPage / TOC click), preserve page top
    const nearTopIdx = findPageIndexAtDocY(layout, safeScrollTop + 4);
    if (nearTopIdx >= 0 && Math.abs(safeScrollTop - pageTops[nearTopIdx]) <= 4) {
      viewportY = 0;
    } else {
      viewportY = safeViewportH / 2;
    }
  }

  const docY = safeScrollTop + viewportY;

  if (docY <= pageTops[0]) {
    return {
      page: 1,
      pageOffsetRatio: 0,
      extraPx: docY - pageTops[0],
      viewportY,
    };
  }

  const idx = findPageIndexAtDocY(layout, docY);
  const pageTop = pageTops[idx];
  const pageHeight = pageHeights[idx];
  const pageBottom = pageTop + pageHeight;

  if (docY <= pageBottom) {
    const ratio = pageHeight > 0 ? clamp((docY - pageTop) / pageHeight, 0, 1) : 0;
    return {
      page: idx + 1,
      pageOffsetRatio: ratio,
      extraPx: 0,
      viewportY,
    };
  }

  // Focal point fell in the gap between page idx and page idx + 1
  if (idx + 1 < pageCount) {
    const distFromPrev = docY - pageBottom;
    const distToNext = pageTops[idx + 1] - docY;
    if (distToNext < distFromPrev) {
      return {
        page: idx + 2,
        pageOffsetRatio: 0,
        extraPx: -distToNext,
        viewportY,
      };
    }
    return {
      page: idx + 1,
      pageOffsetRatio: 1,
      extraPx: distFromPrev,
      viewportY,
    };
  }

  // Focal point fell in bottom padding past the last page
  return {
    page: pageCount,
    pageOffsetRatio: 1,
    extraPx: docY - pageBottom,
    viewportY,
  };
}

export function computeScrollTopForZoomAnchor(
  layout: PdfPageLayout,
  anchor: PdfZoomAnchor,
  viewportHeight: number,
  overrideViewportY?: number
): number {
  const { pageCount, pageTops, pageHeights, totalHeight } = layout;
  if (pageCount === 0) return 0;

  const idx = clamp(Math.floor(anchor.page) - 1, 0, pageCount - 1);
  const ratio = clamp(anchor.pageOffsetRatio, 0, 1);
  const targetViewportY =
    typeof overrideViewportY === 'number' && Number.isFinite(overrideViewportY)
      ? overrideViewportY
      : anchor.viewportY;

  const targetDocY = pageTops[idx] + ratio * pageHeights[idx] + anchor.extraPx;
  const maxScroll = Math.max(0, totalHeight - Math.max(0, viewportHeight));

  return clamp(targetDocY - targetViewportY, 0, maxScroll);
}
