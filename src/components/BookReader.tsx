import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Space,
  Typography,
  Divider,
  message,
  Progress,
  Skeleton,
  Popover,
  Slider,
  Segmented,
  Tooltip,
  theme,
} from 'antd';
import {
  LeftOutlined,
  RightOutlined,
  HomeOutlined,
  MenuOutlined,
  FontSizeOutlined,
  UndoOutlined,
  CheckOutlined,
  MinusOutlined,
  PlusOutlined,
} from '@ant-design/icons';
import { AnimatePresence, motion } from 'framer-motion';
import { TableOfContents } from './TableOfContents';
import { ReaderErrorDisplay } from './ReaderErrorDisplay';
import { GestureIndicator } from './gesture/GestureIndicator';
import { GestureOverlay } from './gesture/GestureOverlay';
import { useGestureStore } from '../stores/gestureStore';
import {
  useReaderSettingsStore,
  EPUB_THEMES,
  EPUB_FONT_SIZE_MIN,
  EPUB_FONT_SIZE_MAX,
  EPUB_FONT_SIZE_STEP,
  type EpubThemeId,
} from '../stores/readerSettingsStore';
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

export const BookReader: React.FC<BookReaderProps> = ({ book, onClose }) => {
  const { t } = useTranslation();
  const { token } = useToken();

  const gestureSettings = useGestureStore((state) => state.settings);
  const updateGestureSettings = useGestureStore((state) => state.updateSettings);

  const readerSettings = useReaderSettingsStore((state) => state.settings);
  const setTocVisible = useReaderSettingsStore((state) => state.setTocVisible);
  const toggleTocVisible = useReaderSettingsStore((state) => state.toggleTocVisible);
  const setTocPinned = useReaderSettingsStore((state) => state.setTocPinned);
  const setEpubTheme = useReaderSettingsStore((state) => state.setEpubTheme);
  const setEpubFontSize = useReaderSettingsStore((state) => state.setEpubFontSize);
  const increaseEpubFontSize = useReaderSettingsStore((state) => state.increaseEpubFontSize);
  const decreaseEpubFontSize = useReaderSettingsStore((state) => state.decreaseEpubFontSize);
  const setEpubLineHeight = useReaderSettingsStore((state) => state.setEpubLineHeight);
  const setEpubContentWidth = useReaderSettingsStore((state) => state.setEpubContentWidth);
  const resetReaderSettings = useReaderSettingsStore((state) => state.resetSettings);

  const activeTheme = EPUB_THEMES[readerSettings.epubTheme] ?? EPUB_THEMES.paper;

  const [chapters, setChapters] = useState<ParsedChapter[]>([]);
  const [tableOfContents, setTableOfContents] = useState<Chapter[]>([]);
  const [currentChapterIndex, setCurrentChapterIndex] = useState(0);
  const [chapterScrollRatio, setChapterScrollRatio] = useState(0);
  const [imageManager, setImageManager] = useState<ImageResourceManager | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<BookLoadError | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [tocToChapterMap, setTocToChapterMap] = useState<Map<string, number>>(new Map());
  const [chromeVisible, setChromeVisible] = useState(true);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const [isWideDesktop, setIsWideDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1240 : true
  );

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const chapterContentRef = useRef<HTMLDivElement>(null);
  const lastScrollTopRef = useRef(0);
  const chapterScrollRatioRef = useRef(0);
  const isRestoredRef = useRef(false);
  const pendingScrollRestoreRef = useRef<PendingScrollRestore | null>(null);
  const chaptersRef = useRef<ParsedChapter[]>([]);
  const currentChapterIndexRef = useRef(0);
  const persisterRef = useRef(createProgressPersister(saveProgress, 350));

  useEffect(() => {
    const handleResize = () => {
      setIsWideDesktop(window.innerWidth >= 1240);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const isPinnedLayout = isWideDesktop && readerSettings.tocPinned && readerSettings.tocVisible;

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
        lastScrollTopRef.current = container.scrollTop;
        chapterScrollRatioRef.current = ratioAfter;
        setChapterScrollRatio(ratioAfter);
        setChromeVisible(true);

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

  // Preserve reading position ratio when typography/layout settings change
  const prevTypographyRef = useRef({
    fontSize: readerSettings.epubFontSize,
    lineHeight: readerSettings.epubLineHeight,
    contentWidth: readerSettings.epubContentWidth,
  });

  useEffect(() => {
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
    const savedRatio = chapterScrollRatioRef.current;

    const rafId = requestAnimationFrame(() => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      if (maxScroll > 0 && savedRatio > 0) {
        container.scrollTop = Math.round(savedRatio * maxScroll);
      }
    });

    return () => cancelAnimationFrame(rafId);
  }, [
    readerSettings.epubFontSize,
    readerSettings.epubLineHeight,
    readerSettings.epubContentWidth,
  ]);

  // Attach scroll listener on the actual scrollable container
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      const scrollTop = container.scrollTop;
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;

      if (scrollTop > lastScrollTopRef.current && scrollTop > 72) {
        setChromeVisible(false);
      } else if (scrollTop < lastScrollTopRef.current - 6 || scrollTop <= 16) {
        setChromeVisible(true);
      }
      lastScrollTopRef.current = scrollTop;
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
      setChromeVisible(true);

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
        if (!isPinnedLayout) {
          setTocVisible(false);
        }
        return;
      }

      const fallbackIndex = chapters.findIndex((ch) => ch.id === chapterId);
      if (fallbackIndex >= 0) {
        navigateToChapter(fallbackIndex, anchor);
        if (!isPinnedLayout) {
          setTocVisible(false);
        }
      } else {
        message.warning(t('reader.chapterNotFound'));
      }
    },
    [tocToChapterMap, chapters, navigateToChapter, isPinnedLayout, setTocVisible, t]
  );

  const goToPrevious = useCallback(() => {
    navigateToChapter(currentChapterIndex - 1);
  }, [navigateToChapter, currentChapterIndex]);

  const goToNext = useCallback(() => {
    navigateToChapter(currentChapterIndex + 1);
  }, [navigateToChapter, currentChapterIndex]);

  // Keyboard shortcuts: Left/Right chapter nav, [ toggle TOC, Escape dismiss overlay
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === '[') {
        e.preventDefault();
        toggleTocVisible();
      } else if (e.key === 'Escape' && readerSettings.tocVisible && !isPinnedLayout) {
        setTocVisible(false);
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
  }, [goToPrevious, goToNext, toggleTocVisible, setTocVisible, readerSettings.tocVisible, isPinnedLayout]);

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

  // Handle internal & external links within chapter content
  const handleContentClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
      const anchor = target.closest('a');
      if (!anchor) return;

      const rawHref = anchor.getAttribute('href')?.trim();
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
    [chapters, currentChapter, currentChapterIndex, navigateToChapter, t]
  );

  const previewChapterIndex = scrubIndex ?? currentChapterIndex;
  const previewChapterTitle = chapters[previewChapterIndex]?.title || '';

  const scrubberPopoverContent = (
    <div style={{ width: 280, padding: '4px 4px 2px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
        <Text strong style={{ fontSize: token.fontSizeSM, maxWidth: 200 }} ellipsis>
          {previewChapterTitle || book.metadata.title}
        </Text>
        <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
          {previewChapterIndex + 1} / {Math.max(1, chapters.length)}
        </Text>
      </div>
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
      />
    </div>
  );

  const typographySettingsPopover = (
    <div style={{ width: 292, padding: 4 }}>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {/* Theme Swatches */}
        <div>
          <Text type="secondary" style={{ fontSize: token.fontSizeSM, display: 'block', marginBottom: 8 }}>
            {t('reader.theme')}
          </Text>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
            {THEME_LIST.map((themeId) => {
              const palette = EPUB_THEMES[themeId];
              const isActive = readerSettings.epubTheme === themeId;
              return (
                <Tooltip key={themeId} title={t(`reader.themes.${themeId}`)}>
                  <button
                    type="button"
                    className={`theme-swatch-btn ${isActive ? 'is-active' : ''}`}
                    onClick={() => setEpubTheme(themeId)}
                    aria-label={t(`reader.themes.${themeId}`)}
                    style={{
                      backgroundColor: palette.swatch,
                      borderColor: isActive ? token.colorPrimary : palette.border,
                      color: palette.isDark ? '#F5EFE6' : '#3E2723',
                      flex: 1,
                    }}
                  >
                    {isActive && <CheckOutlined style={{ fontSize: 13 }} />}
                  </button>
                </Tooltip>
              );
            })}
          </div>
        </div>

        {/* Font Size Stepper + Slider */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>{t('reader.fontSize')}</Text>
            <Space size={6}>
              <Button
                size="small"
                shape="circle"
                icon={<MinusOutlined />}
                onClick={decreaseEpubFontSize}
                disabled={readerSettings.epubFontSize <= EPUB_FONT_SIZE_MIN}
              />
              <Text strong style={{ minWidth: 38, textAlign: 'center', fontSize: token.fontSizeSM }}>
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
          />
        </div>

        {/* Line Height Segmented Presets */}
        <div>
          <Text type="secondary" style={{ fontSize: token.fontSizeSM, display: 'block', marginBottom: 6 }}>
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

        {/* Content Width Segmented Presets */}
        <div>
          <Text type="secondary" style={{ fontSize: token.fontSizeSM, display: 'block', marginBottom: 6 }}>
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

        <Button size="small" icon={<UndoOutlined />} onClick={resetReaderSettings} block>
          {t('reader.resetSettings')}
        </Button>
      </Space>
    </div>
  );

  if (loadError) {
    return (
      <div style={{ height: '100vh', overflow: 'auto' }}>
        <ReaderErrorDisplay error={loadError} onRetry={handleRetry} onBack={handleClose} />
      </div>
    );
  }

  const glassStyle: React.CSSProperties = {
    backgroundColor: activeTheme.glassBg,
    border: `1px solid ${activeTheme.glassBorder}`,
    color: activeTheme.text,
  };

  return (
    <div
      className={activeTheme.isDark ? 'reader-theme-dark' : undefined}
      style={{
        height: '100vh',
        width: '100vw',
        overflow: 'hidden',
        backgroundColor: activeTheme.bg,
        color: activeTheme.text,
        position: 'relative',
        transition: 'background-color 0.25s ease, color 0.25s ease',
      }}
    >
      <GestureOverlay />

      {/* Top edge hover reveal strip */}
      <div
        className="reader-top-hover-zone"
        onMouseEnter={() => setChromeVisible(true)}
      />

      {/* Floating Top Glass Capsule */}
      <header
        className={`reader-floating-topbar ${activeTheme.isDark ? 'floating-surface-dark' : 'floating-surface'} ${chromeVisible ? '' : 'is-hidden'}`}
        style={{
          ...glassStyle,
          left: isPinnedLayout ? 'calc(50% + 167px)' : '50%',
        }}
      >
        <Tooltip title={t('nav.backToBookshelf')}>
          <Button
            type="text"
            shape="circle"
            icon={<HomeOutlined />}
            onClick={handleClose}
            style={{ color: activeTheme.text }}
            aria-label={t('nav.backToBookshelf')}
          />
        </Tooltip>

        <Text
          strong
          style={{
            flex: 1,
            textAlign: 'center',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            padding: '0 8px',
            color: activeTheme.heading,
          }}
        >
          {currentChapter?.title || book.metadata.title}
        </Text>

        <Space size={6}>
          {chapters.length > 0 && (
            <Text style={{ fontSize: token.fontSizeSM, color: activeTheme.textSecondary, whiteSpace: 'nowrap' }}>
              {totalProgressPercent}%
            </Text>
          )}
          <GestureIndicator
            onClick={() => {
              updateGestureSettings({ enabled: !gestureSettings.enabled });
            }}
          />
        </Space>
      </header>

      {/* Floating Overlay / Pinnable TOC Panel */}
      <AnimatePresence>
        {readerSettings.tocVisible && !isPinnedLayout && (
          <motion.div
            key="epub-toc-scrim"
            className="reader-toc-scrim"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={() => setTocVisible(false)}
          />
        )}
        {readerSettings.tocVisible && (
          <motion.aside
            key="epub-toc-panel"
            className={`reader-floating-toc ${activeTheme.isDark ? 'floating-surface-dark' : 'floating-surface'}`}
            style={glassStyle}
            initial={{ opacity: 0, x: -24, scale: 0.98 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, x: -24, scale: 0.98 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
            <TableOfContents
              chapters={tableOfContents}
              currentChapterId={currentTocId}
              onSelect={handleTocSelect}
              onClose={() => setTocVisible(false)}
              pinned={readerSettings.tocPinned}
              canPin={isWideDesktop}
              onTogglePin={() => setTocPinned(!readerSettings.tocPinned)}
              isDark={activeTheme.isDark}
            />
          </motion.aside>
        )}
      </AnimatePresence>

      {/* Full-Viewport Reading Canvas */}
      <main
        ref={scrollContainerRef}
        data-gesture-scrollable
        style={{
          height: '100%',
          overflow: 'auto',
          paddingLeft: isPinnedLayout ? 348 : 0,
          transition: 'padding-left 0.22s ease',
        }}
      >
        {loading ? (
          <div
            style={{
              maxWidth: readerSettings.epubContentWidth,
              margin: '0 auto',
              padding: '88px 24px 110px',
            }}
          >
            <Skeleton active paragraph={{ rows: 12 }} />
          </div>
        ) : currentChapter ? (
          <article
            style={{
              maxWidth: readerSettings.epubContentWidth,
              margin: '0 auto',
              padding: '84px 28px 120px',
            }}
          >
            <Title
              level={2}
              style={{
                textAlign: 'center',
                marginBottom: token.marginXL,
                color: activeTheme.heading,
              }}
            >
              {currentChapter.title}
            </Title>

            <Divider style={{ borderColor: activeTheme.borderSecondary }} />

            <div
              ref={chapterContentRef}
              className="chapter-content"
              dangerouslySetInnerHTML={{ __html: currentChapter.content || '' }}
              onClick={handleContentClick}
              style={{
                fontSize: readerSettings.epubFontSize,
                lineHeight: readerSettings.epubLineHeight,
                color: activeTheme.text,
                userSelect: 'text',
                WebkitUserSelect: 'text',
                MozUserSelect: 'text',
                msUserSelect: 'text',
                '--antd-color-text': activeTheme.text,
                '--antd-color-text-secondary': activeTheme.textSecondary,
                '--antd-color-text-heading': activeTheme.heading,
                '--antd-color-border': activeTheme.border,
                '--antd-color-border-secondary': activeTheme.borderSecondary,
                '--antd-color-bg-container': activeTheme.surface,
                '--antd-color-bg-elevated': activeTheme.surface,
                '--antd-color-fill': activeTheme.fill,
                '--antd-color-fill-secondary': activeTheme.fillSecondary,
                '--antd-color-fill-alter': activeTheme.fillAlter,
                '--antd-color-primary': token.colorPrimary,
                '--antd-border-radius': `${token.borderRadius}px`,
                '--antd-border-radius-lg': `${token.borderRadiusLG}px`,
                '--antd-border-radius-sm': `${token.borderRadiusSM}px`,
                '--antd-font-family': token.fontFamily,
                '--antd-font-family-code': token.fontFamilyCode,
                '--antd-font-size': `${Math.max(12, readerSettings.epubFontSize - 2)}px`,
                '--antd-font-size-lg': `${readerSettings.epubFontSize}px`,
                '--antd-font-size-sm': `${Math.max(11, readerSettings.epubFontSize - 4)}px`,
                '--antd-line-height': readerSettings.epubLineHeight,
                '--antd-line-height-lg': readerSettings.epubLineHeight,
                '--antd-line-height-sm': readerSettings.epubLineHeight,
                '--antd-margin-xs': `${token.marginXS}px`,
                '--antd-margin-sm': `${token.marginSM}px`,
                '--antd-margin': `${token.margin}px`,
                '--antd-margin-md': `${token.marginMD}px`,
                '--antd-margin-lg': `${token.marginLG}px`,
                '--antd-margin-xl': `${token.marginXL}px`,
                '--antd-padding-xs': `${token.paddingXS}px`,
                '--antd-padding-sm': `${token.paddingSM}px`,
                '--antd-padding': `${token.padding}px`,
                '--antd-padding-md': `${token.paddingMD}px`,
                '--antd-padding-lg': `${token.paddingLG}px`,
                '--antd-padding-xl': `${token.paddingXL}px`,
              } as React.CSSProperties}
            />

            {/* End-of-chapter inline quick navigation */}
            <div
              style={{
                marginTop: token.marginXL * 2,
                paddingTop: token.paddingLG,
                borderTop: `1px solid ${activeTheme.borderSecondary}`,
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

      {/* Floating Bottom Interactive Control Dock */}
      {!loading && chapters.length > 0 && (
        <nav
          aria-label={t('reader.controls')}
          className={`reader-floating-dock ${activeTheme.isDark ? 'floating-surface-dark' : 'floating-surface'} ${chromeVisible ? '' : 'is-quiet'}`}
          style={{
            ...glassStyle,
            left: isPinnedLayout ? 'calc(50% + 167px)' : '50%',
          }}
        >
          <Tooltip title={`${t('reader.toc')} ([)`}>
            <Button
              type={readerSettings.tocVisible ? 'primary' : 'text'}
              shape="circle"
              size="small"
              icon={<MenuOutlined />}
              onClick={toggleTocVisible}
              style={!readerSettings.tocVisible ? { color: activeTheme.text } : undefined}
              aria-label={t('reader.toc')}
            />
          </Tooltip>

          <Divider orientation="vertical" style={{ margin: '0 2px', borderColor: activeTheme.border }} />

          <Tooltip title={`${t('reader.previous')} (←)`}>
            <Button
              type="text"
              shape="circle"
              size="small"
              icon={<LeftOutlined />}
              onClick={goToPrevious}
              disabled={currentChapterIndex === 0}
              style={{ color: activeTheme.text }}
              aria-label={t('reader.previous')}
            />
          </Tooltip>

          {/* Interactive Chapter Progress Scrubber Pill */}
          <Popover
            content={scrubberPopoverContent}
            trigger="click"
            placement="top"
          >
            <Button
              type="text"
              size="small"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                padding: '0 10px',
                borderRadius: 999,
                color: activeTheme.text,
              }}
            >
              <span style={{ fontSize: token.fontSizeSM, fontWeight: 500, whiteSpace: 'nowrap' }}>
                {currentChapterIndex + 1} / {chapters.length}
              </span>
              <Progress
                percent={totalProgressPercent}
                size="small"
                style={{ width: 52, margin: 0 }}
                showInfo={false}
                strokeColor={token.colorPrimary}
              />
            </Button>
          </Popover>

          <Tooltip title={`${t('reader.next')} (→)`}>
            <Button
              type="text"
              shape="circle"
              size="small"
              icon={<RightOutlined />}
              onClick={goToNext}
              disabled={currentChapterIndex === chapters.length - 1}
              style={{ color: activeTheme.text }}
              aria-label={t('reader.next')}
            />
          </Tooltip>

          <Divider orientation="vertical" style={{ margin: '0 2px', borderColor: activeTheme.border }} />

          <Popover
            content={typographySettingsPopover}
            title={t('reader.displaySettings')}
            trigger="click"
            placement="topRight"
          >
            <Tooltip title={t('reader.displaySettings')}>
              <Button
                type="text"
                shape="circle"
                size="small"
                icon={<FontSizeOutlined />}
                style={{ color: activeTheme.text }}
                aria-label={t('reader.displaySettings')}
              />
            </Tooltip>
          </Popover>
        </nav>
      )}
    </div>
  );
};
