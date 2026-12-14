import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Space,
  Typography,
  Slider,
  Spin,
  Tooltip,
  Input,
  InputNumber,
  Divider,
  Empty,
  Segmented,
  Switch,
  theme,
  Tree,
} from 'antd';
import type { TreeDataNode } from 'antd';
import {
  HomeOutlined,
  MenuOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
  FullscreenOutlined,
  FullscreenExitOutlined,
  SearchOutlined,
  ColumnWidthOutlined,
  LeftOutlined,
  RightOutlined,
  AimOutlined,
  BookOutlined,
  CheckOutlined,
  DragOutlined,
  SelectOutlined,
  BorderHorizontalOutlined,
  RotateLeftOutlined,
  RotateRightOutlined,
  RetweetOutlined,
  UndoOutlined,
} from '@ant-design/icons';
import { createPdfParser, type PdfParser } from '../utils/pdfParser';
import { PdfPageCacheManager } from '../utils/pdfPageCache';
import { PdfRenderCoordinator } from '../utils/pdfRenderCoordinator';
import {
  buildPdfPageLayout,
  captureZoomAnchor,
  computeReadingPosition,
  computeScrollTopForReadingAnchor,
  computeScrollTopForZoomAnchor,
  computeVisiblePageRange,
  EMPTY_PDF_LAYOUT,
  type PdfPageLayout,
  type PdfPageMetrics,
  type PdfPositionAnchor,
  type PdfZoomAnchor,
} from '../utils/pdfViewportLayout';
import { PdfPage, type PdfPageRenderMode } from './PdfPage';
import { FloatingWidget, FloatingDragGrip } from './FloatingWidget';
import { ReaderErrorDisplay } from './ReaderErrorDisplay';
import { BookLoadError, normalizeBookError } from '../utils/bookErrors';
import {
  useReaderSettingsStore,
  PDF_SCALE_MIN,
  PDF_SCALE_MAX,
  PDF_SCALE_STEP,
  clampPdfScale,
  type EpubThemeId,
  type PdfScanEnhanceMode,
} from '../stores/readerSettingsStore';
import { READER_THEME_SWATCHES } from '../theme/appTheme';
import {
  createProgressPersister,
  resolveRestoredPdfState,
} from '../utils/readingProgress';
import {
  getEffectivePdfViewport,
  isQuarterTurnRotation,
  rotatePdfAngle,
  sanitizePdfPageRotations,
  setPageRotationInMap,
  type PdfRotationDelta,
} from '../utils/pdfPageRotation';
import { generateChecksum } from '../utils/bookHash';
import {
  saveProgress,
  getProgress,
  getPdfPageRotations,
  savePdfPageRotations,
} from '../db';
import type {
  ParsedPdf,
  PdfOutlineItem,
  PdfPageRotation,
  PdfPageRotationMap,
  PdfViewport,
} from '../types/pdf';
import type { Book, ReadingProgress } from '../types';

const { Text } = Typography;
const { useToken } = theme;

interface PdfReaderProps {
  book: Book;
  onClose: () => void;
}

type PageInfo = PdfPageMetrics;

/** Render only visible viewport pages plus this many pages above and below */
const RENDER_OFFSET_PAGES = 2;
/** Hysteresis band: keep already-rendered pages alive until beyond this offset to avoid boundary thrashing */
const KEEP_OFFSET_PAGES = 3;
/** Mount one extra shell page beyond the hysteresis band to keep fling scrolling seamless */
const MOUNT_OFFSET_PAGES = KEEP_OFFSET_PAGES + 1;
/** Keep decoded raw bitmaps in LRU cache within this page margin around viewport */
const CACHE_KEEP_OFFSET_PAGES = 5;
/** Idle delay before committing the final crisp PDF.js render */
const ZOOM_RENDER_DEBOUNCE_MS = 160;
/** Time constant for interruptible, frame-rate independent zoom smoothing */
const ZOOM_ANIMATION_TAU_MS = 48;
const ZOOM_ANIMATION_SNAP = 0.0005;
/** Debounce delay before persisting default zoom scale to settings store */
const ZOOM_PERSIST_DEBOUNCE_MS = 300;
/** Delay after last scroll event before considering scroll settled */
const SCROLL_SETTLE_MS = 110;
const ZOOM_PRESETS = [0.75, 1.0, 1.25, 1.5, 2.0];
const THEME_LIST: EpubThemeId[] = ['paper', 'light', 'sage', 'dark'];

function filterPdfOutline(items: PdfOutlineItem[], query: string): PdfOutlineItem[] {
  const lower = query.toLowerCase();
  const result: PdfOutlineItem[] = [];
  for (const item of items) {
    const matchedChildren = item.items.length > 0 ? filterPdfOutline(item.items, query) : [];
    if (item.title.toLowerCase().includes(lower) || matchedChildren.length > 0) {
      result.push({
        ...item,
        items: matchedChildren,
      });
    }
  }
  return result;
}

export const PdfReader: React.FC<PdfReaderProps> = ({ book, onClose }) => {
  const { t } = useTranslation();
  const { token } = useToken();

  const readerSettings = useReaderSettingsStore((state) => state.settings);
  const setEpubTheme = useReaderSettingsStore((state) => state.setEpubTheme);
  const setPdfDefaultScale = useReaderSettingsStore((state) => state.setPdfDefaultScale);
  const setPdfColorMode = useReaderSettingsStore((state) => state.setPdfColorMode);
  const setPdfScanEnhance = useReaderSettingsStore((state) => state.setPdfScanEnhance);
  const setTocWidgetMode = useReaderSettingsStore((state) => state.setTocWidgetMode);
  const setTocWidgetPosition = useReaderSettingsStore((state) => state.setTocWidgetPosition);
  const setControlWidgetMode = useReaderSettingsStore((state) => state.setControlWidgetMode);
  const setControlWidgetPosition = useReaderSettingsStore((state) => state.setControlWidgetPosition);
  const resetFloatingPositions = useReaderSettingsStore((state) => state.resetFloatingPositions);

  const activeSwatch = READER_THEME_SWATCHES[readerSettings.epubTheme] ?? READER_THEME_SWATCHES.paper;

  const [pdfData, setPdfData] = useState<ParsedPdf | null>(null);
  const [renderCoordinator, setRenderCoordinator] = useState<PdfRenderCoordinator | null>(null);
  const [pageCache, setPageCache] = useState<PdfPageCacheManager | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<BookLoadError | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  const [scale, setScale] = useState<number>(() =>
    clampPdfScale(readerSettings.pdfDefaultScale, 1.0)
  );
  const [targetScale, setTargetScale] = useState<number>(() =>
    clampPdfScale(readerSettings.pdfDefaultScale, 1.0)
  );
  const [isZoomAnimating, setIsZoomAnimating] = useState(false);
  const [renderScale, setRenderScale] = useState<number>(() =>
    clampPdfScale(readerSettings.pdfDefaultScale, 1.0)
  );
  const [pageInfos, setPageInfos] = useState<PageInfo[]>([]);
  const [pageRotations, setPageRotations] = useState<PdfPageRotationMap>({});
  const [currentPage, setCurrentPage] = useState(1);
  const [scrubPage, setScrubPage] = useState<number | null>(null);
  const [visibleRange, setVisibleRange] = useState<{ start: number; end: number }>({
    start: 1,
    end: 1,
  });
  const [isScrolling, setIsScrolling] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [outlineSearch, setOutlineSearch] = useState('');
  const [activeWidget, setActiveWidget] = useState<'toc' | 'control'>('control');
  const [interactionMode, setInteractionMode] = useState<'pan' | 'select'>('pan');
  const [isPanning, setIsPanning] = useState(false);
  const [panXDisplay, setPanXDisplay] = useState(0);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  const pageInfosRef = useRef<PageInfo[]>([]);
  const effectivePageInfosRef = useRef<PageInfo[]>([]);
  const pageRotationsRef = useRef<PdfPageRotationMap>({});
  const bookHashRef = useRef<string>(book.checksum?.trim() || '');
  const rotationSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const pdfDataRef = useRef<ParsedPdf | null>(null);
  const scaleRef = useRef(scale);
  const targetScaleRef = useRef(targetScale);
  const defaultScaleRef = useRef(readerSettings.pdfDefaultScale);
  const committedLayoutRef = useRef<PdfPageLayout>(EMPTY_PDF_LAYOUT);
  const lastViewportSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const positionRef = useRef<PdfPositionAnchor>({ page: 1, pageOffsetRatio: 0 });
  const isRestoredRef = useRef(false);
  const isProgrammaticScrollRef = useRef(false);
  const expectedScrollTopRef = useRef<number | null>(null);
  const programmaticUnlockRaf1Ref = useRef<number | null>(null);
  const programmaticUnlockRaf2Ref = useRef<number | null>(null);
  const pendingInitialRestoreRef = useRef<PdfPositionAnchor | null>(null);
  const pendingZoomAnchorRef = useRef<PdfZoomAnchor | null>(null);
  const zoomSessionAnchorRef = useRef<PdfZoomAnchor | null>(null);
  const persisterRef = useRef(createProgressPersister(saveProgress, 350));

  const coordinatorRef = useRef<PdfRenderCoordinator | null>(null);
  const pageCacheRef = useRef<PdfPageCacheManager | null>(null);
  const isScrollingRef = useRef(false);
  const scrollSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomRenderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomAnimationRafRef = useRef<number | null>(null);
  const zoomCommitPendingRef = useRef(false);
  const zoomFocalRef = useRef<{ viewportX?: number; viewportY?: number } | undefined>(undefined);
  const zoomPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelPanRafRef = useRef<number | null>(null);
  const wheelPanDeltaRef = useRef(0);
  const wheelPanSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const effectivePageInfos = useMemo<PageInfo[]>(() => {
    if (pageInfos.length === 0) return pageInfos;
    if (Object.keys(pageRotations).length === 0) return pageInfos;
    return pageInfos.map((info) => {
      const rot = pageRotations[info.pageNumber] ?? 0;
      if (rot === 0) return info;
      return {
        pageNumber: info.pageNumber,
        viewport: getEffectivePdfViewport(info.viewport, rot),
      };
    });
  }, [pageInfos, pageRotations]);

  const layout = useMemo(
    () => buildPdfPageLayout(effectivePageInfos, scale),
    [effectivePageInfos, scale]
  );
  const isZooming =
    Math.abs(targetScale - renderScale) >= 0.001 || Math.abs(targetScale - scale) >= 0.001;

  const panXRef = useRef(0);
  const panDragRef = useRef<{
    active: boolean;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    latestClientX: number;
    latestClientY: number;
    originPanX: number;
    originScrollOffset: number;
    moved: boolean;
    rafId: number | null;
  }>({
    active: false,
    pointerId: -1,
    startClientX: 0,
    startClientY: 0,
    latestClientX: 0,
    latestClientY: 0,
    originPanX: 0,
    originScrollOffset: 0,
    moved: false,
    rafId: null,
  });
  const panCleanupRef = useRef<(() => void) | null>(null);

  const getMaxPanX = useCallback((forScale: number): number => {
    const viewportW = contentRef.current?.clientWidth ?? window.innerWidth;
    const currentInfo = effectivePageInfosRef.current[Math.max(0, positionRef.current.page - 1)];
    const pageW = (currentInfo?.viewport.width ?? 600) * forScale;
    const minVisible = Math.min(160, pageW * 0.35);
    const hardLimit = Math.max(0, (viewportW + pageW) / 2 - minVisible);
    const comfortableLimit = Math.max(0, (pageW - viewportW) / 2) + viewportW * 0.42;
    return Math.round(Math.min(hardLimit, comfortableLimit));
  }, []);

  const applyPanX = useCallback(
    (nextRawPanX: number, options?: { syncState?: boolean; forScale?: number }) => {
      const maxPan = getMaxPanX(options?.forScale ?? scaleRef.current);
      const clamped = Math.round(Math.min(maxPan, Math.max(-maxPan, nextRawPanX)));
      panXRef.current = clamped;
      contentRef.current?.style.setProperty('--pdf-pan-x', `${clamped}px`);
      if (options?.syncState) {
        setPanXDisplay((prev) => (prev === clamped ? prev : clamped));
      }
      return clamped;
    },
    [getMaxPanX]
  );

  const resetPanX = useCallback(() => {
    applyPanX(0, { syncState: true });
  }, [applyPanX]);

  const cancelProgrammaticUnlock = useCallback(() => {
    if (programmaticUnlockRaf1Ref.current !== null) {
      cancelAnimationFrame(programmaticUnlockRaf1Ref.current);
      programmaticUnlockRaf1Ref.current = null;
    }
    if (programmaticUnlockRaf2Ref.current !== null) {
      cancelAnimationFrame(programmaticUnlockRaf2Ref.current);
      programmaticUnlockRaf2Ref.current = null;
    }
  }, []);

  const applyProgrammaticScroll = useCallback(
    (scrollEl: HTMLDivElement, targetScrollTop: number): number => {
      cancelProgrammaticUnlock();
      isProgrammaticScrollRef.current = true;
      scrollEl.scrollTop = targetScrollTop;
      const applied = scrollEl.scrollTop;
      expectedScrollTopRef.current = applied;

      programmaticUnlockRaf1Ref.current = requestAnimationFrame(() => {
        programmaticUnlockRaf1Ref.current = null;
        programmaticUnlockRaf2Ref.current = requestAnimationFrame(() => {
          programmaticUnlockRaf2Ref.current = null;
          isProgrammaticScrollRef.current = false;
          expectedScrollTopRef.current = null;
        });
      });

      return applied;
    },
    [cancelProgrammaticUnlock]
  );

  // Clean up all timers, animation frames, and pointer listeners on unmount
  useEffect(() => {
    return () => {
      cancelProgrammaticUnlock();
      if (scrollSettleTimerRef.current) clearTimeout(scrollSettleTimerRef.current);
      if (zoomRenderTimerRef.current) clearTimeout(zoomRenderTimerRef.current);
      if (zoomAnimationRafRef.current !== null) cancelAnimationFrame(zoomAnimationRafRef.current);
      if (zoomPersistTimerRef.current) clearTimeout(zoomPersistTimerRef.current);
      if (wheelPanSyncTimerRef.current) clearTimeout(wheelPanSyncTimerRef.current);
      if (wheelPanRafRef.current !== null) cancelAnimationFrame(wheelPanRafRef.current);
      if (panDragRef.current.rafId !== null) cancelAnimationFrame(panDragRef.current.rafId);
      if (panCleanupRef.current) {
        panCleanupRef.current();
        panCleanupRef.current = null;
      }
    };
  }, [cancelProgrammaticUnlock]);

  const handleViewportPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!e.isPrimary) return;

      const isMiddleMouse = e.pointerType === 'mouse' && e.button === 1;
      const isLeftOrTouch = e.pointerType !== 'mouse' || e.button === 0;
      const allowPan =
        interactionMode === 'pan'
          ? isLeftOrTouch || isMiddleMouse
          : isMiddleMouse || (isLeftOrTouch && e.altKey);

      if (!allowPan) return;

      // Do not hijack buttons, inputs, links, or native vertical scrollbar
      if (
        e.target instanceof Element &&
        e.target.closest('button, a, input, textarea, select, [role="button"]')
      ) {
        return;
      }

      const scrollEl = scrollContainerRef.current;
      if (scrollEl) {
        const rect = scrollEl.getBoundingClientRect();
        if (e.clientX >= rect.left + scrollEl.clientWidth) {
          return;
        }
      }

      if (isMiddleMouse) {
        e.preventDefault();
      }

      if (panCleanupRef.current) {
        panCleanupRef.current();
        panCleanupRef.current = null;
      }

      panDragRef.current = {
        active: true,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        latestClientX: e.clientX,
        latestClientY: e.clientY,
        originPanX: panXRef.current,
        originScrollOffset: scrollContainerRef.current?.scrollTop ?? 0,
        moved: false,
        rafId: null,
      };

      // Coalesce high-frequency pointermove events to at most 1 DOM/scroll update per animation frame
      const flushDragFrame = () => {
        const drag = panDragRef.current;
        drag.rafId = null;
        if (!drag.active) return;

        const dx = drag.latestClientX - drag.startClientX;
        const dy = drag.latestClientY - drag.startClientY;

        applyPanX(drag.originPanX + dx);

        if (scrollContainerRef.current) {
          const nextScroll = Math.max(0, drag.originScrollOffset - dy);
          scrollContainerRef.current.scrollTop = nextScroll;
        }
      };

      const onPointerMove = (ev: PointerEvent) => {
        const drag = panDragRef.current;
        if (!drag.active || drag.pointerId !== ev.pointerId) return;

        drag.latestClientX = ev.clientX;
        drag.latestClientY = ev.clientY;

        if (!drag.moved) {
          const dx = ev.clientX - drag.startClientX;
          const dy = ev.clientY - drag.startClientY;
          if (Math.hypot(dx, dy) < 3) return;
          drag.moved = true;
          zoomSessionAnchorRef.current = null;
          cancelProgrammaticUnlock();
          isProgrammaticScrollRef.current = false;
          expectedScrollTopRef.current = null;
          setIsPanning(true);
          window.getSelection()?.removeAllRanges();
        }

        if (drag.rafId === null) {
          drag.rafId = requestAnimationFrame(flushDragFrame);
        }
      };

      const onPointerUp = (ev: PointerEvent) => {
        const drag = panDragRef.current;
        if (!drag.active || drag.pointerId !== ev.pointerId) return;

        if (drag.rafId !== null) {
          cancelAnimationFrame(drag.rafId);
          drag.rafId = null;
        }

        const wasMoved = drag.moved;
        if (wasMoved) {
          const dx = ev.clientX - drag.startClientX;
          const dy = ev.clientY - drag.startClientY;
          applyPanX(drag.originPanX + dx);
          if (scrollContainerRef.current) {
            scrollContainerRef.current.scrollTop = Math.max(0, drag.originScrollOffset - dy);
          }
        }

        drag.active = false;
        drag.moved = false;

        if (panCleanupRef.current) {
          panCleanupRef.current();
          panCleanupRef.current = null;
        }

        if (wasMoved) {
          setIsPanning(false);
          setPanXDisplay(panXRef.current);
        }
      };

      window.addEventListener('pointermove', onPointerMove, { passive: true });
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);

      panCleanupRef.current = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
      };
    },
    [interactionMode, applyPanX, cancelProgrammaticUnlock]
  );

  useEffect(() => {
    pageInfosRef.current = pageInfos;
  }, [pageInfos]);

  useEffect(() => {
    effectivePageInfosRef.current = effectivePageInfos;
  }, [effectivePageInfos]);

  useEffect(() => {
    pageRotationsRef.current = pageRotations;
  }, [pageRotations]);

  useEffect(() => {
    pdfDataRef.current = pdfData;
  }, [pdfData]);

  useEffect(() => {
    scaleRef.current = scale;
  }, [scale]);

  useEffect(() => {
    defaultScaleRef.current = readerSettings.pdfDefaultScale;
  }, [readerSettings.pdfDefaultScale]);

  const buildProgressSnapshot = useCallback(
    (page: number, pageOffsetRatio: number, currentScale: number): ReadingProgress | null => {
      const totalPages = pdfDataRef.current?.pageCount ?? pageInfosRef.current.length;
      if (totalPages <= 0) return null;

      const clampedPage = Math.max(1, Math.min(Math.floor(page), totalPages));
      const clampedRatio = Math.min(1, Math.max(0, pageOffsetRatio));
      const safeScale = clampPdfScale(currentScale, 1.0);
      const totalProgress = Math.min(
        100,
        Math.max(
          0,
          ((clampedPage - 1 + Math.max(clampedRatio, clampedPage === totalPages ? 1 : 0)) /
            totalPages) *
            100
        )
      );
      const displayProgress = Math.max(totalProgress, (clampedPage / totalPages) * 100);
      const pageHeight =
        (effectivePageInfosRef.current[clampedPage - 1]?.viewport.height ?? 0) * safeScale;

      return {
        bookId: book.id,
        format: 'pdf',
        currentChapter: `page-${clampedPage}`,
        currentPage: clampedPage,
        currentPosition: Math.round(clampedRatio * pageHeight),
        pageOffsetRatio: clampedRatio,
        scale: safeScale,
        lastReadAt: new Date(),
        totalProgress: Math.min(100, Math.round(displayProgress * 100) / 100),
        updatedAt: Date.now(),
      };
    },
    [book.id]
  );

  // Isolated PDF loader + saved progress restoration (StrictMode-safe)
  useEffect(() => {
    let cancelled = false;
    const parser: PdfParser = createPdfParser();
    const cache = new PdfPageCacheManager(16, 96 * 1024 * 1024);
    const coordinator = new PdfRenderCoordinator(
      { getPage: (pageNumber: number) => parser.getPage(pageNumber) },
      2
    );
    const persister = persisterRef.current;

    coordinatorRef.current = coordinator;
    pageCacheRef.current = cache;

    const loadPdf = async () => {
      isRestoredRef.current = false;
      isProgrammaticScrollRef.current = true;
      expectedScrollTopRef.current = null;
      committedLayoutRef.current = EMPTY_PDF_LAYOUT;
      pendingInitialRestoreRef.current = null;
      pendingZoomAnchorRef.current = null;
      zoomSessionAnchorRef.current = null;
      zoomCommitPendingRef.current = false;
      zoomFocalRef.current = undefined;
      setIsZoomAnimating(false);
      if (zoomAnimationRafRef.current !== null) {
        cancelAnimationFrame(zoomAnimationRafRef.current);
        zoomAnimationRafRef.current = null;
      }

      setLoading(true);
      setLoadError(null);
      setPdfData(null);
      setRenderCoordinator(null);
      setPageCache(null);
      setPageInfos([]);
      setPageRotations({});
      pageRotationsRef.current = {};
      effectivePageInfosRef.current = [];

      try {
        const fileHash = book.checksum?.trim() || (await generateChecksum(book.file));
        if (cancelled) return;
        bookHashRef.current = fileHash;

        const [parsed, savedProgress, savedRotations] = await Promise.all([
          parser.load(book.file, { extractCover: false, parseOutline: true }),
          getProgress(book.id).catch((err) => {
            console.warn('[PdfReader] Failed to read saved progress:', err);
            return undefined;
          }),
          getPdfPageRotations(fileHash).catch((err) => {
            console.warn('[PdfReader] Failed to read saved PDF page rotations:', err);
            return {} as PdfPageRotationMap;
          }),
        ]);

        if (cancelled) return;

        const restored = resolveRestoredPdfState(
          savedProgress,
          parsed.pageCount,
          defaultScaleRef.current
        );

        // Probe ONLY page 1 + a tiny window around the restored page for near-instant open
        const firstLease = await coordinator.acquirePage(1);
        let defaultViewport: PdfViewport;
        try {
          if (cancelled) return;
          const firstPage = firstLease.page;
          if (!firstPage) {
            throw new BookLoadError({
              code: 'PDF_PAGE_LOAD_FAILED',
              stage: 'load_pages',
              format: 'pdf',
              message: 'Unable to load page 1 from PDF document',
              diagnostics: { bookId: book.id },
            });
          }
          const firstVp = firstPage.getViewport({ scale: 1.0 });
          defaultViewport = {
            width: firstVp.width,
            height: firstVp.height,
            rotation: firstVp.rotation,
            scale: 1.0,
          };
        } finally {
          firstLease.release();
        }

        const infos: PageInfo[] = Array.from({ length: parsed.pageCount }, (_, idx) => ({
          pageNumber: idx + 1,
          viewport: { ...defaultViewport },
        }));

        const initialProbeStart = Math.max(2, restored.page - 2);
        const initialProbeEnd = Math.min(parsed.pageCount, restored.page + 3);
        const probePages: number[] = [];
        for (let p = initialProbeStart; p <= initialProbeEnd; p++) {
          probePages.push(p);
        }

        await Promise.all(
          probePages.map(async (pageNum) => {
            if (cancelled) return;
            const pageLease = await coordinator.acquirePage(pageNum);
            try {
              const p = pageLease.page;
              if (!p || cancelled) return;
              const vp = p.getViewport({ scale: 1.0 });
              infos[pageNum - 1] = {
                pageNumber: pageNum,
                viewport: {
                  width: vp.width,
                  height: vp.height,
                  rotation: vp.rotation,
                  scale: 1.0,
                },
              };
            } finally {
              pageLease.release();
            }
          })
        );

        if (cancelled) return;

        const restoredRotations = sanitizePdfPageRotations(savedRotations, parsed.pageCount);
        const initialEffectiveInfos: PageInfo[] =
          Object.keys(restoredRotations).length === 0
            ? infos
            : infos.map((info) => {
                const rot = restoredRotations[info.pageNumber] ?? 0;
                return rot === 0
                  ? info
                  : {
                      pageNumber: info.pageNumber,
                      viewport: getEffectivePdfViewport(info.viewport, rot),
                    };
              });

        pdfDataRef.current = parsed;
        pageInfosRef.current = infos;
        pageRotationsRef.current = restoredRotations;
        effectivePageInfosRef.current = initialEffectiveInfos;
        scaleRef.current = restored.scale;
        targetScaleRef.current = restored.scale;
        positionRef.current = {
          page: restored.page,
          pageOffsetRatio: restored.pageOffsetRatio,
        };
        pendingInitialRestoreRef.current = {
          page: restored.page,
          pageOffsetRatio: restored.pageOffsetRatio,
        };

        const initialEnd = Math.min(parsed.pageCount, restored.page + 1);
        setPdfData(parsed);
        setRenderCoordinator(coordinator);
        setPageCache(cache);
        setPageInfos(infos);
        setPageRotations(restoredRotations);
        setScale(restored.scale);
        setTargetScale(restored.scale);
        setRenderScale(restored.scale);
        setCurrentPage(restored.page);
        setVisibleRange({ start: restored.page, end: initialEnd });
      } catch (error) {
        if (cancelled) return;
        const normalized = normalizeBookError(error, {
          code: 'PDF_CORRUPTED',
          stage: 'load_document',
          format: 'pdf',
          diagnostics: {
            bookId: book.id,
            fileSize: book.file?.size,
            mimeType: book.file?.type || undefined,
          },
        });
        console.error('[PdfReader] Failed to load PDF:', normalized);
        setLoadError(normalized);
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void loadPdf();

    return () => {
      cancelled = true;
      void persister.flush();
      coordinator.destroy();
      cache.clear();
      if (coordinatorRef.current === coordinator) {
        coordinatorRef.current = null;
      }
      if (pageCacheRef.current === cache) {
        pageCacheRef.current = null;
      }
      void parser.destroy();
    };
  }, [book.id, book.file, book.checksum, retryToken]);

  const updateVisibleRangeAndPrune = useCallback(
    (range: { start: number; end: number }, pruneNow = false) => {
      setVisibleRange((prev) =>
        prev.start === range.start && prev.end === range.end ? prev : range
      );

      const centerPage = Math.round((range.start + range.end) / 2);
      coordinatorRef.current?.reprioritize(centerPage);

      if (pruneNow) {
        coordinatorRef.current?.cleanupOutsideRange(
          Math.max(1, range.start - KEEP_OFFSET_PAGES),
          range.end + KEEP_OFFSET_PAGES
        );
        pageCacheRef.current?.pruneOutsideRange(
          Math.max(1, range.start - CACHE_KEEP_OFFSET_PAGES),
          range.end + CACHE_KEEP_OFFSET_PAGES
        );
      }
    },
    []
  );

  // Synchronously restore initial reading progress & relocate to exact page/position on zoom or mixed-size page updates
  useLayoutEffect(() => {
    committedLayoutRef.current = layout;

    if (loading || layout.pageCount === 0) {
      return;
    }

    const scrollEl = scrollContainerRef.current;
    if (!scrollEl) {
      return;
    }

    const viewportH = scrollEl.clientHeight || window.innerHeight;
    lastViewportSizeRef.current = {
      width: scrollEl.clientWidth || window.innerWidth,
      height: viewportH,
    };

    // 1. Initial saved progress restoration right after PDF load commits
    if (pendingInitialRestoreRef.current) {
      const restoreTarget = pendingInitialRestoreRef.current;
      pendingInitialRestoreRef.current = null;
      pendingZoomAnchorRef.current = null;
      zoomSessionAnchorRef.current = null;

      const targetOffset = computeScrollTopForReadingAnchor(layout, restoreTarget, viewportH);
      const appliedOffset = applyProgrammaticScroll(scrollEl, targetOffset);

      const initialRange = computeVisiblePageRange(layout, appliedOffset, viewportH);
      const restoredPos = computeReadingPosition(layout, appliedOffset, viewportH);
      positionRef.current = restoredPos;
      setCurrentPage((prev) => (prev === restoredPos.page ? prev : restoredPos.page));
      updateVisibleRangeAndPrune(initialRange, false);
      isRestoredRef.current = true;
      return;
    }

    // 2. Relocate to exact current reading page & intra-page focal point after zoom or page-height refinement
    const zoomAnchor = pendingZoomAnchorRef.current;
    if (zoomAnchor) {
      if (!isZoomAnimating) {
        pendingZoomAnchorRef.current = null;
      }

      const targetOffset = computeScrollTopForZoomAnchor(layout, zoomAnchor, viewportH);
      const appliedOffset = applyProgrammaticScroll(scrollEl, targetOffset);

      const range = computeVisiblePageRange(layout, appliedOffset, viewportH);
      const pos = computeReadingPosition(layout, appliedOffset, viewportH);
      positionRef.current = pos;
      setCurrentPage((prev) => (prev === pos.page ? prev : pos.page));
      updateVisibleRangeAndPrune(range, false);

      if (!isZoomAnimating && isRestoredRef.current) {
        const snapshot = buildProgressSnapshot(pos.page, pos.pageOffsetRatio, layout.scale);
        if (snapshot) {
          persisterRef.current.schedule(snapshot);
        }
      }
    }

    if (!isZoomAnimating && panXRef.current !== 0) {
      applyPanX(panXRef.current, { syncState: true, forScale: layout.scale });
    }
  }, [
    layout,
    loading,
    isZoomAnimating,
    applyPanX,
    applyProgrammaticScroll,
    buildProgressSnapshot,
    updateVisibleRangeAndPrune,
  ]);

  // Keep reading page, intra-page position, visible pages, and horizontal pan aligned on window resize / fullscreen
  useEffect(() => {
    if (loading) return;
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      const currentLayout = committedLayoutRef.current;
      if (!isRestoredRef.current || currentLayout.pageCount === 0) return;

      const nextW = scrollEl.clientWidth;
      const nextH = scrollEl.clientHeight;
      if (nextW <= 0 || nextH <= 0) return;

      const prev = lastViewportSizeRef.current;
      if (Math.abs(nextW - prev.width) < 1 && Math.abs(nextH - prev.height) < 1) {
        return;
      }

      const prevH = prev.height > 0 ? prev.height : nextH;
      lastViewportSizeRef.current = { width: nextW, height: nextH };

      if (panXRef.current !== 0) {
        applyPanX(panXRef.current, { syncState: true });
      }

      let activeOffset = scrollEl.scrollTop;
      if (Math.abs(nextH - prevH) >= 1 && !pendingZoomAnchorRef.current) {
        const resizeAnchor = captureZoomAnchor(currentLayout, activeOffset, prevH);
        const targetViewportY = resizeAnchor.viewportY > 0 ? nextH / 2 : 0;
        const targetOffset = computeScrollTopForZoomAnchor(
          currentLayout,
          resizeAnchor,
          nextH,
          targetViewportY
        );
        if (Math.abs(targetOffset - activeOffset) >= 1) {
          activeOffset = applyProgrammaticScroll(scrollEl, targetOffset);
        }
        zoomSessionAnchorRef.current = null;
      }

      const range = computeVisiblePageRange(currentLayout, activeOffset, nextH);
      const pos = computeReadingPosition(currentLayout, activeOffset, nextH);
      positionRef.current = pos;
      setCurrentPage((prevPage) => (prevPage === pos.page ? prevPage : pos.page));
      updateVisibleRangeAndPrune(range, false);
    });

    observer.observe(scrollEl);
    return () => observer.disconnect();
  }, [loading, applyPanX, applyProgrammaticScroll, updateVisibleRangeAndPrune]);

  // Flush pending progress on tab hide / unload
  useEffect(() => {
    const persister = persisterRef.current;

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void persister.flush();
      }
    };

    const handlePageHide = () => {
      void persister.flush();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, []);

  const handleScroll = useCallback(() => {
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl || !isRestoredRef.current) {
      return;
    }

    const offset = scrollEl.scrollTop;

    if (isProgrammaticScrollRef.current) {
      if (
        expectedScrollTopRef.current !== null &&
        Math.abs(offset - expectedScrollTopRef.current) <= 2
      ) {
        return;
      }
      cancelProgrammaticUnlock();
      isProgrammaticScrollRef.current = false;
      expectedScrollTopRef.current = null;
    }

    // Any genuine user scroll ends the previous zoom anchor session
    zoomSessionAnchorRef.current = null;

    const currentLayout = committedLayoutRef.current;
    if (currentLayout.pageCount === 0) return;

    const viewportH = scrollEl.clientHeight || window.innerHeight;

    if (!isScrollingRef.current) {
      isScrollingRef.current = true;
      setIsScrolling(true);
    }

    const range = computeVisiblePageRange(currentLayout, offset, viewportH);
    updateVisibleRangeAndPrune(range, false);

    if (scrollSettleTimerRef.current) {
      clearTimeout(scrollSettleTimerRef.current);
    }
    scrollSettleTimerRef.current = setTimeout(() => {
      scrollSettleTimerRef.current = null;
      isScrollingRef.current = false;
      setIsScrolling(false);

      const latestEl = scrollContainerRef.current;
      const latestLayout = committedLayoutRef.current;
      if (latestLayout.pageCount === 0) return;

      const settledOffset = latestEl?.scrollTop ?? offset;
      const settledViewportH = latestEl?.clientHeight || window.innerHeight;
      const settledRange = computeVisiblePageRange(latestLayout, settledOffset, settledViewportH);
      updateVisibleRangeAndPrune(settledRange, true);
    }, SCROLL_SETTLE_MS);

    const readingPos = computeReadingPosition(currentLayout, offset, viewportH);
    positionRef.current = readingPos;
    setCurrentPage((prev) => (prev === readingPos.page ? prev : readingPos.page));

    const snapshot = buildProgressSnapshot(
      readingPos.page,
      readingPos.pageOffsetRatio,
      currentLayout.scale
    );
    if (snapshot) {
      persisterRef.current.schedule(snapshot);
    }
  }, [buildProgressSnapshot, cancelProgrammaticUnlock, updateVisibleRangeAndPrune]);

  const commitZoomRender = useCallback(() => {
    if (zoomRenderTimerRef.current) {
      clearTimeout(zoomRenderTimerRef.current);
      zoomRenderTimerRef.current = null;
    }

    const nextScale = targetScaleRef.current;
    if (zoomAnimationRafRef.current !== null) {
      zoomCommitPendingRef.current = true;
      return;
    }
    zoomCommitPendingRef.current = false;
    setRenderScale((prev) => (Math.abs(prev - nextScale) < 0.001 ? prev : nextScale));
    pageCacheRef.current?.pruneOtherScales(nextScale);

    const el = scrollContainerRef.current;
    const latestLayout = committedLayoutRef.current;
    if (el && latestLayout.pageCount > 0) {
      const settledRange = computeVisiblePageRange(
        latestLayout,
        el.scrollTop,
        el.clientHeight || window.innerHeight
      );
      updateVisibleRangeAndPrune(settledRange, true);
    }
  }, [updateVisibleRangeAndPrune]);

  const applyZoomPan = useCallback(
    (prevScale: number, nextScale: number) => {
      if (prevScale <= 0) return;
      const focal = zoomFocalRef.current;
      const viewportW = scrollContainerRef.current?.clientWidth || window.innerWidth;
      const scaleRatio = nextScale / prevScale;
      const anchorPageInfo = effectivePageInfosRef.current[Math.max(0, positionRef.current.page - 1)];
      const nextPageW = (anchorPageInfo?.viewport.width ?? 600) * nextScale;

      if (
        typeof focal?.viewportX === 'number' &&
        Number.isFinite(focal.viewportX) &&
        (nextPageW > viewportW || panXRef.current !== 0)
      ) {
        if (nextPageW <= viewportW && nextScale < prevScale) {
          const scaledPan = panXRef.current * scaleRatio;
          applyPanX(Math.abs(scaledPan) < 4 ? 0 : scaledPan, { forScale: nextScale });
        } else {
          const dxFromCenter = focal.viewportX - viewportW / 2;
          const nextPan = dxFromCenter - (dxFromCenter - panXRef.current) * scaleRatio;
          applyPanX(nextPan, { forScale: nextScale });
        }
      } else if (panXRef.current !== 0) {
        applyPanX(panXRef.current * scaleRatio, { forScale: nextScale });
      }
    },
    [applyPanX]
  );

  const animateToScale = useCallback(
    (nextScale: number) => {
      if (zoomAnimationRafRef.current !== null) {
        cancelAnimationFrame(zoomAnimationRafRef.current);
        zoomAnimationRafRef.current = null;
      }

      const fromScale = scaleRef.current;
      const finish = () => {
        zoomAnimationRafRef.current = null;
        applyZoomPan(scaleRef.current, nextScale);
        scaleRef.current = nextScale;
        setScale(nextScale);
        setPanXDisplay(panXRef.current);
        setIsZoomAnimating(false);
        if (zoomCommitPendingRef.current) {
          commitZoomRender();
        }
      };

      setIsZoomAnimating(true);
      if (
        Math.abs(nextScale - fromScale) < ZOOM_ANIMATION_SNAP ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        finish();
        return;
      }

      const startedAt = performance.now();
      const step = (timestamp: number) => {
        const elapsed = timestamp - startedAt;
        const remaining = Math.exp(-elapsed / ZOOM_ANIMATION_TAU_MS);
        const nextDisplayScale = nextScale + (fromScale - nextScale) * remaining;
        applyZoomPan(scaleRef.current, nextDisplayScale);
        scaleRef.current = nextDisplayScale;
        setScale(nextDisplayScale);

        if (Math.abs(nextDisplayScale - nextScale) < ZOOM_ANIMATION_SNAP) {
          finish();
        } else {
          zoomAnimationRafRef.current = requestAnimationFrame(step);
        }
      };
      zoomAnimationRafRef.current = requestAnimationFrame(step);
    },
    [applyZoomPan, commitZoomRender]
  );

  // Releasing Ctrl/Meta starts the final wheel-zoom render without waiting for the idle timer.
  useEffect(() => {
    const handleKeyUp = (event: KeyboardEvent) => {
      if ((event.key === 'Control' || event.key === 'Meta') && zoomRenderTimerRef.current) {
        commitZoomRender();
      }
    };

    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keyup', handleKeyUp);
      if (zoomRenderTimerRef.current) {
        clearTimeout(zoomRenderTimerRef.current);
        zoomRenderTimerRef.current = null;
      }
      if (zoomPersistTimerRef.current) {
        clearTimeout(zoomPersistTimerRef.current);
        zoomPersistTimerRef.current = null;
      }
      if (zoomAnimationRafRef.current !== null) {
        cancelAnimationFrame(zoomAnimationRafRef.current);
        zoomAnimationRafRef.current = null;
      }
      zoomCommitPendingRef.current = false;
    };
  }, [commitZoomRender]);

  const applyZoomScale = useCallback(
    (nextRawScale: number, focal?: { viewportX?: number; viewportY?: number }) => {
      const nextScale = clampPdfScale(nextRawScale, 1.0);
      const prevScale = targetScaleRef.current;
      if (Math.abs(nextScale - prevScale) < 0.001) return;

      const scrollEl = scrollContainerRef.current;
      const committedLayout = committedLayoutRef.current;
      const viewportH = scrollEl?.clientHeight || window.innerHeight;

      // Capture exact current reading page & intra-page focal point from the committed DOM layout.
      // Reuse the active zoom session anchor during rapid consecutive ticks to prevent drift or
      // reading an uncommitted scrollTop, unless pointer zoom moved to a different focal Y.
      let anchor = pendingZoomAnchorRef.current;
      if (!anchor) {
        const sessionAnchor = zoomSessionAnchorRef.current;
        const explicitY = focal?.viewportY;
        const focalMoved =
          sessionAnchor !== null &&
          typeof explicitY === 'number' &&
          Math.abs(explicitY - sessionAnchor.viewportY) > 8;

        if (sessionAnchor && !focalMoved) {
          anchor = sessionAnchor;
        } else if (scrollEl && committedLayout.pageCount > 0) {
          anchor = captureZoomAnchor(
            committedLayout,
            scrollEl.scrollTop,
            viewportH,
            explicitY
          );
        } else {
          anchor = {
            page: positionRef.current.page,
            pageOffsetRatio: positionRef.current.pageOffsetRatio,
            extraPx: 0,
            viewportY: 0,
          };
        }
      }

      zoomSessionAnchorRef.current = anchor;
      pendingZoomAnchorRef.current = anchor;
      targetScaleRef.current = nextScale;
      setTargetScale(nextScale);
      zoomFocalRef.current = focal;

      // Interruptible RAF smoothing updates layout without starting PDF.js rasterization.
      animateToScale(nextScale);

      // Keep the last crisp canvas untouched until the zoom gesture has settled.
      zoomCommitPendingRef.current = false;
      if (zoomRenderTimerRef.current) {
        clearTimeout(zoomRenderTimerRef.current);
      }
      zoomRenderTimerRef.current = setTimeout(commitZoomRender, ZOOM_RENDER_DEBOUNCE_MS);

      // Debounce persisting default zoom scale to settings store / localStorage
      if (zoomPersistTimerRef.current) {
        clearTimeout(zoomPersistTimerRef.current);
      }
      zoomPersistTimerRef.current = setTimeout(() => {
        zoomPersistTimerRef.current = null;
        setPdfDefaultScale(nextScale);
      }, ZOOM_PERSIST_DEBOUNCE_MS);
    },
    [animateToScale, commitZoomRender, setPdfDefaultScale]
  );

  const handleZoomIn = useCallback(() => {
    applyZoomScale(targetScaleRef.current + PDF_SCALE_STEP);
  }, [applyZoomScale]);

  const handleZoomOut = useCallback(() => {
    applyZoomScale(targetScaleRef.current - PDF_SCALE_STEP);
  }, [applyZoomScale]);

  const handleZoomReset = useCallback(() => {
    resetPanX();
    applyZoomScale(1.0);
  }, [applyZoomScale, resetPanX]);

  const handleFitWidth = useCallback(() => {
    resetPanX();
    const containerWidth = scrollContainerRef.current?.clientWidth ?? contentRef.current?.clientWidth ?? window.innerWidth;
    const availableWidth = Math.max(320, containerWidth - 64);
    const currentInfo = effectivePageInfosRef.current[Math.max(0, positionRef.current.page - 1)];
    const pageBaseWidth = currentInfo?.viewport.width ?? 600;
    applyZoomScale(availableWidth / Math.max(1, pageBaseWidth));
  }, [applyZoomScale, resetPanX]);

  const goToPage = useCallback(
    (pageNumber: number) => {
      const currentLayout = committedLayoutRef.current;
      const total = currentLayout.pageCount || (pdfDataRef.current?.pageCount ?? 0);
      if (total <= 0) return;

      const targetPage = Math.max(1, Math.min(Math.floor(pageNumber), total));
      const targetAnchor: PdfPositionAnchor = { page: targetPage, pageOffsetRatio: 0 };

      zoomSessionAnchorRef.current = null;
      pendingZoomAnchorRef.current = null;
      positionRef.current = targetAnchor;
      setCurrentPage(targetPage);

      const scrollEl = scrollContainerRef.current;
      const viewportH = scrollEl?.clientHeight || window.innerHeight;
      const targetOffset = computeScrollTopForReadingAnchor(currentLayout, targetAnchor, viewportH);
      const appliedOffset = scrollEl ? applyProgrammaticScroll(scrollEl, targetOffset) : targetOffset;

      const jumpRange = computeVisiblePageRange(currentLayout, appliedOffset, viewportH);
      updateVisibleRangeAndPrune(jumpRange, true);

      if (isRestoredRef.current) {
        const snapshot = buildProgressSnapshot(targetPage, 0, scaleRef.current);
        if (snapshot) {
          void persisterRef.current.saveNow(snapshot);
        }
      }
    },
    [applyProgrammaticScroll, buildProgressSnapshot, updateVisibleRangeAndPrune]
  );

  const toggleFullscreen = useCallback(async () => {
    try {
      if (!isFullscreen) {
        await contentRef.current?.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch (error) {
      console.error('Fullscreen error:', error);
    }
  }, [isFullscreen]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  const captureAnchorForLayoutShift = useCallback(() => {
    if (!pendingZoomAnchorRef.current && isRestoredRef.current) {
      const scrollEl = scrollContainerRef.current;
      const currentLayout = committedLayoutRef.current;
      if (scrollEl && currentLayout.pageCount > 0) {
        pendingZoomAnchorRef.current = captureZoomAnchor(
          currentLayout,
          scrollEl.scrollTop,
          scrollEl.clientHeight || window.innerHeight
        );
      }
    }
  }, []);

  const persistPageRotations = useCallback((nextRotations: PdfPageRotationMap) => {
    const hash = bookHashRef.current;
    if (!hash) return;
    const snapshot = { ...nextRotations };
    rotationSaveChainRef.current = rotationSaveChainRef.current
      .then(() => savePdfPageRotations(hash, snapshot))
      .catch((error) => {
        console.error('[PdfReader] Failed to persist PDF page rotations:', error);
      });
  }, []);

  const handleRotatePage = useCallback(
    (pageNumber: number, delta: PdfRotationDelta) => {
      const totalPages = pdfDataRef.current?.pageCount ?? pageInfosRef.current.length;
      if (pageNumber < 1 || (totalPages > 0 && pageNumber > totalPages)) return;

      const prevMap = pageRotationsRef.current;
      const prevRot: PdfPageRotation = prevMap[pageNumber] ?? 0;
      const nextRot = rotatePdfAngle(prevRot, delta);
      if (nextRot === prevRot) return;

      if (isQuarterTurnRotation(prevRot) !== isQuarterTurnRotation(nextRot)) {
        captureAnchorForLayoutShift();
      }

      const nextMap = setPageRotationInMap(prevMap, pageNumber, nextRot);
      pageRotationsRef.current = nextMap;
      setPageRotations(nextMap);
      persistPageRotations(nextMap);
    },
    [captureAnchorForLayoutShift, persistPageRotations]
  );

  const handleResetPageRotation = useCallback(
    (pageNumber: number) => {
      const prevMap = pageRotationsRef.current;
      const prevRot: PdfPageRotation = prevMap[pageNumber] ?? 0;
      if (prevRot === 0) return;

      if (isQuarterTurnRotation(prevRot)) {
        captureAnchorForLayoutShift();
      }

      const nextMap = setPageRotationInMap(prevMap, pageNumber, 0);
      pageRotationsRef.current = nextMap;
      setPageRotations(nextMap);
      persistPageRotations(nextMap);
    },
    [captureAnchorForLayoutShift, persistPageRotations]
  );

  const handleResetAllPageRotations = useCallback(() => {
    const prevMap = pageRotationsRef.current;
    const angles = Object.values(prevMap);
    if (angles.length === 0) return;

    if (angles.some((rot) => isQuarterTurnRotation(rot))) {
      captureAnchorForLayoutShift();
    }

    const emptyMap: PdfPageRotationMap = {};
    pageRotationsRef.current = emptyMap;
    setPageRotations(emptyMap);
    persistPageRotations(emptyMap);
  }, [captureAnchorForLayoutShift, persistPageRotations]);

  // Keyboard shortcuts: Ctrl + Plus / Minus / 0, [ toggle TOC, r/Shift+R rotate page, Escape step down panels
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

      if (e.ctrlKey && !e.metaKey) {
        const isPlus = e.code === 'Equal' || e.code === 'NumpadAdd' || e.key === '+' || e.key === '=';
        const isMinus = e.code === 'Minus' || e.code === 'NumpadSubtract' || e.key === '-';
        const isZero = e.code === 'Digit0' || e.code === 'Numpad0' || e.key === '0';

        if (isPlus) {
          e.preventDefault();
          e.stopPropagation();
          handleZoomIn();
        } else if (isMinus) {
          e.preventDefault();
          e.stopPropagation();
          handleZoomOut();
        } else if (isZero) {
          e.preventDefault();
          e.stopPropagation();
          handleZoomReset();
        }
      } else if (!inInput && !e.metaKey && !e.altKey) {
        if (e.key === '[') {
          e.preventDefault();
          setTocWidgetMode(readerSettings.tocWidget.mode === 'full' ? 'collapsed' : 'full');
          setActiveWidget('toc');
        } else if (e.key === 'r' || e.key === 'R') {
          e.preventDefault();
          handleRotatePage(positionRef.current.page, e.shiftKey ? -90 : 90);
        } else if (e.key === 'Escape') {
          if (readerSettings.tocWidget.mode === 'full') {
            setTocWidgetMode('collapsed');
          } else if (readerSettings.controlWidget.mode === 'full') {
            setControlWidgetMode('minimal');
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [
    handleZoomIn,
    handleZoomOut,
    handleZoomReset,
    handleRotatePage,
    readerSettings.tocWidget.mode,
    readerSettings.controlWidget.mode,
    setTocWidgetMode,
    setControlWidgetMode,
  ]);

  // Ctrl + Wheel zoom & rAF-throttled Shift+Wheel / Trackpad horizontal pan inside PDF viewport
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;

    const scheduleWheelPan = (delta: number) => {
      wheelPanDeltaRef.current += delta;

      if (wheelPanRafRef.current === null) {
        wheelPanRafRef.current = requestAnimationFrame(() => {
          wheelPanRafRef.current = null;
          const pendingDelta = wheelPanDeltaRef.current;
          wheelPanDeltaRef.current = 0;
          if (pendingDelta !== 0) {
            applyPanX(panXRef.current - pendingDelta);
          }
        });
      }

      if (wheelPanSyncTimerRef.current) {
        clearTimeout(wheelPanSyncTimerRef.current);
      }
      wheelPanSyncTimerRef.current = setTimeout(() => {
        wheelPanSyncTimerRef.current = null;
        setPanXDisplay(panXRef.current);
      }, 120);
    };

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const scrollEl = scrollContainerRef.current;
        const rect = scrollEl?.getBoundingClientRect();
        const focal = rect
          ? {
              viewportX: e.clientX - rect.left,
              viewportY: e.clientY - rect.top,
            }
          : undefined;
        if (e.deltaY < 0) {
          applyZoomScale(targetScaleRef.current + PDF_SCALE_STEP, focal);
        } else if (e.deltaY > 0) {
          applyZoomScale(targetScaleRef.current - PDF_SCALE_STEP, focal);
        }
        return;
      }

      if (e.shiftKey && Math.abs(e.deltaY) > 0) {
        e.preventDefault();
        scheduleWheelPan(e.deltaY);
      } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 0) {
        e.preventDefault();
        scheduleWheelPan(e.deltaX);
      }
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [applyPanX, applyZoomScale]);

  const handleClose = useCallback(async () => {
    await Promise.all([persisterRef.current.flush(), rotationSaveChainRef.current]);
    onClose();
  }, [onClose]);

  const handleRetry = useCallback(() => {
    setRetryToken((prev) => prev + 1);
  }, []);

  const handlePageRenderError = useCallback((pageNumber: number, error: Error) => {
    console.error(`[PdfReader] Page ${pageNumber} render error:`, error);
  }, []);

  // Lazily refine individual page dimensions on mixed-size PDFs without upfront 200-page probing
  const handleViewportResolved = useCallback((pageNumber: number, viewport: PdfViewport) => {
    const idx = pageNumber - 1;
    const existing = pageInfosRef.current[idx];
    if (
      !existing ||
      (Math.abs(existing.viewport.width - viewport.width) <= 0.5 &&
        Math.abs(existing.viewport.height - viewport.height) <= 0.5)
    ) {
      return;
    }

    // Preserve exact reading viewport anchor when a page's resolved height alters total offsets
    if (!pendingZoomAnchorRef.current && isRestoredRef.current) {
      const scrollEl = scrollContainerRef.current;
      const currentLayout = committedLayoutRef.current;
      if (scrollEl && currentLayout.pageCount > 0) {
        pendingZoomAnchorRef.current = captureZoomAnchor(
          currentLayout,
          scrollEl.scrollTop,
          scrollEl.clientHeight || window.innerHeight
        );
      }
    }

    setPageInfos((prev) => {
      if (idx < 0 || idx >= prev.length) return prev;
      const next = [...prev];
      next[idx] = { pageNumber, viewport };
      pageInfosRef.current = next;
      return next;
    });
  }, []);

  const filteredOutline = useMemo(() => {
    const raw = pdfData?.outline ?? [];
    const trimmed = outlineSearch.trim();
    return trimmed ? filterPdfOutline(raw, trimmed) : raw;
  }, [pdfData?.outline, outlineSearch]);

  const outlineTreeData = useMemo(() => {
    const convert = (items: PdfOutlineItem[], parentKey = ''): TreeDataNode[] => {
      return items.map((item, index) => {
        const key = parentKey ? `${parentKey}-${index}` : `outline-${index}`;
        return {
          key,
          title: (
            <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.title}</span>
              <Text type="secondary" className="tabular-nums" style={{ fontSize: 11, flexShrink: 0 }}>
                {item.pageNumber}
              </Text>
            </span>
          ),
          isLeaf: item.items.length === 0,
          children: item.items.length > 0 ? convert(item.items, key) : undefined,
          pageNumber: item.pageNumber,
        } as TreeDataNode & { pageNumber: number };
      });
    };
    return convert(filteredOutline);
  }, [filteredOutline]);

  const handleTreeSelect = useCallback(
    (_selectedKeys: React.Key[], info: { node: TreeDataNode & { pageNumber?: number } }) => {
      const pageNumber = info.node.pageNumber;
      if (pageNumber && !Number.isNaN(pageNumber)) {
        goToPage(pageNumber);
      }
    },
    [goToPage]
  );

  const mountedPages = useMemo(() => {
    if (effectivePageInfos.length === 0 || layout.pageCount === 0) return [];

    const mountStart = Math.max(1, visibleRange.start - MOUNT_OFFSET_PAGES);
    const mountEnd = Math.min(effectivePageInfos.length, visibleRange.end + MOUNT_OFFSET_PAGES);
    const minRenderPage = visibleRange.start - RENDER_OFFSET_PAGES;
    const maxRenderPage = visibleRange.end + RENDER_OFFSET_PAGES;
    const minKeepPage = visibleRange.start - KEEP_OFFSET_PAGES;
    const maxKeepPage = visibleRange.end + KEEP_OFFSET_PAGES;

    const items: React.ReactNode[] = [];
    for (let pageNum = mountStart; pageNum <= mountEnd; pageNum++) {
      const idx = pageNum - 1;
      const pageInfo = effectivePageInfos[idx];
      const rotation = pageRotations[pageNum] ?? 0;
      const width = pageInfo.viewport.width * scale;
      const height = layout.pageHeights[idx];
      const top = layout.pageTops[idx];

      let renderMode: PdfPageRenderMode = 'release';
      if (pageNum >= minRenderPage && pageNum <= maxRenderPage) {
        renderMode = 'render';
      } else if (pageNum >= minKeepPage && pageNum <= maxKeepPage) {
        renderMode = 'keep';
      }

      const priority =
        pageNum >= visibleRange.start && pageNum <= visibleRange.end
          ? 0
          : Math.min(Math.abs(pageNum - visibleRange.start), Math.abs(pageNum - visibleRange.end));

      items.push(
        <div
          key={pageNum}
          className="pdf-page-slot"
          style={{
            position: 'absolute',
            top: `${top}px`,
            left: 0,
            width: '100%',
            height: `${height}px`,
            contain: 'layout style',
            overflowAnchor: 'none',
          }}
        >
          <div className="pdf-page-pan-layer">
            <PdfPage
              pageNumber={pageNum}
              width={width}
              height={height}
              baseWidth={pageInfo.viewport.width}
              baseHeight={pageInfo.viewport.height}
              rotation={rotation}
              renderScale={renderScale}
              isZooming={isZooming}
              renderMode={renderMode}
              priority={priority}
              isScrolling={isScrolling}
              coordinator={renderCoordinator}
              pageCache={pageCache ?? undefined}
              themeId={readerSettings.epubTheme}
              pdfColorMode={readerSettings.pdfColorMode}
              pdfScanEnhance={readerSettings.pdfScanEnhance}
              onViewportResolved={handleViewportResolved}
              onRenderError={handlePageRenderError}
              onRotatePage={handleRotatePage}
              onResetPageRotation={handleResetPageRotation}
            />
          </div>
        </div>
      );
    }

    return items;
  }, [
    effectivePageInfos,
    pageRotations,
    layout,
    scale,
    renderScale,
    isZooming,
    visibleRange.start,
    visibleRange.end,
    isScrolling,
    renderCoordinator,
    pageCache,
    readerSettings.epubTheme,
    readerSettings.pdfColorMode,
    readerSettings.pdfScanEnhance,
    handleViewportResolved,
    handlePageRenderError,
    handleRotatePage,
    handleResetPageRotation,
  ]);

  const rotatedPageCount = useMemo(() => Object.keys(pageRotations).length, [pageRotations]);
  const currentPageRotation: PdfPageRotation = pageRotations[currentPage] ?? 0;

  if (loadError) {
    return (
      <div style={{ height: '100vh', width: '100vw', overflow: 'auto', backgroundColor: token.colorBgLayout }}>
        <ReaderErrorDisplay error={loadError} onRetry={handleRetry} onBack={handleClose} />
      </div>
    );
  }

  const totalPages = pdfData?.pageCount ?? 0;
  const previewPage = scrubPage ?? currentPage;
  const progressPercent = totalPages > 0 ? Math.round((previewPage / totalPages) * 100) : 0;
  const ringRadius = 18;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - progressPercent / 100);

  return (
    <div
      ref={contentRef}
      className={activeSwatch.isDark ? 'reader-theme-dark' : undefined}
      style={{
        height: '100vh',
        width: '100vw',
        overflow: 'hidden',
        backgroundColor: token.colorBgLayout,
        position: 'relative',
        transition: 'background-color 0.25s ease',
      }}
    >
      {/* Full-Viewport Virtualized PDF Canvas (ALWAYS 100vw x 100vh) */}
      <main style={{ height: '100%', width: '100%' }}>
        {loading ? (
          <div
            style={{
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              height: '100%',
            }}
          >
            <Spin size="large" tip={t('common.loading')}>
              <div style={{ padding: 48 }} />
            </Spin>
          </div>
        ) : (
          <div
            ref={viewportRef}
            tabIndex={0}
            onPointerDown={handleViewportPointerDown}
            onDragStart={(e) => {
              if (interactionMode === 'pan') e.preventDefault();
            }}
            className={`pdf-canvas-viewport ${interactionMode === 'pan' ? 'pdf-pan-mode' : ''} ${isPanning ? 'is-panning' : ''}`}
            style={{
              height: '100%',
              overflow: 'hidden',
              touchAction: interactionMode === 'pan' ? 'none' : 'auto',
            }}
          >
            <div
              ref={scrollContainerRef}
              onScroll={handleScroll}
              style={{
                height: '100%',
                width: '100%',
                overflowY: 'auto',
                overflowX: 'hidden',
                position: 'relative',
                overflowAnchor: 'none',
              }}
            >
              <div
                style={{
                  position: 'relative',
                  width: '100%',
                  height: `${layout.totalHeight}px`,
                  overflowAnchor: 'none',
                }}
              >
                {mountedPages}
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Floating Widget 1: Draggable 3-Mode PDF Outline */}
      {!loading && pdfData && (
        <FloatingWidget
          id="pdf-toc"
          ariaLabel={t('reader.toc')}
          mode={readerSettings.tocWidget.mode}
          onModeChange={setTocWidgetMode}
          xRatio={readerSettings.tocWidget.xRatio}
          yRatio={readerSettings.tocWidget.yRatio}
          defaultAnchor={{ xRatio: 0, yRatio: 0 }}
          onPositionChange={setTocWidgetPosition}
          zIndex={activeWidget === 'toc' ? 145 : 140}
          onBringToFront={() => setActiveWidget('toc')}
          renderCollapsed={() => (
            <Tooltip title={`${t('reader.toc')} ([) · ${t('reader.dragToMove')}`} placement="right">
              <button
                type="button"
                className="floating-orb-btn"
                aria-label={t('reader.toc')}
                onClick={() => setTocWidgetMode('full')}
              >
                <MenuOutlined style={{ fontSize: 15, color: token.colorText }} />
              </button>
            </Tooltip>
          )}
          renderMinimal={({ dragHandleProps, modeControls }) => (
            <div
              {...dragHandleProps}
              className="floating-minimal-pill"
              style={dragHandleProps.style}
            >
              <FloatingDragGrip dragHandleProps={dragHandleProps} />
              <MenuOutlined style={{ fontSize: 13, color: token.colorPrimary, flexShrink: 0 }} />
              <Text
                strong
                ellipsis
                style={{ maxWidth: 168, fontSize: 13, cursor: 'pointer' }}
                onClick={() => setTocWidgetMode('full')}
              >
                {book.metadata.title}
              </Text>
              <Divider orientation="vertical" style={{ margin: '0 2px' }} />
              {modeControls}
            </div>
          )}
          renderFull={({ dragHandleProps, modeControls }) => (
            <div className="floating-toc-card">
              <div
                {...dragHandleProps}
                style={{
                  ...dragHandleProps.style,
                  padding: '10px 12px',
                  borderBottom: `1px solid ${token.colorBorderSecondary}`,
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    marginBottom: pdfData.outline.length > 0 ? 8 : 0,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <FloatingDragGrip dragHandleProps={dragHandleProps} />
                    <BookOutlined style={{ color: token.colorPrimary, fontSize: 14 }} />
                    <Text strong style={{ fontSize: 14 }}>
                      {t('reader.toc')}
                    </Text>
                  </div>
                  {modeControls}
                </div>

                {pdfData.outline.length > 0 && (
                  <Input
                    size="small"
                    allowClear
                    prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
                    placeholder={t('reader.searchToc')}
                    value={outlineSearch}
                    onChange={(e) => setOutlineSearch(e.target.value)}
                    data-no-drag="true"
                  />
                )}
              </div>

              <div style={{ flex: 1, overflow: 'auto', padding: '8px 10px 12px' }}>
                {outlineTreeData.length > 0 ? (
                  <Tree
                    treeData={outlineTreeData}
                    onSelect={handleTreeSelect}
                    defaultExpandAll
                    blockNode
                  />
                ) : (
                  <Empty
                    description={outlineSearch.trim() ? t('reader.noTocMatch') : t('reader.noToc')}
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    style={{ padding: '28px 0' }}
                  />
                )}
              </div>
            </div>
          )}
        />
      )}

      {/* Floating Widget 2: Draggable 3-Mode PDF Control Panel */}
      {!loading && pdfData && (
        <FloatingWidget
          id="pdf-controls"
          ariaLabel={t('reader.controls')}
          mode={readerSettings.controlWidget.mode}
          onModeChange={setControlWidgetMode}
          xRatio={readerSettings.controlWidget.xRatio}
          yRatio={readerSettings.controlWidget.yRatio}
          defaultAnchor={{ xRatio: 0.5, yRatio: 1 }}
          onPositionChange={setControlWidgetPosition}
          zIndex={activeWidget === 'control' ? 145 : 140}
          onBringToFront={() => setActiveWidget('control')}
          renderCollapsed={() => (
            <Tooltip title={`${t('reader.controls')} · ${t('reader.dragToMove')}`} placement="top">
              <button
                type="button"
                className="floating-orb-btn floating-orb-progress"
                aria-label={t('reader.controls')}
                onClick={() => setControlWidgetMode('minimal')}
              >
                <svg width="44" height="44" viewBox="0 0 44 44" aria-hidden="true">
                  <circle
                    cx="22"
                    cy="22"
                    r={ringRadius}
                    fill="none"
                    stroke={token.colorBorderSecondary}
                    strokeWidth="2.5"
                  />
                  <circle
                    cx="22"
                    cy="22"
                    r={ringRadius}
                    fill="none"
                    stroke={token.colorPrimary}
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeDasharray={ringCircumference}
                    strokeDashoffset={ringOffset}
                    transform="rotate(-90 22 22)"
                  />
                </svg>
                <span className="floating-orb-label tabular-nums" style={{ color: token.colorText }}>
                  {currentPage}
                </span>
              </button>
            </Tooltip>
          )}
          renderMinimal={({ dragHandleProps, modeControls }) => (
            <div
              {...dragHandleProps}
              className="floating-minimal-pill"
              style={dragHandleProps.style}
            >
              <FloatingDragGrip dragHandleProps={dragHandleProps} />

              <Tooltip title={t('nav.backToBookshelf')}>
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<HomeOutlined />}
                  onClick={handleClose}
                  aria-label={t('nav.backToBookshelf')}
                />
              </Tooltip>

              <Divider orientation="vertical" style={{ margin: '0 2px' }} />

              <Space size={4} align="center">
                <InputNumber
                  size="small"
                  className="dock-page-input"
                  min={1}
                  max={pdfData.pageCount}
                  value={currentPage}
                  controls={false}
                  onChange={(val) => {
                    if (typeof val === 'number' && Number.isFinite(val)) {
                      goToPage(val);
                    }
                  }}
                  aria-label={t('reader.page')}
                />
                <Text type="secondary" className="tabular-nums" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                  / {pdfData.pageCount}
                </Text>
              </Space>

              <Divider orientation="vertical" style={{ margin: '0 2px' }} />

              <Space size={2} align="center">
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<ZoomOutOutlined />}
                  onClick={handleZoomOut}
                  disabled={targetScale <= PDF_SCALE_MIN}
                  aria-label={t('reader.zoomOut')}
                />
                <Text
                  strong
                  className="tabular-nums"
                  style={{ fontSize: 12, minWidth: 42, textAlign: 'center', cursor: 'pointer' }}
                  onClick={() => setControlWidgetMode('full')}
                >
                  {Math.round(targetScale * 100)}%
                </Text>
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<ZoomInOutlined />}
                  onClick={handleZoomIn}
                  disabled={targetScale >= PDF_SCALE_MAX}
                  aria-label={t('reader.zoomIn')}
                />
              </Space>

              <Divider orientation="vertical" style={{ margin: '0 2px' }} />

              <Space size={2} align="center">
                <Tooltip
                  title={
                    interactionMode === 'pan'
                      ? t('reader.pdfSwitchToSelect')
                      : t('reader.pdfSwitchToPan')
                  }
                >
                  <Button
                    type={interactionMode === 'pan' ? 'primary' : 'text'}
                    size="small"
                    shape="circle"
                    icon={interactionMode === 'pan' ? <DragOutlined /> : <SelectOutlined />}
                    onClick={() =>
                      setInteractionMode((prev) => (prev === 'pan' ? 'select' : 'pan'))
                    }
                    aria-label={
                      interactionMode === 'pan'
                        ? t('reader.pdfPanMode')
                        : t('reader.pdfSelectMode')
                    }
                  />
                </Tooltip>
                {panXDisplay !== 0 && (
                  <Tooltip title={t('reader.pdfCenterReset')}>
                    <Button
                      type="text"
                      size="small"
                      shape="circle"
                      icon={<BorderHorizontalOutlined />}
                      onClick={resetPanX}
                      aria-label={t('reader.pdfCenterReset')}
                    />
                  </Tooltip>
                )}
              </Space>

              <Divider orientation="vertical" style={{ margin: '0 2px' }} />

              <Space size={2} align="center">
                <Tooltip
                  title={
                    currentPageRotation !== 0
                      ? `${t('reader.pdfFlip180Page', { page: currentPage })} (${currentPageRotation}°)`
                      : t('reader.pdfFlip180Page', { page: currentPage })
                  }
                >
                  <Button
                    type={currentPageRotation === 180 ? 'primary' : 'text'}
                    size="small"
                    shape="circle"
                    icon={<RetweetOutlined />}
                    onClick={() => handleRotatePage(currentPage, 180)}
                    aria-label={t('reader.pdfFlip180Page', { page: currentPage })}
                  />
                </Tooltip>
                <Tooltip
                  title={`${t('reader.pdfRotateCwPage', { page: currentPage })} (R)`}
                >
                  <Button
                    type={
                      currentPageRotation === 90 || currentPageRotation === 270
                        ? 'primary'
                        : 'text'
                    }
                    size="small"
                    shape="circle"
                    icon={<RotateRightOutlined />}
                    onClick={() => handleRotatePage(currentPage, 90)}
                    aria-label={t('reader.pdfRotateCwPage', { page: currentPage })}
                  />
                </Tooltip>
              </Space>

              <Divider orientation="vertical" style={{ margin: '0 2px' }} />

              {modeControls}
            </div>
          )}
          renderFull={({ dragHandleProps, modeControls }) => (
            <div className="floating-control-card">
              {/* Draggable Card Header */}
              <div
                {...dragHandleProps}
                className="floating-card-header"
                style={{
                  ...dragHandleProps.style,
                  borderBottom: `1px solid ${token.colorBorderSecondary}`,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                  <FloatingDragGrip dragHandleProps={dragHandleProps} />
                  <Tooltip title={t('nav.backToBookshelf')}>
                    <Button
                      type="text"
                      size="small"
                      shape="circle"
                      icon={<HomeOutlined />}
                      onClick={handleClose}
                      aria-label={t('nav.backToBookshelf')}
                    />
                  </Tooltip>
                  <Text strong ellipsis style={{ fontSize: 13 }}>
                    {book.metadata.title}
                  </Text>
                </div>
                {modeControls}
              </div>

              {/* Card Body */}
              <div className="floating-card-body">
                {/* Page Navigation & Scrubber */}
                <div>
                  <div className="floating-section-row">
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t('reader.page')}
                    </Text>
                    <Space size={6} align="center">
                      <InputNumber
                        size="small"
                        className="dock-page-input"
                        min={1}
                        max={pdfData.pageCount}
                        value={previewPage}
                        controls={false}
                        onChange={(val) => {
                          if (typeof val === 'number' && Number.isFinite(val)) {
                            goToPage(val);
                          }
                        }}
                        aria-label={t('reader.page')}
                      />
                      <Text type="secondary" className="tabular-nums" style={{ fontSize: 12 }}>
                        / {pdfData.pageCount} ({progressPercent}%)
                      </Text>
                    </Space>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                    <Button
                      size="small"
                      shape="circle"
                      icon={<LeftOutlined />}
                      onClick={() => goToPage(currentPage - 1)}
                      disabled={currentPage <= 1}
                      aria-label={t('reader.previous')}
                    />
                    <Slider
                      min={1}
                      max={pdfData.pageCount}
                      value={previewPage}
                      onChange={(val) => setScrubPage(val)}
                      onChangeComplete={(val) => {
                        setScrubPage(null);
                        goToPage(val);
                      }}
                      tooltip={{ formatter: (val) => `${t('reader.page')} ${val}` }}
                      style={{ flex: 1, margin: '4px 6px' }}
                    />
                    <Button
                      size="small"
                      shape="circle"
                      icon={<RightOutlined />}
                      onClick={() => goToPage(currentPage + 1)}
                      disabled={currentPage >= pdfData.pageCount}
                      aria-label={t('reader.next')}
                    />
                  </div>
                </div>

                <Divider style={{ margin: '2px 0' }} />

                {/* Zoom Controls + 1-Click Presets */}
                <div>
                  <div className="floating-section-row">
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t('reader.zoomPresets')}
                    </Text>
                    <Space size={6} align="center">
                      <Button
                        size="small"
                        shape="circle"
                        icon={<ZoomOutOutlined />}
                        onClick={handleZoomOut}
                        disabled={targetScale <= PDF_SCALE_MIN}
                        aria-label={t('reader.zoomOut')}
                      />
                      <Text strong className="tabular-nums" style={{ minWidth: 44, textAlign: 'center', fontSize: 12 }}>
                        {Math.round(targetScale * 100)}%
                      </Text>
                      <Button
                        size="small"
                        shape="circle"
                        icon={<ZoomInOutlined />}
                        onClick={handleZoomIn}
                        disabled={targetScale >= PDF_SCALE_MAX}
                        aria-label={t('reader.zoomIn')}
                      />
                    </Space>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6, marginTop: 8 }}>
                    <Button
                      size="small"
                      icon={<ColumnWidthOutlined />}
                      onClick={handleFitWidth}
                    >
                      {t('reader.fitWidth')}
                    </Button>
                    {ZOOM_PRESETS.map((preset) => {
                      const isCurrent = Math.abs(targetScale - preset) < 0.02;
                      return (
                        <Button
                          key={preset}
                          size="small"
                          type={isCurrent ? 'primary' : 'default'}
                          className="tabular-nums"
                          onClick={() => applyZoomScale(preset)}
                        >
                          {Math.round(preset * 100)}%
                        </Button>
                      );
                    })}
                  </div>
                </div>

                <Divider style={{ margin: '2px 0' }} />

                {/* Drag-to-Pan / Text Selection Mode & Horizontal Recenter */}
                <div>
                  <div className="floating-section-row" style={{ marginBottom: 6 }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t('reader.pdfDragControl')}
                    </Text>
                    {panXDisplay !== 0 && (
                      <Button
                        type="link"
                        size="small"
                        icon={<BorderHorizontalOutlined />}
                        onClick={resetPanX}
                        style={{ padding: 0, height: 'auto', fontSize: 12 }}
                      >
                        {t('reader.pdfCenterReset')} ({panXDisplay > 0 ? `+${panXDisplay}` : panXDisplay}px)
                      </Button>
                    )}
                  </div>
                  <Segmented
                    block
                    size="small"
                    value={interactionMode}
                    onChange={(val) => setInteractionMode(val as 'pan' | 'select')}
                    options={[
                      {
                        label: (
                          <Space size={4}>
                            <DragOutlined />
                            <span>{t('reader.pdfPanMode')}</span>
                          </Space>
                        ),
                        value: 'pan',
                      },
                      {
                        label: (
                          <Space size={4}>
                            <SelectOutlined />
                            <span>{t('reader.pdfSelectMode')}</span>
                          </Space>
                        ),
                        value: 'select',
                      },
                    ]}
                  />
                </div>

                <Divider style={{ margin: '2px 0' }} />

                {/* Per-Page Rotation & 180° Flip (persisted by book file hash) */}
                <div>
                  <div className="floating-section-row" style={{ marginBottom: 8 }}>
                    <Space size={6} align="center">
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {t('reader.pdfPageRotation', { page: currentPage })}
                      </Text>
                      {currentPageRotation !== 0 && (
                        <Text
                          strong
                          className="tabular-nums"
                          style={{ fontSize: 12, color: token.colorPrimary }}
                        >
                          {currentPageRotation}°
                        </Text>
                      )}
                    </Space>
                    {currentPageRotation !== 0 && (
                      <Button
                        type="link"
                        size="small"
                        icon={<UndoOutlined />}
                        onClick={() => handleResetPageRotation(currentPage)}
                        style={{ padding: 0, height: 'auto', fontSize: 12 }}
                      >
                        {t('reader.pdfResetPageRotation')}
                      </Button>
                    )}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
                    <Button
                      size="small"
                      icon={<RotateLeftOutlined />}
                      onClick={() => handleRotatePage(currentPage, -90)}
                    >
                      -90°
                    </Button>
                    <Button
                      size="small"
                      type={currentPageRotation === 180 ? 'primary' : 'default'}
                      icon={<RetweetOutlined />}
                      onClick={() => handleRotatePage(currentPage, 180)}
                    >
                      180°
                    </Button>
                    <Button
                      size="small"
                      icon={<RotateRightOutlined />}
                      onClick={() => handleRotatePage(currentPage, 90)}
                    >
                      +90°
                    </Button>
                  </div>
                  {rotatedPageCount > 0 && (
                    <div className="floating-section-row" style={{ marginTop: 8 }}>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {t('reader.pdfRotatedPagesSaved', { count: rotatedPageCount })}
                      </Text>
                      <Button
                        type="link"
                        size="small"
                        onClick={handleResetAllPageRotations}
                        style={{ padding: 0, height: 'auto', fontSize: 12 }}
                      >
                        {t('reader.pdfResetAllRotations')}
                      </Button>
                    </div>
                  )}
                </div>

                <Divider style={{ margin: '2px 0' }} />

                {/* Eye-Care Theme Swatches */}
                <div>
                  <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
                    {t('reader.theme')}
                  </Text>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
                    {THEME_LIST.map((themeId) => {
                      const sw = READER_THEME_SWATCHES[themeId];
                      const isActive = readerSettings.epubTheme === themeId;
                      return (
                        <button
                          key={themeId}
                          type="button"
                          className={`theme-swatch-btn ${isActive ? 'is-active' : ''}`}
                          onClick={() => setEpubTheme(themeId)}
                          style={{
                            backgroundColor: sw.bg,
                            borderColor: isActive ? token.colorPrimary : sw.border,
                            color: sw.text,
                          }}
                        >
                          {isActive && <CheckOutlined style={{ fontSize: 11 }} />}
                          <span>{t(`reader.themes.${themeId}`)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="floating-section-row">
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t('reader.pdfEyeCare')}
                    </Text>
                    <Switch
                      size="small"
                      checked={readerSettings.pdfColorMode === 'theme'}
                      onChange={(checked) => setPdfColorMode(checked ? 'theme' : 'original')}
                      checkedChildren={t('reader.pdfColorTheme')}
                      unCheckedChildren={t('reader.pdfColorOriginal')}
                      aria-label={t('reader.pdfEyeCare')}
                    />
                  </div>
                  {readerSettings.pdfColorMode === 'theme' && (
                    <div>
                      <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 6 }}>
                        {t('reader.pdfScanEnhance')}
                      </Text>
                      <Segmented
                        block
                        size="small"
                        value={readerSettings.pdfScanEnhance}
                        onChange={(val) => setPdfScanEnhance(val as PdfScanEnhanceMode)}
                        options={[
                          { label: t('reader.pdfScanAuto'), value: 'auto' },
                          { label: t('reader.pdfScanStrong'), value: 'strong' },
                          { label: t('reader.pdfScanOff'), value: 'off' },
                        ]}
                      />
                    </div>
                  )}
                </div>

                <Divider style={{ margin: '2px 0' }} />

                {/* Utility Footer */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <Button
                    size="small"
                    icon={isFullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
                    onClick={toggleFullscreen}
                  >
                    {isFullscreen ? t('reader.exitFullscreen') : t('reader.fullscreen')}
                  </Button>
                  <Button size="small" icon={<AimOutlined />} onClick={resetFloatingPositions}>
                    {t('reader.resetWidgetPositions')}
                  </Button>
                </div>
              </div>
            </div>
          )}
        />
      )}
    </div>
  );
};
