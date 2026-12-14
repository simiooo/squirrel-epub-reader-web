import type { PdfPageRotation, PdfPageRotationMap, PdfViewport } from '../types/pdf';

export type PdfRotationDelta = -90 | 90 | 180;

/**
 * Normalizes any numeric angle to the nearest canonical PDF clockwise rotation (0 | 90 | 180 | 270).
 */
export function normalizePdfRotation(value: unknown): PdfPageRotation {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  const snapped = Math.round(value / 90) * 90;
  const mod = ((snapped % 360) + 360) % 360;
  if (mod === 90 || mod === 180 || mod === 270) {
    return mod;
  }
  return 0;
}

/**
 * Adds a relative clockwise delta (-90, 90, or 180) to an existing rotation.
 */
export function rotatePdfAngle(
  current: PdfPageRotation,
  delta: PdfRotationDelta
): PdfPageRotation {
  return normalizePdfRotation(current + delta);
}

/**
 * Returns true when a user rotation swaps page width and height (90° or 270°).
 */
export function isQuarterTurnRotation(rotation: PdfPageRotation): boolean {
  return rotation === 90 || rotation === 270;
}

/**
 * Computes the effective display viewport after applying a user-specified clockwise rotation
 * on top of a page's intrinsic (scale=1) viewport.
 */
export function getEffectivePdfViewport(
  intrinsicViewport: PdfViewport,
  userRotation: PdfPageRotation
): PdfViewport {
  const normalized = normalizePdfRotation(userRotation);
  const swapAxes = isQuarterTurnRotation(normalized);
  return {
    width: swapAxes ? intrinsicViewport.height : intrinsicViewport.width,
    height: swapAxes ? intrinsicViewport.width : intrinsicViewport.height,
    rotation: normalizePdfRotation((intrinsicViewport.rotation || 0) + normalized),
    scale: intrinsicViewport.scale,
  };
}

/**
 * Sanitizes an untrusted rotation record into a clean map containing only valid 1-based page
 * numbers with non-zero canonical rotations (90 | 180 | 270).
 */
export function sanitizePdfPageRotations(
  raw: unknown,
  maxPage?: number
): PdfPageRotationMap {
  if (!raw || typeof raw !== 'object') {
    return {};
  }

  const result: PdfPageRotationMap = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const pageNum = Number(key);
    if (!Number.isInteger(pageNum) || pageNum < 1) {
      continue;
    }
    if (typeof maxPage === 'number' && Number.isFinite(maxPage) && pageNum > maxPage) {
      continue;
    }
    const normalized = normalizePdfRotation(value);
    if (normalized !== 0) {
      result[pageNum] = normalized;
    }
  }
  return result;
}

/**
 * Serializes a rotation map into a clean string-keyed record for IndexedDB storage.
 */
export function serializePdfPageRotations(
  rotations: PdfPageRotationMap
): Record<string, PdfPageRotation> {
  const clean = sanitizePdfPageRotations(rotations);
  const record: Record<string, PdfPageRotation> = {};
  for (const [pageKey, angle] of Object.entries(clean)) {
    if (angle !== 0) {
      record[pageKey] = angle;
    }
  }
  return record;
}

/**
 * Returns a new rotation map with a single page's rotation updated (deleting the key when reset to 0).
 */
export function setPageRotationInMap(
  prev: PdfPageRotationMap,
  pageNumber: number,
  nextRotation: PdfPageRotation
): PdfPageRotationMap {
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    return prev;
  }
  const normalized = normalizePdfRotation(nextRotation);
  const current = prev[pageNumber] ?? 0;
  if (current === normalized) {
    return prev;
  }

  const next: PdfPageRotationMap = { ...prev };
  if (normalized === 0) {
    delete next[pageNumber];
  } else {
    next[pageNumber] = normalized;
  }
  return next;
}
