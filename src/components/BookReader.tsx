import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ConfigProvider,
  Button,
  Space,
  Typography,
  Divider,
  message,
  Skeleton,
  Slider,
  Segmented,
  Tooltip,
  theme,
  Image,
} from 'antd';
import {
  LeftOutlined,
  RightOutlined,
  HomeOutlined,
  MenuOutlined,
  UndoOutlined,
  CheckOutlined,
  MinusOutlined,
  PlusOutlined,
  AimOutlined,
} from '@ant-design/icons';
import { TableOfContents } from './TableOfContents';
import { FloatingWidget, FloatingDragGrip } from './FloatingWidget';
import { ReaderErrorDisplay } from './ReaderErrorDisplay';
import { GestureIndicator } from './gesture/GestureIndicator';
import { GestureOverlay } from './gesture/GestureOverlay';
import { useGestureStore } from '../stores/gestureStore';
import {
  useReaderSettingsStore,
  EPUB_FONT_SIZE_MIN,
  EPUB_FONT_SIZE_MAX,
  EPUB_FONT_SIZE_STEP,
  type EpubThemeId,
} from '../stores/readerSettingsStore';
import { getReaderThemeConfig, READER_THEME_SWATCHES } from '../theme/appTheme';
import { epubParser, normalizeZipPath, resolveEpubPath } from '../utils/epubParser';
import { ImageResourceManager } from '../utils/imageManager';
import { saveProgress, getProgress } from '../db';
import { processCodeBlocksInDocument } from '../utils/codeHighlighter';
import { BookLoadError, normalizeBookError } from '../utils/bookErrors';
import {
  calculateEpubTotalProgress,
  createProgressPersister,
  resolveRestoredEpubChapterIndex,
} from '../utils/readingProgress';
import 'highlight.js/styles/github.css';
import type { Book, ParsedChapter, ReadingProgress, Chapter } from '../types';

const isExternalUrl = (href: string): boolean => {
  return /^(?:https?:|mailto:|ftp:|tel:)/i.test(href);
};

const IMAGE_FILE_HREF_RE = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)(?:[?#].*)?$/i;

interface PreviewableContentImage {
  el: Element;
  src: string;
  alt?: string;
}

function collectPreviewableImages(container: HTMLElement): PreviewableContentImage[] {
  const candidates: Element[] = [];
  container.querySelectorAll('img[src]').forEach((el) => {
    if (el.hasAttribute('data-epub-missing-image')) return;
    if (el.closest('pre, .inlinemediaobject')) return;
    candidates.push(el);
  });
  container.querySelectorAll('svg image').forEach((el) => {
    if (el.closest('pre, .inlinemediaobject')) return;
    if (el.getAttribute('href') || el.getAttribute('xlink:href')) {
      candidates.push(el);
    }
  });

  candidates.sort((a, b) => {
    const pos = a.compareDocumentPosition(b);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });

  return candidates.flatMap((el) => {
    if (el.tagName.toLowerCase() === 'image') {
      const src = el.getAttribute('href') || el.getAttribute('xlink:href');
      if (!src) return [];
      const alt =
        el.closest('figure')?.querySelector('figcaption')?.textContent?.trim() || undefined;
      return [{ el, src, alt }];
    }
    const img = el as HTMLImageElement;
    const src = img.currentSrc || img.getAttribute('src');
    if (!src) return [];
    return [{ el, src, alt: img.alt || undefined }];
  });
}

interface ImagePreviewState {
  open: boolean;
  items: { src: string; alt?: string }[];
  current: number;
  originX: number;
  originY: number;
}

function findAnchorElement(container: HTMLElement | null, anchor: string): Element | null {
  if (!container || !anchor) return null;

  const decoded = (() => {
    try {
      return decodeURIComponent(anchor);
    } catch {
      return anchor;
    }
  })();

  const candidates = decoded === anchor ? [anchor] : [anchor, decoded];
  for (const candidate of candidates) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      const escaped = CSS.escape(candidate);
      const byId = container.querySelector(`#${escaped}`);
      if (byId) return byId;
    }

    const elements = container.querySelectorAll('[id], [name]');
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (el.getAttribute('id') === candidate || el.getAttribute('name') === candidate) {
        return el;
      }
    }
  }

  return null;
}

const { Title, Text } = Typography;
const { useToken } = theme;

const THEME_LIST: EpubThemeId[] = ['paper', 'light', 'sage', 'dark'];

interface BookReaderProps {
  book: Book;
  onClose: () => void;
}

interface PendingScrollRestore {
  scrollRatio?: number;
  scrollTop: number;
  anchor?: string;
}

/**
 * Outer wrapper that applies the active EPUB theme via Ant Design's native nested
 * `<ConfigProvider theme={...}>`, so every Ant Design component and `--antd-*` CSS
 * variable adapts natively without manual dark-mode hacks.
 */
export const BookReader: React.FC<BookReaderProps> = ({ book, onClose }) => {
  const epubTheme = useReaderSettingsStore((state) => state.settings.epubTheme);
  const epubFontSize = useReaderSettingsStore((state) => state.settings.epubFontSize);
  const epubLineHeight = useReaderSettingsStore((state) => state.settings.epubLineHeight);

  const readerThemeConfig = useMemo(
    () =>
      getReaderThemeConfig(epubTheme, {
        epubFontSize,
        epubLineHeight,
      }),
    [epubTheme, epubFontSize, epubLineHeight]
  );

  return (
    <ConfigProvider theme={readerThemeConfig}>
      <BookReaderInner book={book} onClose={onClose} />
    </ConfigProvider>
  );
};

const BookReaderInner: React.FC<BookReaderProps> = ({ book, onClose }) => {
  const { t } = useTranslation();
  const { token } = useToken();

  const gestureSettings = useGestureStore((state) => state.settings);
  const updateGestureSettings = useGestureStore((state) => state.updateSettings);

  const readerSettings = useReaderSettingsStore((state) => state.settings);
  const setEpubTheme = useReaderSettingsStore((state) => state.setEpubTheme);
  const setEpubFontSize = useReaderSettingsStore((state) => state.setEpubFontSize);
  const increaseEpubFontSize = useReaderSettingsStore((state) => state.increaseEpubFontSize);
  const decreaseEpubFontSize = useReaderSettingsStore((state) => state.decreaseEpubFontSize);
  const setEpubLineHeight = useReaderSettingsStore((state) => state.setEpubLineHeight);
  const setEpubContentWidth = useReaderSettingsStore((state) => state.setEpubContentWidth);
  const setTocWidgetMode = useReaderSettingsStore((state) => state.setTocWidgetMode);
  const setTocWidgetPosition = useReaderSettingsStore((state) => state.setTocWidgetPosition);
  const setControlWidgetMode = useReaderSettingsStore((state) => state.setControlWidgetMode);
  const setControlWidgetPosition = useReaderSettingsStore((state) => state.setControlWidgetPosition);
  const resetFloatingPositions = useReaderSettingsStore((state) => state.resetFloatingPositions);
  const resetReaderSettings = useReaderSettingsStore((state) => state.resetSettings);

  const activeSwatch = READER_THEME_SWATCHES[readerSettings.epubTheme] ?? READER_THEME_SWATCHES.paper;

  const [chapters, setChapters] = useState<ParsedChapter[]>([]);
  const [tableOfContents, setTableOfContents] = useState<Chapter[]>([]);
  const [currentChapterIndex, setCurrentChapterIndex] = useState(0);
  const [chapterScrollRatio, setChapterScrollRatio] = useState(0);
  const [imageManager, setImageManager] = useState<ImageResourceManager | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<BookLoadError | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [tocToChapterMap, setTocToChapterMap] = useState<Map<string, number>>(new Map());
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const [activeWidget, setActiveWidget] = useState<'toc' | 'control'>('control');
  const [imagePreview, setImagePreview] = useState<ImagePreviewState | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const chapterContentRef = useRef<HTMLDivElement>(null);
  const chapterScrollRatioRef = useRef(0);
  const isRestoredRef = useRef(false);
  const pendingScrollRestoreRef = useRef<PendingScrollRestore | null>(null);
  const chaptersRef = useRef<ParsedChapter[]>([]);
  const currentChapterIndexRef = useRef(0);
  const persisterRef = useRef(createProgressPersister(saveProgress, 350));

  useEffect(() => {
    chaptersRef.current = chapters;
  }, [chapters]);

  useEffect(() => {
    currentChapterIndexRef.current = currentChapterIndex;
  }, [currentChapterIndex]);

  const buildProgressSnapshot = useCallback(
    (chapterIndex: number, scrollTop: number, scrollRatio: number): ReadingProgress | null => {
      const list = chaptersRef.current;
      if (list.length === 0) return null;
      const clampedIdx = Math.max(0, Math.min(chapterIndex, list.length - 1));
      const chapter = list[clampedIdx];
      if (!chapter) return null;

      return {
        bookId: book.id,
        format: 'epub',
        currentChapter: chapter.id,
        currentChapterIndex: clampedIdx,
        currentPosition: Math.max(0, Math.round(scrollTop)),
        scrollRatio,
        lastReadAt: new Date(),
        totalProgress: calculateEpubTotalProgress(clampedIdx, list.length, scrollRatio),
        updatedAt: Date.now(),
      };
    },
    [book.id]
  );

  const buildTocToChapterMap = useCallback(
    (toc: Chapter[], parsedChapters: ParsedChapter[]): Map<string, number> => {
      const mapping = new Map<string, number>();

      const indexByPath = new Map<string, number>();
      const indexByLowerPath = new Map<string, number>();
      const indexById = new Map<string, number>();

      parsedChapters.forEach((ch, idx) => {
        indexById.set(ch.id, idx);
        const normPath = normalizeZipPath(ch.href.split('#')[0]);
        if (normPath) {
          if (!indexByPath.has(normPath)) indexByPath.set(normPath, idx);
          const lower = normPath.toLowerCase();
          if (!indexByLowerPath.has(lower)) indexByLowerPath.set(lower, idx);
        }
      });

      const findChapterIndex = (chapterId: string, href: string): number => {
        const filePart = normalizeZipPath(href.split('#')[0]);
        if (filePart) {
          const exact = indexByPath.get(filePart);
          if (exact !== undefined) return exact;

          const lower = indexByLowerPath.get(filePart.toLowerCase());
          if (lower !== undefined) return lower;
        }

        const byId = indexById.get(chapterId);
        if (byId !== undefined) return byId;

        if (filePart) {
          const fileName = filePart.split('/').pop()?.toLowerCase();
          if (fileName) {
            const matches = parsedChapters
              .map((ch, idx) => ({ ch, idx }))
              .filter(({ ch }) => {
                const chName = normalizeZipPath(ch.href.split('#')[0]).split('/').pop()?.toLowerCase();
                return chName === fileName;
              });
            if (matches.length === 1) return matches[0].idx;
          }
        }

        return -1;
      };

      const processChapter = (chapter: Chapter) => {
        const index = findChapterIndex(chapter.id, chapter.href);
        if (index >= 0) {
          mapping.set(chapter.id, index);
        }
        if (chapter.children) {
          chapter.children.forEach(processChapter);
        }
      };

      toc.forEach(processChapter);

      parsedChapters.forEach((ch, index) => {
        if (!mapping.has(ch.id)) {
          mapping.set(ch.id, index);
        }
      });

      return mapping;
    },
    []
  );

  // Load EPUB & saved reading progress together before enabling persistence
  useEffect(() => {
    let cancelled = false;
    let localImageManager: ImageResourceManager | null = null;
    const persister = persisterRef.current;

    const loadBook = async () => {
      isRestoredRef.current = false;
      pendingScrollRestoreRef.current = null;
      setLoading(true);
      setLoadError(null);
      setChapters([]);
      setTableOfContents([]);
      setImageManager(null);

      try {
        const [parsed, savedProgress] = await Promise.all([
          epubParser.load(book.file),
          getProgress(book.id).catch((err) => {
            console.warn('[BookReader] Failed to read saved progress:', err);
            return undefined;
          }),
        ]);

        if (cancelled) return;

        localImageManager = new ImageResourceManager(book.id, { maxCacheSize: 1000 });
        parsed.images.forEach((img) => {
          localImageManager!.registerImage(img.id, img.path, img.blob);
        });

        const mapping = buildTocToChapterMap(parsed.tableOfContents, parsed.chapters);
        const restoredChapterIdx = resolveRestoredEpubChapterIndex(savedProgress, parsed.chapters);

        pendingScrollRestoreRef.current = savedProgress
          ? {
              scrollRatio: savedProgress.scrollRatio,
              scrollTop: savedProgress.currentPosition ?? 0,
            }
          : {
              scrollRatio: 0,
              scrollTop: 0,
            };

        chaptersRef.current = parsed.chapters;
        currentChapterIndexRef.current = restoredChapterIdx;

        setImageManager(localImageManager);
        setChapters(parsed.chapters);
        setTableOfContents(parsed.tableOfContents);
        setTocToChapterMap(mapping);
        setCurrentChapterIndex(restoredChapterIdx);
        setChapterScrollRatio(savedProgress?.scrollRatio ?? 0);
        chapterScrollRatioRef.current = savedProgress?.scrollRatio ?? 0;
      } catch (error) {
        if (cancelled) return;
        const normalized = normalizeBookError(error, {
          code: 'EPUB_PARSE_ERROR',
          stage: 'parse_chapters',
          format: 'epub',
          diagnostics: {
            bookId: book.id,
            fileSize: book.file?.size,
            mimeType: book.file?.type || undefined,
          },
        });
        console.error('[BookReader] Failed to load EPUB:', normalized);
        setLoadError(normalized);
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void loadBook();

    return () => {
      cancelled = true;
      void persister.flush();
      if (localImageManager) {
        localImageManager.dispose();
        localImageManager = null;
      }
    };
  }, [book.id, book.file, retryToken, buildTocToChapterMap]);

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

  // Hydrate chapter HTML: resolve <img>, SVG <image>, and syntax highlight code blocks in one DOM pass
  const currentChapter = useMemo(() => {
    const chapter = chapters[currentChapterIndex];
    if (!chapter || !imageManager) return chapter;

    const parser = new DOMParser();
    const doc = parser.parseFromString(chapter.content, 'text/html');

    const imgElements = doc.querySelectorAll('img[data-epub-image]');
    imgElements.forEach((img) => {
      const imageId = img.getAttribute('data-epub-image');
      if (imageId) {
        const imageUrl = imageManager.getImageUrl(imageId);
        if (imageUrl) {
          img.setAttribute('src', imageUrl);
        }
      }
    });

    const svgImageElements = doc.querySelectorAll('image[data-epub-image]');
    svgImageElements.forEach((svgImg) => {
      const imageId = svgImg.getAttribute('data-epub-image');
      if (imageId) {
        const imageUrl = imageManager.getImageUrl(imageId);
        if (imageUrl) {
          svgImg.setAttribute('href', imageUrl);
          svgImg.setAttribute('xlink:href', imageUrl);
        }
      }
    });

    processCodeBlocksInDocument(doc);

    return {
      ...chapter,
      content: doc.body.innerHTML,
    };
  }, [chapters, currentChapterIndex, imageManager]);

  // Restore scroll position (initial load OR chapter switch with anchor)
  useEffect(() => {
    if (loading || !currentChapter || !pendingScrollRestoreRef.current) {
      return;
    }

    const pending = pendingScrollRestoreRef.current;
    let raf1 = 0;
    let raf2 = 0;
    let cancelled = false;

    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (cancelled) return;

        const container = scrollContainerRef.current;
        if (!container) return;

        pendingScrollRestoreRef.current = null;

        if (pending.anchor) {
          const anchorEl = findAnchorElement(chapterContentRef.current, pending.anchor);
          if (anchorEl) {
            anchorEl.scrollIntoView({ behavior: 'auto', block: 'start' });
          } else {
            container.scrollTop = 0;
          }
        } else {
          const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
          let targetTop = 0;
          if (typeof pending.scrollRatio === 'number' && pending.scrollRatio > 0 && maxScroll > 0) {
            targetTop = Math.round(pending.scrollRatio * maxScroll);
          } else if (pending.scrollTop > 0) {
            targetTop = Math.min(pending.scrollTop, maxScroll);
          }
          container.scrollTop = targetTop;
        }

        const maxScrollAfter = Math.max(0, container.scrollHeight - container.clientHeight);
        const ratioAfter = maxScrollAfter > 0 ? container.scrollTop / maxScrollAfter : 0;
        chapterScrollRatioRef.current = ratioAfter;
        setChapterScrollRatio(ratioAfter);

        requestAnimationFrame(() => {
          if (!cancelled) {
            isRestoredRef.current = true;
          }
        });
      });
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [loading, currentChapter]);

  // Preserve reading position ratio when typography/layout settings or viewport dimensions change
  const prevTypographyRef = useRef({
    fontSize: readerSettings.epubFontSize,
    lineHeight: readerSettings.epubLineHeight,
    contentWidth: readerSettings.epubContentWidth,
  });
  const isLayoutRelocatingRef = useRef(false);
  const lastViewportSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const prev = prevTypographyRef.current;
    const changed =
      prev.fontSize !== readerSettings.epubFontSize ||
      prev.lineHeight !== readerSettings.epubLineHeight ||
      prev.contentWidth !== readerSettings.epubContentWidth;

    if (!changed) return;

    prevTypographyRef.current = {
      fontSize: readerSettings.epubFontSize,
      lineHeight: readerSettings.epubLineHeight,
      contentWidth: readerSettings.epubContentWidth,
    };

    if (!isRestoredRef.current) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const savedRatio = chapterScrollRatioRef.current;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    if (maxScroll > 0 && savedRatio > 0) {
      isLayoutRelocatingRef.current = true;
      container.scrollTop = Math.round(savedRatio * maxScroll);
      const rafId = requestAnimationFrame(() => {
        isLayoutRelocatingRef.current = false;
      });
      return () => {
        cancelAnimationFrame(rafId);
        isLayoutRelocatingRef.current = false;
      };
    }
  }, [
    readerSettings.epubFontSize,
    readerSettings.epubLineHeight,
    readerSettings.epubContentWidth,
  ]);

  // Keep chapter reading position aligned on browser zoom or window resize
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;

    lastViewportSizeRef.current = {
      width: container.clientWidth,
      height: container.clientHeight,
    };

    let rafId: number | null = null;
    const observer = new ResizeObserver(() => {
      if (!isRestoredRef.current) return;
      const nextW = container.clientWidth;
      const nextH = container.clientHeight;
      if (nextW <= 0 || nextH <= 0) return;

      const prev = lastViewportSizeRef.current;
      if (Math.abs(nextW - prev.width) < 1 && Math.abs(nextH - prev.height) < 1) {
        return;
      }
      lastViewportSizeRef.current = { width: nextW, height: nextH };

      const savedRatio = chapterScrollRatioRef.current;
      const maxScroll = Math.max(0, container.scrollHeight - nextH);
      if (maxScroll > 0 && savedRatio > 0) {
        isLayoutRelocatingRef.current = true;
        container.scrollTop = Math.round(savedRatio * maxScroll);
        if (rafId !== null) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          rafId = null;
          isLayoutRelocatingRef.current = false;
        });
      }
    });

    observer.observe(container);
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
      isLayoutRelocatingRef.current = false;
    };
  }, []);

  // Scroll listener on full-viewport reading canvas
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      if (isLayoutRelocatingRef.current) return;

      const scrollTop = container.scrollTop;
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;

      chapterScrollRatioRef.current = ratio;
      setChapterScrollRatio(ratio);

      if (!isRestoredRef.current) return;

      const snapshot = buildProgressSnapshot(currentChapterIndexRef.current, scrollTop, ratio);
      if (snapshot) {
        persisterRef.current.schedule(snapshot);
      }
    };

    container.addEventListener('scroll', handleScroll, { passive: true });
    return () => container.removeEventListener('scroll', handleScroll);
  }, [buildProgressSnapshot]);

  const navigateToChapter = useCallback(
    (targetIndex: number, anchor?: string) => {
      if (targetIndex < 0 || targetIndex >= chapters.length) return;

      if (targetIndex === currentChapterIndex) {
        const container = scrollContainerRef.current;
        if (anchor) {
          const anchorEl = findAnchorElement(chapterContentRef.current, anchor);
          if (anchorEl) {
            anchorEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          } else if (container) {
            container.scrollTo({ top: 0, behavior: 'smooth' });
          }
        } else if (container) {
          container.scrollTo({ top: 0, behavior: 'smooth' });
        }

        const snapshot = buildProgressSnapshot(
          targetIndex,
          container?.scrollTop ?? 0,
          chapterScrollRatioRef.current
        );
        if (snapshot) {
          void persisterRef.current.saveNow(snapshot);
        }
        return;
      }

      isRestoredRef.current = false;
      pendingScrollRestoreRef.current = {
        scrollRatio: 0,
        scrollTop: 0,
        anchor,
      };
      currentChapterIndexRef.current = targetIndex;
      chapterScrollRatioRef.current = 0;
      setCurrentChapterIndex(targetIndex);
      setChapterScrollRatio(0);

      const snapshot = buildProgressSnapshot(targetIndex, 0, 0);
      if (snapshot) {
        void persisterRef.current.saveNow(snapshot);
      }
    },
    [chapters.length, currentChapterIndex, buildProgressSnapshot]
  );

  const handleTocSelect = useCallback(
    (chapterId: string, anchor?: string) => {
      const index = tocToChapterMap.get(chapterId);
      if (index !== undefined && index >= 0) {
        navigateToChapter(index, anchor);
        return;
      }

      const fallbackIndex = chapters.findIndex((ch) => ch.id === chapterId);
      if (fallbackIndex >= 0) {
        navigateToChapter(fallbackIndex, anchor);
      } else {
        message.warning(t('reader.chapterNotFound'));
      }
    },
    [tocToChapterMap, chapters, navigateToChapter, t]
  );

  const goToPrevious = useCallback(() => {
    navigateToChapter(currentChapterIndex - 1);
  }, [navigateToChapter, currentChapterIndex]);

  const goToNext = useCallback(() => {
    navigateToChapter(currentChapterIndex + 1);
  }, [navigateToChapter, currentChapterIndex]);

  // Keyboard shortcuts: Left/Right chapter nav, [ toggle TOC, Escape step down full panels
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (imagePreview?.open) return;

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }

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
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === 'ArrowLeft') {
          goToPrevious();
        } else if (e.key === 'ArrowRight') {
          goToNext();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    goToPrevious,
    goToNext,
    readerSettings.tocWidget.mode,
    readerSettings.controlWidget.mode,
    setTocWidgetMode,
    setControlWidgetMode,
    imagePreview?.open,
  ]);

  const handleClose = useCallback(async () => {
    await persisterRef.current.flush();
    onClose();
  }, [onClose]);

  const handleRetry = useCallback(() => {
    setRetryToken((prev) => prev + 1);
  }, []);

  const currentTocId = useMemo(() => {
    if (!currentChapter) return undefined;
    for (const [tocId, index] of tocToChapterMap) {
      if (index === currentChapterIndex) {
        return tocId;
      }
    }
    return currentChapter.id;
  }, [currentChapter, tocToChapterMap, currentChapterIndex]);

  const totalProgressPercent = useMemo(() => {
    if (chapters.length === 0) return 0;
    return Math.round(
      calculateEpubTotalProgress(currentChapterIndex, chapters.length, chapterScrollRatio)
    );
  }, [chapters.length, currentChapterIndex, chapterScrollRatio]);

  // Open antd Image preview (with zoom-from-origin animation) for content images
  const openImagePreview = useCallback((imageEl: Element): boolean => {
    const container = chapterContentRef.current;
    if (!container) return false;

    const candidates = collectPreviewableImages(container);
    const current = candidates.findIndex(({ el }) => el === imageEl);
    if (current < 0) return false;

    const rect = imageEl.getBoundingClientRect();
    setImagePreview({
      open: true,
      items: candidates.map(({ src, alt }) => ({ src, alt })),
      current,
      originX: rect.left + rect.width / 2,
      originY: rect.top + rect.height / 2,
    });
    return true;
  }, []);

  // Handle internal & external links within chapter content
  const handleContentClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target as Element;
      const anchor = target.closest('a');
      const rawHref = anchor?.getAttribute('href')?.trim();
      const imageEl = target.closest('img, svg image');

      if (imageEl) {
        const isLinked = !!anchor && !!rawHref;
        const linkTargetsImage =
          isLinked &&
          (IMAGE_FILE_HREF_RE.test(rawHref) ||
            IMAGE_FILE_HREF_RE.test(anchor?.getAttribute('data-epub-href')?.trim() || ''));

        if (!isLinked || linkTargetsImage) {
          if (openImagePreview(imageEl)) {
            event.preventDefault();
            return;
          }
        }
      }

      if (!anchor) return;

      if (!rawHref) return;

      if (isExternalUrl(rawHref)) {
        event.preventDefault();
        window.open(rawHref, '_blank', 'noopener,noreferrer');
        return;
      }

      event.preventDefault();

      const resolvedAttr = anchor.getAttribute('data-epub-href')?.trim();
      const effectiveHref =
        resolvedAttr ||
        (rawHref.startsWith('#')
          ? rawHref
          : resolveEpubPath(currentChapter?.href || '', rawHref, { keepFragment: true }));

      const hashIdx = effectiveHref.indexOf('#');
      const targetFile = hashIdx >= 0 ? effectiveHref.slice(0, hashIdx) : effectiveHref;
      const targetAnchor = hashIdx >= 0 ? effectiveHref.slice(hashIdx + 1) : '';

      let targetChapterIndex: number;
      if (!targetFile) {
        targetChapterIndex = currentChapterIndex;
      } else {
        const normTarget = normalizeZipPath(targetFile);
        targetChapterIndex = chapters.findIndex(
          (ch) => normalizeZipPath(ch.href.split('#')[0]) === normTarget
        );

        if (targetChapterIndex < 0) {
          const lowerTarget = normTarget.toLowerCase();
          targetChapterIndex = chapters.findIndex(
            (ch) => normalizeZipPath(ch.href.split('#')[0]).toLowerCase() === lowerTarget
          );
        }

        if (targetChapterIndex < 0) {
          const targetBase = normTarget.split('/').pop()?.toLowerCase();
          if (targetBase) {
            targetChapterIndex = chapters.findIndex(
              (ch) =>
                normalizeZipPath(ch.href.split('#')[0]).split('/').pop()?.toLowerCase() ===
                targetBase
            );
          }
        }
      }

      if (targetChapterIndex >= 0) {
        navigateToChapter(targetChapterIndex, targetAnchor || undefined);
      } else {
        message.warning(t('reader.chapterNotFound'));
      }
    },
    [chapters, currentChapter, currentChapterIndex, navigateToChapter, openImagePreview, t]
  );

  if (loadError) {
    return (
      <div style={{ height: '100vh', width: '100vw', overflow: 'auto', backgroundColor: token.colorBgLayout }}>
        <ReaderErrorDisplay error={loadError} onRetry={handleRetry} onBack={handleClose} />
      </div>
    );
  }

  const previewChapterIndex = scrubIndex ?? currentChapterIndex;
  const previewChapterTitle = chapters[previewChapterIndex]?.title || book.metadata.title;

  // SVG progress ring geometry for collapsed control orb
  const ringRadius = 18;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - totalProgressPercent / 100);

  return (
    <div
      className={activeSwatch.isDark ? 'reader-theme-dark' : undefined}
      style={{
        height: '100vh',
        width: '100vw',
        overflow: 'hidden',
        backgroundColor: token.colorBgLayout,
        color: token.colorText,
        position: 'relative',
        transition: 'background-color 0.25s ease, color 0.25s ease',
      }}
    >
      <GestureOverlay />

      {imagePreview && (
        <Image.PreviewGroup
          items={imagePreview.items}
          styles={{
            popup: {
              body: {
                transformOrigin: `${imagePreview.originX}px ${imagePreview.originY}px`,
              },
            },
          }}
          preview={{
            open: imagePreview.open,
            current: imagePreview.current,
            onChange: (current) => {
              setImagePreview((prev) => (prev ? { ...prev, current } : prev));
            },
            onOpenChange: (open) => {
              setImagePreview((prev) => (prev ? { ...prev, open } : prev));
            },
            afterOpenChange: (open) => {
              if (!open) {
                setImagePreview((prev) => (prev && !prev.open ? null : prev));
              }
            },
          }}
        />
      )}

      {/* Full-Viewport Reading Canvas (ALWAYS 100vw x 100vh, floating widgets render above it) */}
      <main
        ref={scrollContainerRef}
        data-gesture-scrollable
        style={{
          height: '100%',
          width: '100%',
          overflow: 'auto',
        }}
      >
        {loading ? (
          <div
            style={{
              maxWidth: readerSettings.epubContentWidth,
              margin: '0 auto',
              padding: '72px 28px 110px',
            }}
          >
            <Skeleton active paragraph={{ rows: 12 }} />
          </div>
        ) : currentChapter ? (
          <article
            style={{
              maxWidth: readerSettings.epubContentWidth,
              margin: '0 auto',
              padding: '64px 28px 112px',
            }}
          >
            <Title
              level={2}
              style={{
                textAlign: 'center',
                fontSize: Math.round(readerSettings.epubFontSize * 1.6),
                lineHeight: 1.35,
                letterSpacing: '-0.015em',
                marginBottom: token.marginLG,
                color: token.colorTextHeading,
              }}
            >
              {currentChapter.title}
            </Title>

            <Divider />

            {/* Inherits all --antd-* CSS variables natively from nested ConfigProvider */}
            <div
              ref={chapterContentRef}
              className="chapter-content"
              dangerouslySetInnerHTML={{ __html: currentChapter.content || '' }}
              onClick={handleContentClick}
              style={{
                fontSize: readerSettings.epubFontSize,
                lineHeight: readerSettings.epubLineHeight,
                color: token.colorText,
                userSelect: 'text',
                WebkitUserSelect: 'text',
                MozUserSelect: 'text',
                msUserSelect: 'text',
              }}
            />

            {/* End-of-chapter quick pagination */}
            <div
              style={{
                marginTop: token.marginXL * 2,
                paddingTop: token.paddingLG,
                borderTop: `1px solid ${token.colorBorderSecondary}`,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 16,
              }}
            >
              <Button
                icon={<LeftOutlined />}
                onClick={goToPrevious}
                disabled={currentChapterIndex === 0}
                size="large"
                style={{ flex: 1 }}
              >
                {t('reader.previous')}
              </Button>
              <Button
                type="primary"
                icon={<RightOutlined />}
                iconPlacement="end"
                onClick={goToNext}
                disabled={currentChapterIndex === chapters.length - 1}
                size="large"
                style={{ flex: 1 }}
              >
                {t('reader.next')}
              </Button>
            </div>
          </article>
        ) : (
          <div style={{ textAlign: 'center', paddingTop: 140 }}>{t('reader.noContent')}</div>
        )}
      </main>

      {/* Floating Widget 1: Draggable 3-Mode Table of Contents */}
      {!loading && (
        <FloatingWidget
          id="epub-toc"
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
                style={{
                  maxWidth: 168,
                  fontSize: 13,
                  cursor: 'pointer',
                }}
                onClick={() => setTocWidgetMode('full')}
              >
                {currentChapter?.title || book.metadata.title}
              </Text>
              <Divider orientation="vertical" style={{ margin: '0 2px' }} />
              {modeControls}
            </div>
          )}
          renderFull={({ dragHandleProps, modeControls }) => (
            <div className="floating-toc-card">
              <TableOfContents
                chapters={tableOfContents}
                currentChapterId={currentTocId}
                onSelect={handleTocSelect}
                dragHandleProps={dragHandleProps}
                headerExtra={modeControls}
              />
            </div>
          )}
        />
      )}

      {/* Floating Widget 2: Draggable 3-Mode Reading Control Panel */}
      {!loading && chapters.length > 0 && (
        <FloatingWidget
          id="epub-controls"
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
                  {totalProgressPercent}%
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

              <Tooltip title={`${t('reader.previous')} (←)`}>
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<LeftOutlined />}
                  onClick={goToPrevious}
                  disabled={currentChapterIndex === 0}
                  aria-label={t('reader.previous')}
                />
              </Tooltip>

              <Text
                strong
                className="tabular-nums"
                style={{ fontSize: 12, padding: '0 4px', whiteSpace: 'nowrap', cursor: 'pointer' }}
                onClick={() => setControlWidgetMode('full')}
              >
                {currentChapterIndex + 1}/{chapters.length} · {totalProgressPercent}%
              </Text>

              <Tooltip title={`${t('reader.next')} (→)`}>
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<RightOutlined />}
                  onClick={goToNext}
                  disabled={currentChapterIndex === chapters.length - 1}
                  aria-label={t('reader.next')}
                />
              </Tooltip>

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
                {/* Chapter Progress Scrubber */}
                <div>
                  <div className="floating-section-row">
                    <Text ellipsis style={{ fontSize: 12, maxWidth: 230, color: token.colorTextSecondary }}>
                      {previewChapterTitle}
                    </Text>
                    <Text strong className="tabular-nums" style={{ fontSize: 12 }}>
                      {previewChapterIndex + 1} / {chapters.length} ({totalProgressPercent}%)
                    </Text>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
                    <Button
                      size="small"
                      shape="circle"
                      icon={<LeftOutlined />}
                      onClick={goToPrevious}
                      disabled={currentChapterIndex === 0}
                      aria-label={t('reader.previous')}
                    />
                    <Slider
                      min={0}
                      max={Math.max(0, chapters.length - 1)}
                      value={previewChapterIndex}
                      onChange={(val) => setScrubIndex(val)}
                      onChangeComplete={(val) => {
                        setScrubIndex(null);
                        navigateToChapter(val);
                      }}
                      tooltip={{ open: false }}
                      style={{ flex: 1, margin: '4px 6px' }}
                    />
                    <Button
                      size="small"
                      shape="circle"
                      icon={<RightOutlined />}
                      onClick={goToNext}
                      disabled={currentChapterIndex === chapters.length - 1}
                      aria-label={t('reader.next')}
                    />
                  </div>
                </div>

                <Divider style={{ margin: '2px 0' }} />

                {/* Theme Swatches */}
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

                {/* Font Size Stepper + Slider */}
                <div>
                  <div className="floating-section-row">
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t('reader.fontSize')}
                    </Text>
                    <Space size={6}>
                      <Button
                        size="small"
                        shape="circle"
                        icon={<MinusOutlined />}
                        onClick={decreaseEpubFontSize}
                        disabled={readerSettings.epubFontSize <= EPUB_FONT_SIZE_MIN}
                      />
                      <Text strong className="tabular-nums" style={{ minWidth: 38, textAlign: 'center', fontSize: 12 }}>
                        {readerSettings.epubFontSize}px
                      </Text>
                      <Button
                        size="small"
                        shape="circle"
                        icon={<PlusOutlined />}
                        onClick={increaseEpubFontSize}
                        disabled={readerSettings.epubFontSize >= EPUB_FONT_SIZE_MAX}
                      />
                    </Space>
                  </div>
                  <Slider
                    min={EPUB_FONT_SIZE_MIN}
                    max={EPUB_FONT_SIZE_MAX}
                    step={EPUB_FONT_SIZE_STEP}
                    value={readerSettings.epubFontSize}
                    onChange={setEpubFontSize}
                    style={{ margin: '6px 4px 2px' }}
                  />
                </div>

                {/* Line Height & Content Width side-by-side */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div>
                    <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 6 }}>
                      {t('reader.lineHeight')}
                    </Text>
                    <Segmented
                      block
                      size="small"
                      value={
                        readerSettings.epubLineHeight <= 1.5
                          ? 1.4
                          : readerSettings.epubLineHeight >= 1.9
                            ? 2.0
                            : 1.7
                      }
                      onChange={(val) => setEpubLineHeight(Number(val))}
                      options={[
                        { label: t('reader.lineHeightCompact'), value: 1.4 },
                        { label: t('reader.lineHeightStandard'), value: 1.7 },
                        { label: t('reader.lineHeightRelaxed'), value: 2.0 },
                      ]}
                    />
                  </div>
                  <div>
                    <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 6 }}>
                      {t('reader.contentWidth')}
                    </Text>
                    <Segmented
                      block
                      size="small"
                      value={
                        readerSettings.epubContentWidth <= 720
                          ? 680
                          : readerSettings.epubContentWidth >= 940
                            ? 1020
                            : 820
                      }
                      onChange={(val) => setEpubContentWidth(Number(val))}
                      options={[
                        { label: t('reader.widthNarrow'), value: 680 },
                        { label: t('reader.widthStandard'), value: 820 },
                        { label: t('reader.widthWide'), value: 1020 },
                      ]}
                    />
                  </div>
                </div>

                <Divider style={{ margin: '2px 0' }} />

                {/* Utility Footer */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <GestureIndicator
                    onClick={() => {
                      updateGestureSettings({ enabled: !gestureSettings.enabled });
                    }}
                  />
                  <Space size={6}>
                    <Tooltip title={t('reader.resetWidgetPositions')}>
                      <Button
                        size="small"
                        icon={<AimOutlined />}
                        onClick={resetFloatingPositions}
                        aria-label={t('reader.resetWidgetPositions')}
                      />
                    </Tooltip>
                    <Button size="small" icon={<UndoOutlined />} onClick={resetReaderSettings}>
                      {t('reader.resetSettings')}
                    </Button>
                  </Space>
                </div>
              </div>
            </div>
          )}
        />
      )}
    </div>
  );
};
