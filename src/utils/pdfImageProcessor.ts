import type {
  EpubThemeId,
  PdfColorMode,
  PdfScanEnhanceMode,
} from '../stores/readerSettingsStore';
import { READER_THEME_SWATCHES } from '../theme/appTheme';

export interface PdfEyeCareOptions {
  themeId: EpubThemeId;
  colorMode: PdfColorMode;
  scanEnhance: PdfScanEnhanceMode;
}

export interface PdfPageProfile {
  p02: number;
  p50: number;
  p75: number;
  p90: number;
  p95: number;
  paperR: number;
  paperG: number;
  paperB: number;
  paperLuma: number;
  isLikelyScanned: boolean;
  isAlreadyDark: boolean;
  isPhotoPage: boolean;
}

const GRID_W = 24;
const GRID_H = 32;
const LUT_SIZE = 1024;

function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return (value + 0.5) | 0;
}

function percentileFromHistogram(hist: Uint32Array, total: number, ratio: number): number {
  if (total <= 0) return 0;
  const target = total * ratio;
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= target) return i;
  }
  return 255;
}

/**
 * Fast subsampled page profiler (< 1 ms):
 * - Computes luminance percentiles (p02, p50, p75, p90, p95)
 * - Measures paper tint (detects yellowed / blue-cast / gray scans)
 * - Distinguishes scanned pages, digital vector pages, dark slides, and full-page color photos
 *   using paper-cast-compensated chroma so heavily yellowed book scans are NOT misclassified as photos.
 */
export function analyzePdfPage(
  data: Uint8ClampedArray,
  width: number,
  height: number
): PdfPageProfile {
  const hist = new Uint32Array(256);
  const totalPixels = width * height;
  const step = Math.max(2, Math.floor(Math.sqrt(totalPixels / 5000)));

  let samples = 0;
  let pureWhiteCount = 0;
  let nearWhiteCount = 0;
  let midtoneCount = 0;

  for (let y = 0; y < height; y += step) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const idx = rowOffset + x * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const luma = (77 * r + 150 * g + 29 * b) >> 8;

      hist[luma]++;
      samples++;

      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      const chroma = maxC - minC;

      if (luma >= 251 && chroma <= 6) {
        pureWhiteCount++;
      } else if (luma >= 180 && luma < 251) {
        nearWhiteCount++;
      }

      if (luma >= 60 && luma <= 190) {
        midtoneCount++;
      }
    }
  }

  const p02 = percentileFromHistogram(hist, samples, 0.02);
  const p50 = percentileFromHistogram(hist, samples, 0.5);
  const p75 = percentileFromHistogram(hist, samples, 0.75);
  const p90 = percentileFromHistogram(hist, samples, 0.9);
  const p95 = percentileFromHistogram(hist, samples, 0.95);

  // Measure paper RGB from the top luminance band [p85..p98]
  const paperLow = Math.max(130, percentileFromHistogram(hist, samples, 0.85));
  const paperHigh = Math.max(paperLow, percentileFromHistogram(hist, samples, 0.98));

  let sumPaperR = 0;
  let sumPaperG = 0;
  let sumPaperB = 0;
  let paperSamples = 0;

  for (let y = 0; y < height; y += step) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const idx = rowOffset + x * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const luma = (77 * r + 150 * g + 29 * b) >> 8;
      if (luma >= paperLow && luma <= paperHigh) {
        sumPaperR += r;
        sumPaperG += g;
        sumPaperB += b;
        paperSamples++;
      }
    }
  }

  const paperR = paperSamples > 0 ? sumPaperR / paperSamples : p95;
  const paperG = paperSamples > 0 ? sumPaperG / paperSamples : p95;
  const paperB = paperSamples > 0 ? sumPaperB / paperSamples : p95;
  const paperLuma = 0.299 * paperR + 0.587 * paperG + 0.114 * paperB;

  const castR = paperR - paperLuma;
  const castG = paperG - paperLuma;
  const castB = paperB - paperLuma;
  const paperCastMag = Math.max(Math.abs(castR), Math.abs(castG), Math.abs(castB));

  // Measure residual colorfulness AFTER compensating for paper tint (yellowed paper ≠ color photo)
  let residualColorCount = 0;
  for (let y = 0; y < height; y += step) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const idx = rowOffset + x * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const weight = Math.min(1, Math.max(0, luma / Math.max(1, paperLuma)));
      const dR = r - luma - castR * weight;
      const dG = g - luma - castG * weight;
      const dB = b - luma - castB * weight;
      const resChroma = Math.max(Math.abs(dR), Math.abs(dG), Math.abs(dB));
      if (resChroma > 22) {
        residualColorCount++;
      }
    }
  }

  const safeSamples = Math.max(1, samples);
  const pureWhiteRatio = pureWhiteCount / safeSamples;
  const nearWhiteRatio = nearWhiteCount / safeSamples;
  const midtoneRatio = midtoneCount / safeSamples;
  const residualColorRatio = residualColorCount / safeSamples;

  const isAlreadyDark = p50 < 92 && p90 < 155;
  const isPhotoPage =
    !isAlreadyDark &&
    residualColorRatio > 0.34 &&
    pureWhiteRatio < 0.24 &&
    midtoneRatio > 0.36;

  // Detect scanned / uneven / yellowed / gray-paper / washed-out pages
  const hasGrayOrYellowPaper = p95 < 248 || paperCastMag > 5.5;
  const hasTexturedBackground = pureWhiteRatio < 0.4 && nearWhiteRatio > 0.3;
  const hasUnevenLighting = p50 > 135 && p95 - p75 > 11;
  const hasWashedOutInk = p50 > 135 && p02 > 24;

  const isLikelyScanned =
    !isAlreadyDark &&
    !isPhotoPage &&
    (hasGrayOrYellowPaper || hasTexturedBackground || hasUnevenLighting || hasWashedOutInk);

  return {
    p02,
    p50,
    p75,
    p90,
    p95,
    paperR,
    paperG,
    paperB,
    paperLuma,
    isLikelyScanned,
    isAlreadyDark,
    isPhotoPage,
  };
}

/**
 * Estimates a smooth 24x32 local paper-illumination map to level book-spine
 * shadows, page curvature darkening, and scanner edge vignetting while clamping
 * dark figures/images so embedded illustrations are never bleached.
 */
function buildLocalBackgroundGrid(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  globalWhite: number
): Float32Array {
  const grid = new Float32Array(GRID_W * GRID_H);
  const miniHist = new Uint32Array(32);
  const minAllowedWhite = Math.max(145, globalWhite * 0.68);
  const stride = Math.max(2, Math.floor(Math.min(width, height) / 360));

  for (let gy = 0; gy < GRID_H; gy++) {
    const y0 = Math.floor((gy * height) / GRID_H);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / GRID_H));

    for (let gx = 0; gx < GRID_W; gx++) {
      const x0 = Math.floor((gx * width) / GRID_W);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / GRID_W));

      miniHist.fill(0);
      let count = 0;

      for (let y = y0; y < y1; y += stride) {
        const rowOffset = y * width * 4;
        for (let x = x0; x < x1; x += stride) {
          const idx = rowOffset + x * 4;
          const luma = (77 * data[idx] + 150 * data[idx + 1] + 29 * data[idx + 2]) >> 8;
          miniHist[luma >> 3]++;
          count++;
        }
      }

      if (count === 0) {
        grid[gy * GRID_W + gx] = globalWhite;
        continue;
      }

      // 88th percentile bin inside this cell estimates local paper luminance
      const target = count * 0.88;
      let acc = 0;
      let bin = 31;
      for (let b = 0; b < 32; b++) {
        acc += miniHist[b];
        if (acc >= target) {
          bin = b;
          break;
        }
      }
      const estimated = Math.min(255, bin * 8 + 4);
      // Protect dark images/banners from being treated as shadowed white paper
      grid[gy * GRID_W + gx] = estimated < minAllowedWhite ? globalWhite : estimated;
    }
  }

  // Two-pass separable 3-tap blur [0.25, 0.5, 0.25] for seamless spine-shadow leveling
  const temp = new Float32Array(GRID_W * GRID_H);
  for (let pass = 0; pass < 2; pass++) {
    // Horizontal
    for (let gy = 0; gy < GRID_H; gy++) {
      const row = gy * GRID_W;
      for (let gx = 0; gx < GRID_W; gx++) {
        const left = grid[row + (gx > 0 ? gx - 1 : 0)];
        const center = grid[row + gx];
        const right = grid[row + (gx < GRID_W - 1 ? gx + 1 : GRID_W - 1)];
        temp[row + gx] = 0.25 * left + 0.5 * center + 0.25 * right;
      }
    }
    // Vertical
    for (let gy = 0; gy < GRID_H; gy++) {
      const topRow = (gy > 0 ? gy - 1 : 0) * GRID_W;
      const midRow = gy * GRID_W;
      const botRow = (gy < GRID_H - 1 ? gy + 1 : GRID_H - 1) * GRID_W;
      for (let gx = 0; gx < GRID_W; gx++) {
        grid[midRow + gx] = 0.25 * temp[topRow + gx] + 0.5 * temp[midRow + gx] + 0.25 * temp[botRow + gx];
      }
    }
  }

  return grid;
}

/**
 * Builds a 1024-entry tone-shaping LUT:
 * - Smoothly lifts near-white paper speckles & bleed-through above `bgKnee` to clean 1.0
 * - Applies gentle ink gamma (`gamma > 1`) so faint/washed-out scanned text becomes crisp
 */
function buildToneLut(gamma: number, bgKnee: number): Float32Array {
  const lut = new Float32Array(LUT_SIZE);
  const invSpan = 1 / Math.max(0.01, bgKnee);
  for (let i = 0; i < LUT_SIZE; i++) {
    const t = i / (LUT_SIZE - 1);
    if (t >= bgKnee) {
      lut[i] = 1;
    } else {
      const normalized = t * invSpan;
      // Smooth hermite shoulder near the paper knee so anti-aliased text edges stay natural
      const shaped = Math.pow(normalized, gamma);
      lut[i] = shaped;
    }
  }
  return lut;
}

/**
 * Applies eye-care & scanned-PDF adaptive pixel post-processing directly onto
 * a rendered PDF 2D canvas.
 *
 * - Light eye-care themes (paper / light / sage): removes scanner gray/yellowing
 *   and spine shadows, sharpens washed-out ink, and maps paper→matte eye-care surface
 *   while preserving natural hues of charts, highlights, and photos.
 * - Dark eye-care theme (dark): performs hue-preserving luminance inversion onto
 *   warm low-halation charcoal (#23211E) with warm sand ink (#D0C9BD), erasing scan
 *   background noise and spine streaks while keeping colored annotations recognizable
 *   and protecting full-page photos/covers from negative inversion.
 */
export function applyPdfEyeCareToCanvas(
  canvas: HTMLCanvasElement,
  options: PdfEyeCareOptions
): PdfPageProfile | null {
  if (options.colorMode === 'original') {
    return null;
  }

  const width = canvas.width;
  const height = canvas.height;
  if (width <= 0 || height <= 0) {
    return null;
  }

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return null;
  }

  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;
  const profile = analyzePdfPage(data, width, height);

  const swatch = READER_THEME_SWATCHES[options.themeId] ?? READER_THEME_SWATCHES.paper;
  const isDark = swatch.isDark;
  const paperTarget = swatch.pdfPaperRgb;
  const inkTarget = swatch.pdfInkRgb;

  // 1. Protect already-dark slides & full-page color photos/covers from awkward inversion
  const protectPhoto =
    profile.isAlreadyDark || (profile.isPhotoPage && options.scanEnhance !== 'strong');

  if (protectPhoto) {
    const gainR = isDark ? 0.84 : options.themeId === 'paper' ? 0.98 : options.themeId === 'sage' ? 0.95 : 0.97;
    const gainG = isDark ? 0.82 : options.themeId === 'paper' ? 0.96 : options.themeId === 'sage' ? 0.98 : 0.97;
    const gainB = isDark ? 0.77 : options.themeId === 'paper' ? 0.92 : options.themeId === 'sage' ? 0.94 : 0.95;

    for (let i = 0; i < data.length; i += 4) {
      data[i] = clampByte(data[i] * gainR);
      data[i + 1] = clampByte(data[i + 1] * gainG);
      data[i + 2] = clampByte(data[i + 2] * gainB);
    }

    ctx.putImageData(imageData, 0, 0);
    return profile;
  }

  const useScanEnhance =
    options.scanEnhance === 'strong' ||
    (options.scanEnhance === 'auto' && profile.isLikelyScanned);

  const isStrong = options.scanEnhance === 'strong';

  // Target tonal endpoints:
  // Light themes: t=0 -> inkTarget, t=1 -> paperTarget
  // Dark theme:   t=0 (ink) -> inkTarget (warm sand), t=1 (paper) -> paperTarget (warm charcoal)
  const lowR = inkTarget.r;
  const lowG = inkTarget.g;
  const lowB = inkTarget.b;
  const spanR = paperTarget.r - inkTarget.r;
  const spanG = paperTarget.g - inkTarget.g;
  const spanB = paperTarget.b - inkTarget.b;

  // 2. Fast single-pass eye-care transform for crisp digital PDFs
  if (!useScanEnhance) {
    const chromaScale = isDark ? 0.84 : 0.92;
    const inv255 = 1 / 255;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];

      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const t = y * inv255;

      const dR = r - y;
      const dG = g - y;
      const dB = b - y;

      const baseR = lowR + t * spanR;
      const baseG = lowG + t * spanG;
      const baseB = lowB + t * spanB;

      data[i] = clampByte(baseR + dR * chromaScale);
      data[i + 1] = clampByte(baseG + dG * chromaScale);
      data[i + 2] = clampByte(baseB + dB * chromaScale);
    }

    ctx.putImageData(imageData, 0, 0);
    return profile;
  }

  // 3. Adaptive Scanned-PDF Pipeline:
  //    Local illumination leveling + yellow/gray cast removal + paper denoising + ink crispness
  const globalWhite = Math.max(165, Math.min(255, profile.p95));
  const bgGrid = buildLocalBackgroundGrid(data, width, height, globalWhite);

  const effectiveBlack = isStrong
    ? Math.min(96, Math.max(4, profile.p02 + 8))
    : Math.min(72, Math.max(0, profile.p02 - 4));

  const whiteMargin = isStrong ? 0.91 : 0.96;
  const bgKnee = isStrong ? 0.89 : 0.945;
  const inkGamma = isStrong ? 1.36 : 1.18;
  const toneLut = buildToneLut(inkGamma, bgKnee);

  const castStrength = isStrong ? 0.98 : 0.82;
  const castR = (profile.paperR - profile.paperLuma) * castStrength;
  const castG = (profile.paperG - profile.paperLuma) * castStrength;
  const castB = (profile.paperB - profile.paperLuma) * castStrength;

  const baseChromaScale = isDark ? 0.82 : 0.9;
  const noiseChromaThreshold = isStrong ? 18 : 13;

  // Precompute horizontal bilinear grid lookup for every x column
  const gx0Arr = new Int32Array(width);
  const gx1Arr = new Int32Array(width);
  const fxArr = new Float32Array(width);
  const maxGx = GRID_W - 1;
  const maxGy = GRID_H - 1;

  for (let x = 0; x < width; x++) {
    const u = ((x + 0.5) / width) * GRID_W - 0.5;
    const gx0 = u <= 0 ? 0 : u >= maxGx ? maxGx : Math.floor(u);
    const gx1 = gx0 < maxGx ? gx0 + 1 : maxGx;
    gx0Arr[x] = gx0;
    gx1Arr[x] = gx1;
    fxArr[x] = u <= 0 ? 0 : u >= maxGx ? 0 : u - gx0;
  }

  for (let y = 0; y < height; y++) {
    const v = ((y + 0.5) / height) * GRID_H - 0.5;
    const gy0 = v <= 0 ? 0 : v >= maxGy ? maxGy : Math.floor(v);
    const gy1 = gy0 < maxGy ? gy0 + 1 : maxGy;
    const fy = v <= 0 ? 0 : v >= maxGy ? 0 : v - gy0;
    const invFy = 1 - fy;

    const gridRow0 = gy0 * GRID_W;
    const gridRow1 = gy1 * GRID_W;
    const rowOffset = y * width * 4;

    for (let x = 0; x < width; x++) {
      const idx = rowOffset + x * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];

      const gx0 = gx0Arr[x];
      const gx1 = gx1Arr[x];
      const fx = fxArr[x];

      const wTop = bgGrid[gridRow0 + gx0] * (1 - fx) + bgGrid[gridRow0 + gx1] * fx;
      const wBot = bgGrid[gridRow1 + gx0] * (1 - fx) + bgGrid[gridRow1 + gx1] * fx;
      const localWhite = (wTop * invFy + wBot * fy) * whiteMargin;

      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const denom = localWhite - effectiveBlack;
      const rawT = denom > 14 ? (luma - effectiveBlack) / denom : luma / 255;
      const clampedT = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
      const shapedT = toneLut[(clampedT * (LUT_SIZE - 1) + 0.5) | 0];

      // Neutralize scanner yellow/blue cast proportionally to how close pixel is to paper
      const dR = r - luma - castR * clampedT;
      const dG = g - luma - castG * clampedT;
      const dB = b - luma - castB * clampedT;

      // Suppress faint color speckle on cleaned paper background while preserving real highlights/stamps
      const absR = dR < 0 ? -dR : dR;
      const absG = dG < 0 ? -dG : dG;
      const absB = dB < 0 ? -dB : dB;
      const chromaMag = absR > absG ? (absR > absB ? absR : absB) : absG > absB ? absG : absB;

      let chromaScale = baseChromaScale;
      if (shapedT > 0.93 && chromaMag < noiseChromaThreshold) {
        chromaScale = 0;
      }

      const baseR = lowR + shapedT * spanR;
      const baseG = lowG + shapedT * spanG;
      const baseB = lowB + shapedT * spanB;

      data[idx] = clampByte(baseR + dR * chromaScale);
      data[idx + 1] = clampByte(baseG + dG * chromaScale);
      data[idx + 2] = clampByte(baseB + dB * chromaScale);
    }
  }

  ctx.putImageData(imageData, 0, 0);
  return profile;
}
