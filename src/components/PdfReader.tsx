import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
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
} from '@ant-design/icons';
import { VList, type VListHandle } from 'virtua';
import { createPdfParser, type PdfParser } from '../utils/pdfParser';
import { PdfPageCacheManager } from '../utils/pdfPageCache';
import { PdfPage, type PdfDocumentSource } from './PdfPage';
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
  type PdfColorMode,
  type PdfScanEnhanceMode,
} from '../stores/readerSettingsStore';
import { READER_THEME_SWATCHES } from '../theme/appTheme';
import {
  createProgressPersister,
  resolveRestoredPdfState,
} from '../utils/readingProgress';
import { saveProgress, getProgress } from '../db';
import type { ParsedPdf, PdfOutlineItem, PdfViewport } from '../types/pdf';
import type { Book, ReadingProgress } from '../types';

const { Text } = Typography;
const { useToken } = theme;

interface PdfReaderProps {
  book: Book;
  onClose: () => void;
}

interface PageInfo {
  pageNumber: number;
  viewport: PdfViewport;
}

interface PdfPositionAnchor {
  page: number;
  pageOffsetRatio: number;
}

const PAGE_GAP = 16;
const LIST_TOP_PADDING = 28;
const EAGER_VIEWPORT_BATCH_SIZE = 24;
const ZOOM_PRESETS = [0.75, 1.0, 1.25, 1.5, 2.0];
const THEME_LIST: EpubThemeId[] = ['paper', 'light', 'sage', 'dark'];

function computeScrollOffsetForAnchor(
  pageInfos: PageInfo[],
  anchor: PdfPositionAnchor,
  scale: number
): number {
  if (pageInfos.length === 0) return 0;

  const targetIndex = Math.max(0, Math.min(anchor.page - 1, pageInfos.length - 1));
  let offset = LIST_TOP_PADDING;

  for (let i = 0; i < targetIndex; i++) {
    offset += pageInfos[i].viewport.height * scale + PAGE_GAP;
  }

  const targetPageHeight = pageInfos[targetIndex].viewport.height * scale;
  offset += Math.min(1, Math.max(0, anchor.pageOffsetRatio)) * targetPageHeight;

  return Math.max(0, offset);
}

function computeAnchorFromScrollOffset(
  pageInfos: PageInfo[],
  scrollOffset: number,
  scale: number
): PdfPositionAnchor & { intraPagePx: number } {
  if (pageInfos.length === 0) {
    return { page: 1, pageOffsetRatio: 0, intraPagePx: 0 };
  }

  const effectiveOffset = Math.max(0, scrollOffset - LIST_TOP_PADDING);
  let accumulated = 0;

  for (let i = 0; i < pageInfos.length; i++) {
    const pageContentHeight = pageInfos[i].viewport.height * scale;
    const itemTotalHeight = pageContentHeight + PAGE_GAP;

    if (effectiveOffset < accumulated + itemTotalHeight || i === pageInfos.length - 1) {
      const intraPagePx = Math.max(0, effectiveOffset - accumulated);
      const ratio =
        pageContentHeight > 0 ? Math.min(1, Math.max(0, intraPagePx / pageContentHeight)) : 0;
      return {
        page: pageInfos[i].pageNumber,
        pageOffsetRatio: ratio,
        intraPagePx,
      };
    }

    accumulated += itemTotalHeight;
  }

  return {
    page: pageInfos[pageInfos.length - 1].pageNumber,
    pageOffsetRatio: 0,
    intraPagePx: 0,
  };
}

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
  const [pdfDocumentSource, setPdfDocumentSource] = useState<PdfDocumentSource | null>(null);
  const [pageCache, setPageCache] = useState<PdfPageCacheManager | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<BookLoadError | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  const [scale, setScale] = useState<number>(() =>
    clampPdfScale(readerSettings.pdfDefaultScale, 1.0)
  );
  const [pageInfos, setPageInfos] = useState<PageInfo[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [outlineSearch, setOutlineSearch] = useState('');
  const [activeWidget, setActiveWidget] = useState<'toc' | 'control'>('control');
  const [interactionMode, setInteractionMode] = useState<'pan' | 'select'>('pan');
  const [isPanning, setIsPanning] = useState(false);
  const [panXDisplay, setPanXDisplay] = useState(0);

  const vlistRef = useRef<VListHandle>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  const pageInfosRef = useRef<PageInfo[]>([]);
  const pdfDataRef = useRef<ParsedPdf | null>(null);
  const scaleRef = useRef(scale);
  const defaultScaleRef = useRef(readerSettings.pdfDefaultScale);
  const positionRef = useRef<PdfPositionAnchor>({ page: 1, pageOffsetRatio: 0 });
  const isRestoredRef = useRef(false);
  const isProgrammaticScrollRef = useRef(false);
  const pendingInitialRestoreRef = useRef<PdfPositionAnchor | null>(null);
  const pendingZoomAnchorRef = useRef<PdfPositionAnchor | null>(null);
  const persisterRef = useRef(createProgressPersister(saveProgress, 350));

  const panXRef = useRef(0);
  const panDragRef = useRef<{
    active: boolean;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    originPanX: number;
    originScrollOffset: number;
    moved: boolean;
  }>({
    active: false,
    pointerId: -1,
    startClientX: 0,
    startClientY: 0,
    originPanX: 0,
    originScrollOffset: 0,
    moved: false,
  });
  const panCleanupRef = useRef<(() => void) | null>(null);

  const getMaxPanX = useCallback((forScale: number): number => {
    const viewportW = contentRef.current?.clientWidth ?? window.innerWidth;
    const currentInfo = pageInfosRef.current[Math.max(0, positionRef.current.page - 1)];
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

  // Keep horizontal pan within viewport bounds on window resize & clean up listeners on unmount
  useEffect(() => {
    const handleResize = () => {
      if (panXRef.current !== 0) {
        applyPanX(panXRef.current, { syncState: true });
      }
    };
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      if (panCleanupRef.current) {
        panCleanupRef.current();
        panCleanupRef.current = null;
      }
    };
  }, [applyPanX]);

  const handleViewportPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!e.isPrimary) return;

      const isMiddleMouse = e.pointerType === 'mouse' && e.button === 1;
      const isLeftOrTouch = e.pointerType !== 'mouse' || e.button === 0;
      const allowPan = interactionMode === 'pan' ? isLeftOrTouch || isMiddleMouse : isMiddleMouse || (isLeftOrTouch && e.altKey);

      if (!allowPan) return;

      // Do not hijack buttons, inputs, links, or native vertical scrollbar
      if (
        e.target instanceof Element &&
        e.target.closest('button, a, input, textarea, select, [role="button"]')
      ) {
        return;
      }

      const vlistEl = viewportRef.current?.firstElementChild;
      if (vlistEl instanceof HTMLElement) {
        const rect = vlistEl.getBoundingClientRect();
        if (e.clientX >= rect.left + vlistEl.clientWidth) {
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
        originPanX: panXRef.current,
        originScrollOffset: vlistRef.current?.scrollOffset ?? 0,
        moved: false,
      };

      const onPointerMove = (ev: PointerEvent) => {
        const drag = panDragRef.current;
        if (!drag.active || drag.pointerId !== ev.pointerId) return;

        const dx = ev.clientX - drag.startClientX;
        const dy = ev.clientY - drag.startClientY;

        if (!drag.moved) {
          if (Math.hypot(dx, dy) < 3) return;
          drag.moved = true;
          setIsPanning(true);
          window.getSelection()?.removeAllRanges();
        }

        applyPanX(drag.originPanX + dx);

        if (vlistRef.current) {
          const nextScroll = Math.max(0, drag.originScrollOffset - dy);
          vlistRef.current.scrollTo(nextScroll);
        }
      };

      const onPointerUp = (ev: PointerEvent) => {
        const drag = panDragRef.current;
        if (!drag.active || drag.pointerId !== ev.pointerId) return;

        drag.active = false;
        const wasMoved = drag.moved;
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
    [interactionMode, applyPanX]
  );

  useEffect(() => {
    pageInfosRef.current = pageInfos;
  }, [pageInfos]);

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
      const pageHeight = (pageInfosRef.current[clampedPage - 1]?.viewport.height ?? 0) * safeScale;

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
    const cache = new PdfPageCacheManager(16);
    const persister = persisterRef.current;

    const loadPdf = async () => {
      isRestoredRef.current = false;
      isProgrammaticScrollRef.current = true;
      pendingInitialRestoreRef.current = null;
      pendingZoomAnchorRef.current = null;

      setLoading(true);
      setLoadError(null);
      setPdfData(null);
      setPdfDocumentSource(null);
      setPageCache(null);
      setPageInfos([]);

      try {
        const [parsed, savedProgress] = await Promise.all([
          parser.load(book.file, { extractCover: false, parseOutline: true }),
          getProgress(book.id).catch((err) => {
            console.warn('[PdfReader] Failed to read saved progress:', err);
            return undefined;
          }),
        ]);

        if (cancelled) return;

        const restored = resolveRestoredPdfState(
          savedProgress,
          parsed.pageCount,
          defaultScaleRef.current
        );

        const firstPage = await parser.getPage(1);
        if (cancelled) {
          firstPage?.cleanup();
          return;
        }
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
        const defaultViewport: PdfViewport = {
          width: firstVp.width,
          height: firstVp.height,
          rotation: firstVp.rotation,
          scale: 1.0,
        };
        firstPage.cleanup();

        const infos: PageInfo[] = Array.from({ length: parsed.pageCount }, (_, idx) => ({
          pageNumber: idx + 1,
          viewport: { ...defaultViewport },
        }));

        const eagerLimit = Math.min(parsed.pageCount, Math.max(200, restored.page + 15));
        for (let start = 2; start <= eagerLimit; start += EAGER_VIEWPORT_BATCH_SIZE) {
          if (cancelled) return;
          const end = Math.min(eagerLimit, start + EAGER_VIEWPORT_BATCH_SIZE - 1);
          const batchNumbers: number[] = [];
          for (let p = start; p <= end; p++) batchNumbers.push(p);

          await Promise.all(
            batchNumbers.map(async (pageNum) => {
              const p = await parser.getPage(pageNum);
              if (!p) return;
              try {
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
                p.cleanup();
              }
            })
          );
        }

        if (cancelled) return;

        const docSource: PdfDocumentSource = {
          getPage: (pageNumber: number) => parser.getPage(pageNumber),
        };

        pdfDataRef.current = parsed;
        pageInfosRef.current = infos;
        scaleRef.current = restored.scale;
        positionRef.current = {
          page: restored.page,
          pageOffsetRatio: restored.pageOffsetRatio,
        };
        pendingInitialRestoreRef.current = {
          page: restored.page,
          pageOffsetRatio: restored.pageOffsetRatio,
        };

        setPdfData(parsed);
        setPdfDocumentSource(docSource);
        setPageCache(cache);
        setPageInfos(infos);
        setScale(restored.scale);
        setCurrentPage(restored.page);

        if (eagerLimit < parsed.pageCount) {
          void (async () => {
            const updatedInfos = [...infos];
            let hasDiff = false;
            for (
              let start = eagerLimit + 1;
              start <= parsed.pageCount;
              start += EAGER_VIEWPORT_BATCH_SIZE
            ) {
              if (cancelled) return;
              const end = Math.min(parsed.pageCount, start + EAGER_VIEWPORT_BATCH_SIZE - 1);
              const batch: number[] = [];
              for (let p = start; p <= end; p++) batch.push(p);

              await Promise.all(
                batch.map(async (pageNum) => {
                  const p = await parser.getPage(pageNum);
                  if (!p) return;
                  try {
                    const vp = p.getViewport({ scale: 1.0 });
                    if (
                      Math.abs(vp.width - defaultViewport.width) > 0.5 ||
                      Math.abs(vp.height - defaultViewport.height) > 0.5
                    ) {
                      hasDiff = true;
                      updatedInfos[pageNum - 1] = {
                        pageNumber: pageNum,
                        viewport: {
                          width: vp.width,
                          height: vp.height,
                          rotation: vp.rotation,
                          scale: 1.0,
                        },
                      };
                    }
                  } finally {
                    p.cleanup();
                  }
                })
              );
            }
            if (!cancelled && hasDiff) {
              pageInfosRef.current = updatedInfos;
              setPageInfos(updatedInfos);
            }
          })();
        }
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
      cache.clear();
      void parser.destroy();
    };
  }, [book.id, book.file, retryToken]);

  // Perform initial scroll restoration once VList is mounted with pageInfos
  useEffect(() => {
    if (loading || pageInfos.length === 0 || !pendingInitialRestoreRef.current) {
      return;
    }

    const restoreTarget = pendingInitialRestoreRef.current;
    let raf1 = 0;
    let raf2 = 0;
    let unlockTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (cancelled) return;
        pendingInitialRestoreRef.current = null;

        if (vlistRef.current && (restoreTarget.page > 1 || restoreTarget.pageOffsetRatio > 0)) {
          const offset = computeScrollOffsetForAnchor(
            pageInfosRef.current,
            restoreTarget,
            scaleRef.current
          );
          vlistRef.current.scrollTo(offset);
        }

        unlockTimer = setTimeout(() => {
          if (!cancelled) {
            isProgrammaticScrollRef.current = false;
            isRestoredRef.current = true;
          }
        }, 120);
      });
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (unlockTimer) clearTimeout(unlockTimer);
    };
  }, [loading, pageInfos.length]);

  // Maintain exact page + intra-page anchor when scale changes
  useEffect(() => {
    const anchor = pendingZoomAnchorRef.current;
    if (!anchor || loading || pageInfosRef.current.length === 0) {
      return;
    }

    let raf1 = 0;
    let unlockTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    raf1 = requestAnimationFrame(() => {
      if (cancelled) return;
      pendingZoomAnchorRef.current = null;

      if (vlistRef.current) {
        const offset = computeScrollOffsetForAnchor(pageInfosRef.current, anchor, scale);
        vlistRef.current.scrollTo(offset);
      }

      unlockTimer = setTimeout(() => {
        if (!cancelled) {
          isProgrammaticScrollRef.current = false;
        }
      }, 120);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      if (unlockTimer) clearTimeout(unlockTimer);
    };
  }, [scale, loading]);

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

  const handleScroll = useCallback(
    (offset: number) => {
      if (!isRestoredRef.current || isProgrammaticScrollRef.current) {
        return;
      }

      const infos = pageInfosRef.current;
      if (infos.length === 0) return;

      const anchor = computeAnchorFromScrollOffset(infos, offset, scaleRef.current);
      positionRef.current = {
        page: anchor.page,
        pageOffsetRatio: anchor.pageOffsetRatio,
      };
      setCurrentPage(anchor.page);

      const snapshot = buildProgressSnapshot(
        anchor.page,
        anchor.pageOffsetRatio,
        scaleRef.current
      );
      if (snapshot) {
        persisterRef.current.schedule(snapshot);
      }
    },
    [buildProgressSnapshot]
  );

  const applyZoomScale = useCallback(
    (nextRawScale: number) => {
      const nextScale = clampPdfScale(nextRawScale, 1.0);
      const prevScale = scaleRef.current;
      if (Math.abs(nextScale - prevScale) < 0.001) return;

      const currentAnchor = { ...positionRef.current };
      pendingZoomAnchorRef.current = currentAnchor;
      isProgrammaticScrollRef.current = true;
      scaleRef.current = nextScale;

      if (panXRef.current !== 0 && prevScale > 0) {
        applyPanX(panXRef.current * (nextScale / prevScale), {
          syncState: true,
          forScale: nextScale,
        });
      }

      setScale(nextScale);
      setPdfDefaultScale(nextScale);

      if (isRestoredRef.current) {
        const snapshot = buildProgressSnapshot(
          currentAnchor.page,
          currentAnchor.pageOffsetRatio,
          nextScale
        );
        if (snapshot) {
          persisterRef.current.schedule(snapshot);
        }
      }
    },
    [applyPanX, buildProgressSnapshot, setPdfDefaultScale]
  );

  const handleZoomIn = useCallback(() => {
    applyZoomScale(scaleRef.current + PDF_SCALE_STEP);
  }, [applyZoomScale]);

  const handleZoomOut = useCallback(() => {
    applyZoomScale(scaleRef.current - PDF_SCALE_STEP);
  }, [applyZoomScale]);

  const handleZoomReset = useCallback(() => {
    resetPanX();
    applyZoomScale(1.0);
  }, [applyZoomScale, resetPanX]);

  const handleFitWidth = useCallback(() => {
    resetPanX();
    const containerWidth = contentRef.current?.clientWidth ?? window.innerWidth;
    const availableWidth = Math.max(320, containerWidth - 64);
    const currentInfo = pageInfosRef.current[Math.max(0, positionRef.current.page - 1)];
    const pageBaseWidth = currentInfo?.viewport.width ?? 600;
    applyZoomScale(availableWidth / Math.max(1, pageBaseWidth));
  }, [applyZoomScale, resetPanX]);

  const goToPage = useCallback(
    (pageNumber: number) => {
      const total = pdfDataRef.current?.pageCount ?? 0;
      if (total <= 0) return;

      const targetPage = Math.max(1, Math.min(Math.floor(pageNumber), total));
      const targetAnchor: PdfPositionAnchor = { page: targetPage, pageOffsetRatio: 0 };

      isProgrammaticScrollRef.current = true;
      positionRef.current = targetAnchor;
      setCurrentPage(targetPage);

      if (vlistRef.current) {
        const offset = computeScrollOffsetForAnchor(
          pageInfosRef.current,
          targetAnchor,
          scaleRef.current
        );
        vlistRef.current.scrollTo(offset);
      }

      setTimeout(() => {
        isProgrammaticScrollRef.current = false;
      }, 100);

      if (isRestoredRef.current) {
        const snapshot = buildProgressSnapshot(targetPage, 0, scaleRef.current);
        if (snapshot) {
          void persisterRef.current.saveNow(snapshot);
        }
      }
    },
    [buildProgressSnapshot]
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

  // Keyboard shortcuts: Ctrl + Plus / Minus / 0, [ toggle TOC, Escape step down panels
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
      } else if (!inInput) {
        if (e.key === '[') {
          e.preventDefault();
          setTocWidgetMode(readerSettings.tocWidget.mode === 'full' ? 'collapsed' : 'full');
          setActiveWidget('toc');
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
    readerSettings.tocWidget.mode,
    readerSettings.controlWidget.mode,
    setTocWidgetMode,
    setControlWidgetMode,
  ]);

  // Ctrl + Wheel zoom & Shift+Wheel / Trackpad horizontal pan inside PDF viewport
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (e.deltaY < 0) {
          handleZoomIn();
        } else if (e.deltaY > 0) {
          handleZoomOut();
        }
        return;
      }

      if (e.shiftKey && Math.abs(e.deltaY) > 0) {
        e.preventDefault();
        applyPanX(panXRef.current - e.deltaY, { syncState: true });
      } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 0) {
        e.preventDefault();
        applyPanX(panXRef.current - e.deltaX, { syncState: true });
      }
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [applyPanX, handleZoomIn, handleZoomOut]);

  const handleClose = useCallback(async () => {
    await persisterRef.current.flush();
    onClose();
  }, [onClose]);

  const handleRetry = useCallback(() => {
    setRetryToken((prev) => prev + 1);
  }, []);

  const handlePageRenderError = useCallback((pageNumber: number, error: Error) => {
    console.error(`[PdfReader] Page ${pageNumber} render error:`, error);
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

  const renderPageItem = useCallback(
    (pageInfo: PageInfo) => {
      const width = pageInfo.viewport.width * scale;
      const height = pageInfo.viewport.height * scale;

      return (
        <div
          key={pageInfo.pageNumber}
          className="pdf-page-slot"
          style={{ paddingBottom: PAGE_GAP }}
        >
          <div className="pdf-page-pan-layer">
            <PdfPage
              pageNumber={pageInfo.pageNumber}
              width={width}
              height={height}
              scale={scale}
              pdfDocument={pdfDocumentSource}
              pageCache={pageCache ?? undefined}
              themeId={readerSettings.epubTheme}
              pdfColorMode={readerSettings.pdfColorMode}
              pdfScanEnhance={readerSettings.pdfScanEnhance}
              onRenderError={handlePageRenderError}
            />
          </div>
        </div>
      );
    },
    [
      scale,
      pdfDocumentSource,
      pageCache,
      readerSettings.epubTheme,
      readerSettings.pdfColorMode,
      readerSettings.pdfScanEnhance,
      handlePageRenderError,
    ]
  );

  if (loadError) {
    return (
      <div style={{ height: '100vh', width: '100vw', overflow: 'auto', backgroundColor: token.colorBgLayout }}>
        <ReaderErrorDisplay error={loadError} onRetry={handleRetry} onBack={handleClose} />
      </div>
    );
  }

  const totalPages = pdfData?.pageCount ?? 0;
  const progressPercent = totalPages > 0 ? Math.round((currentPage / totalPages) * 100) : 0;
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
            <VList
              ref={vlistRef}
              data={pageInfos}
              onScroll={handleScroll}
              style={{
                height: '100%',
                overflowX: 'hidden',
                padding: `${LIST_TOP_PADDING}px 0 96px`,
              }}
            >
              {renderPageItem}
            </VList>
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
                  disabled={scale <= PDF_SCALE_MIN}
                  aria-label={t('reader.zoomOut')}
                />
                <Text
                  strong
                  className="tabular-nums"
                  style={{ fontSize: 12, minWidth: 42, textAlign: 'center', cursor: 'pointer' }}
                  onClick={() => setControlWidgetMode('full')}
                >
                  {Math.round(scale * 100)}%
                </Text>
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<ZoomInOutlined />}
                  onClick={handleZoomIn}
                  disabled={scale >= PDF_SCALE_MAX}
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
                        value={currentPage}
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
                      value={currentPage}
                      onChange={goToPage}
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
                        disabled={scale <= PDF_SCALE_MIN}
                        aria-label={t('reader.zoomOut')}
                      />
                      <Text strong className="tabular-nums" style={{ minWidth: 44, textAlign: 'center', fontSize: 12 }}>
                        {Math.round(scale * 100)}%
                      </Text>
                      <Button
                        size="small"
                        shape="circle"
                        icon={<ZoomInOutlined />}
                        onClick={handleZoomIn}
                        disabled={scale >= PDF_SCALE_MAX}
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
                      const isCurrent = Math.abs(scale - preset) < 0.02;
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

                {/* PDF Eye-Care & Scanned PDF Enhancement */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div>
                    <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 6 }}>
                      {t('reader.pdfEyeCare')}
                    </Text>
                    <Segmented
                      block
                      size="small"
                      value={readerSettings.pdfColorMode}
                      onChange={(val) => setPdfColorMode(val as PdfColorMode)}
                      options={[
                        { label: t('reader.pdfColorTheme'), value: 'theme' },
                        { label: t('reader.pdfColorOriginal'), value: 'original' },
                      ]}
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
