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

const PAGE_GAP = 48;
const PAGE_BREAK_BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DETAILS',
  'DIV',
  'DL',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'UL',
]);

function findPageBreakBlock(target: Element, body: HTMLElement): Element | null {
  const isEmptyAnchor =
    (target.tagName === 'A' || target.tagName === 'SPAN') &&
    (target.textContent?.trim().length ?? 0) === 0 &&
    !target.querySelector('img, svg, image, hr, table, video, canvas');

  if (isEmptyAnchor) {
    let sibling = target.nextElementSibling;
    while (sibling) {
      if (PAGE_BREAK_BLOCK_TAGS.has(sibling.tagName.toUpperCase())) return sibling;
      if (
        (sibling.textContent?.trim().length ?? 0) > 0 ||
        sibling.querySelector('img, svg, image, hr, table, video, canvas')
      ) {
        const nestedBlock = sibling.querySelector(
          'p, div, section, article, h1, h2, h3, h4, h5, h6, li, blockquote, figure, table, pre'
        );
        if (nestedBlock) return nestedBlock;
      }
      sibling = sibling.nextElementSibling;
    }
  }

  let el: Element | null = target;
  while (el && el !== body) {
    if (PAGE_BREAK_BLOCK_TAGS.has(el.tagName.toUpperCase())) return el;
    el = el.parentElement;
  }
  return null;
}

function hasContentBefore(doc: Document, body: HTMLElement, el: Element): boolean {
  try {
    const range = doc.createRange();
    range.setStart(body, 0);
    range.setEndBefore(el);
    if (range.toString().trim().length > 0) return true;
    const fragment = range.cloneContents();
    return Boolean(fragment.querySelector('img, svg, image, hr, table, video, canvas'));
  } catch {
    return true;
  }
}

function buildChapterAnchors(
  toc: Chapter[],
  tocToChapterMap: Map<string, number>
): Map<number, string[]> {
  const anchorsByChapter = new Map<number, Set<string>>();

  const visit = (items: Chapter[]) => {
    for (const item of items) {
      const chapterIndex = tocToChapterMap.get(item.id);
      if (chapterIndex !== undefined) {
        const hashIdx = item.href.indexOf('#');
        const anchor = hashIdx >= 0 ? item.href.slice(hashIdx + 1).trim() : '';
        if (anchor) {
          let anchors = anchorsByChapter.get(chapterIndex);
          if (!anchors) {
            anchors = new Set<string>();
            anchorsByChapter.set(chapterIndex, anchors);
          }
          anchors.add(anchor);
        }
      }
      if (item.children?.length) visit(item.children);
    }
  };

  visit(toc);

  const result = new Map<number, string[]>();
  anchorsByChapter.forEach((anchors, chapterIndex) => {
    result.set(chapterIndex, Array.from(anchors));
  });
  return result;
}

function getColumnIndexForRect(
  rect: DOMRect,
  containerRect: DOMRect,
  pageWidth: number,
  gap: number,
  totalPages: number
): number {
  const stride = pageWidth + gap;
  if (stride <= 0) return 0;
  const relativeLeft = rect.left - containerRect.left;
  const index = Math.floor((relativeLeft + pageWidth * 0.5) / stride);
  return Math.max(0, Math.min(totalPages - 1, index));
}

function getColumnIndexForElement(
  el: Element,
  container: HTMLElement,
  pageWidth: number,
  gap: number,
  totalPages: number
): number {
  return getColumnIndexForRect(
    el.getBoundingClientRect(),
    container.getBoundingClientRect(),
    pageWidth,
    gap,
    totalPages
  );
}

interface PageStartMarker {
  kind: 'text' | 'element';
  node: Text | Element;
  offset: number;
}

interface ChapterPageIndex {
  startPage: number;
  pageCount: number;
  anchorPages: Map<string, number>;
}

type BookPageIndex = Map<number, ChapterPageIndex>;

function getBookTotalPages(index: BookPageIndex, chapterCount: number): number {
  const last = index.get(chapterCount - 1);
  return last ? last.startPage + last.pageCount : 0;
}

function buildHydratedChapterContent(
  chapter: ParsedChapter,
  chapterIndex: number,
  imageManager: ImageResourceManager,
  chapterAnchorsByChapter: Map<number, string[]>
): string {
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

  const chapterAnchors = chapterAnchorsByChapter.get(chapterIndex);
  if (chapterAnchors && chapterAnchors.length > 0) {
    const markedBlocks = new Set<Element>();
    for (const anchor of chapterAnchors) {
      const target = findAnchorElement(doc.body, anchor);
      if (!target) continue;
      const block = findPageBreakBlock(target, doc.body);
      if (!block || markedBlocks.has(block)) continue;
      if (!hasContentBefore(doc, doc.body, block)) continue;
      markedBlocks.add(block);
      block.classList.add('epub-page-break');
    }
  }

  return doc.body.innerHTML;
}

function waitForImagesInElement(container: HTMLElement): Promise<void> {
  const images = Array.from(container.querySelectorAll('img'));
  if (images.length === 0) return Promise.resolve();

  return Promise.all(
    images.map(
      (img) =>
        new Promise<void>((resolve) => {
          if (img.complete) {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            img.removeEventListener('load', finish);
            img.removeEventListener('error', finish);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, 3000);
          img.addEventListener('load', finish);
          img.addEventListener('error', finish);
        })
    )
  ).then(() => undefined);
}

function waitForFontsReady(timeoutMs = 2000): Promise<void> {
  const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
  if (!fonts?.ready) return Promise.resolve();
  return Promise.race([
    fonts.ready.then(() => undefined).catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

function findPageStartMarker(
  container: HTMLElement,
  pageIndex: number,
  pageWidth: number,
  gap: number
): PageStartMarker | null {
  const stride = pageWidth + gap;
  if (stride <= 0) return null;
  const containerRect = container.getBoundingClientRect();
  const columnOf = (rect: DOMRect) =>
    Math.floor((rect.left - containerRect.left + pageWidth * 0.5) / stride);
  const isEarlier = (
    top: number,
    left: number,
    current: { top: number; left: number } | null
  ): boolean =>
    !current ||
    top < current.top - 0.5 ||
    (Math.abs(top - current.top) <= 0.5 && left < current.left - 0.5);

  let bestText: { node: Text; top: number; left: number } | null = null;
  let bestMedia: { element: Element; rectIndex: number; top: number; left: number } | null = null;

  const range = document.createRange();
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const node = current as Text;
    current = walker.nextNode();
    if (!node.length || !node.textContent?.trim()) continue;
    if (node.parentElement?.closest('script, style, noscript')) continue;

    range.selectNodeContents(node);
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      const rect = rects[i];
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (columnOf(rect) !== pageIndex) continue;
      const top = rect.top - containerRect.top;
      const left = rect.left - containerRect.left;
      if (isEarlier(top, left, bestText)) {
        bestText = { node, top, left };
      }
    }
  }

  const media = Array.from(container.querySelectorAll('img, svg, hr, video, canvas, math'));
  for (const element of media) {
    const rects = element.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      const rect = rects[i];
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (columnOf(rect) !== pageIndex) continue;
      const top = rect.top - containerRect.top;
      const left = rect.left - containerRect.left;
      if (isEarlier(top, left, bestMedia)) {
        bestMedia = { element, rectIndex: i, top, left };
      }
    }
  }

  const preferText =
    bestText !== null && (!bestMedia || isEarlier(bestText.top, bestText.left, bestMedia));
  if (preferText && bestText) {
    const node = bestText.node;
    const lastIndex = node.length - 1;
    const columnAt = (offset: number): number => {
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        const rects = range.getClientRects();
        if (rects.length > 0) return columnOf(rects[0]);
      }
      return columnOf(rect);
    };

    let lo = 0;
    let hi = lastIndex;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (columnAt(mid) >= pageIndex) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    let offset = lo;
    if (columnAt(offset) !== pageIndex) {
      for (let delta = 1; delta <= 16; delta++) {
        const forward = offset + delta;
        if (forward <= lastIndex && columnAt(forward) === pageIndex) {
          offset = forward;
          break;
        }
        const backward = offset - delta;
        if (backward >= 0 && columnAt(backward) === pageIndex) {
          offset = backward;
          break;
        }
      }
    }
    return { kind: 'text', node, offset };
  }

  if (bestMedia) {
    return { kind: 'element', node: bestMedia.element, offset: bestMedia.rectIndex };
  }

  return null;
}

function getColumnIndexForMarker(
  marker: PageStartMarker,
  container: HTMLElement,
  pageWidth: number,
  gap: number,
  totalPages: number
): number | null {
  if (!container.contains(marker.node)) return null;
  const containerRect = container.getBoundingClientRect();

  if (marker.kind === 'text') {
    const node = marker.node as Text;
    if (!node.length) return 0;
    const offset = Math.max(0, Math.min(marker.offset, node.length - 1));
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      const rects = range.getClientRects();
      if (rects.length > 0) {
        return getColumnIndexForRect(rects[0], containerRect, pageWidth, gap, totalPages);
      }
      return null;
    }
    return getColumnIndexForRect(rect, containerRect, pageWidth, gap, totalPages);
  }

  const element = marker.node as Element;
  const rects = element.getClientRects();
  const rect =
    rects[Math.max(0, Math.min(marker.offset, rects.length - 1))] ??
    element.getBoundingClientRect();
  return getColumnIndexForRect(rect, containerRect, pageWidth, gap, totalPages);
}

const { Title, Text } = Typography;
const { useToken } = theme;

const THEME_LIST: EpubThemeId[] = ['paper', 'light', 'sage', 'dark'];

interface BookReaderProps {
  book: Book;
  onClose: () => void;
}

interface PendingPageTarget {
  anchor?: string;
  pageIndex?: number;
  pageRatio?: number;
  restore?: boolean;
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
  const [currentPage, setCurrentPage] = useState(0);
  const [pageCount, setPageCount] = useState(1);
  const [pageBox, setPageBox] = useState<{ width: number; height: number }>(() => ({
    width: Math.min(
      readerSettings.epubContentWidth,
      typeof window !== 'undefined'
        ? Math.max(240, window.innerWidth - 56)
        : readerSettings.epubContentWidth
    ),
    height: typeof window !== 'undefined' ? Math.max(240, window.innerHeight - 136) : 600,
  }));
  const [layoutTick, setLayoutTick] = useState(0);
  const [fontRevision, setFontRevision] = useState(0);
  const [bookPageIndex, setBookPageIndex] = useState<BookPageIndex>(() => new Map());
  const [chapterAnchorsByChapter, setChapterAnchorsByChapter] = useState<Map<number, string[]>>(
    new Map()
  );
  const [imageManager, setImageManager] = useState<ImageResourceManager | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<BookLoadError | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [tocToChapterMap, setTocToChapterMap] = useState<Map<string, number>>(new Map());
  const [activeWidget, setActiveWidget] = useState<'toc' | 'control'>('control');
  const [imagePreview, setImagePreview] = useState<ImagePreviewState | null>(null);

  const readerRootRef = useRef<HTMLDivElement>(null);
  const pageViewportRef = useRef<HTMLDivElement>(null);
  const chapterContentRef = useRef<HTMLDivElement>(null);
  const isRestoredRef = useRef(false);
  const pendingPageTargetRef = useRef<PendingPageTarget | null>(null);
  const readingMarkerRef = useRef<PageStartMarker | null>(null);
  const pageCountRef = useRef(1);
  const currentPageRef = useRef(0);
  const chaptersRef = useRef<ParsedChapter[]>([]);
  const currentChapterIndexRef = useRef(0);
  const bookPageIndexRef = useRef<BookPageIndex>(new Map());
  const totalBookPagesRef = useRef(0);
  const persisterRef = useRef(createProgressPersister(saveProgress, 350));

  useEffect(() => {
    chaptersRef.current = chapters;
  }, [chapters]);

  useEffect(() => {
    currentChapterIndexRef.current = currentChapterIndex;
  }, [currentChapterIndex]);

  const buildProgressSnapshot = useCallback(
    (chapterIndex: number, pageIndex: number, totalPages: number): ReadingProgress | null => {
      const list = chaptersRef.current;
      if (list.length === 0) return null;
      const clampedIdx = Math.max(0, Math.min(chapterIndex, list.length - 1));
      const chapter = list[clampedIdx];
      if (!chapter) return null;
      const ratio =
        totalPages > 1 ? Math.min(1, Math.max(0, pageIndex / (totalPages - 1))) : 0;
      const chapterPageInfo = bookPageIndexRef.current.get(clampedIdx);
      const totalBookPages = totalBookPagesRef.current;
      const totalProgress =
        chapterPageInfo && totalBookPages > 1
          ? Math.round(
              ((chapterPageInfo.startPage + Math.min(pageIndex, chapterPageInfo.pageCount - 1)) /
                (totalBookPages - 1)) *
                10000
            ) / 100
          : calculateEpubTotalProgress(clampedIdx, list.length, ratio);

      return {
        bookId: book.id,
        format: 'epub',
        currentChapter: chapter.id,
        currentChapterIndex: clampedIdx,
        currentPosition: pageIndex,
        scrollRatio: ratio,
        lastReadAt: new Date(),
        totalProgress: totalProgress,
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
      pendingPageTargetRef.current = null;
      readingMarkerRef.current = null;
      pageCountRef.current = 1;
      currentPageRef.current = 0;
      bookPageIndexRef.current = new Map();
      totalBookPagesRef.current = 0;
      setLoading(true);
      setLoadError(null);
      setChapters([]);
      setTableOfContents([]);
      setImageManager(null);
      setBookPageIndex(new Map());
      setChapterAnchorsByChapter(new Map());
      setCurrentPage(0);
      setPageCount(1);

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
        const anchorsByChapter = buildChapterAnchors(parsed.tableOfContents, mapping);
        const restoredChapterIdx = resolveRestoredEpubChapterIndex(savedProgress, parsed.chapters);

        pendingPageTargetRef.current = {
          pageRatio: savedProgress?.scrollRatio ?? 0,
          restore: true,
        };

        chaptersRef.current = parsed.chapters;
        currentChapterIndexRef.current = restoredChapterIdx;
        pageCountRef.current = 1;
        currentPageRef.current = 0;

        setImageManager(localImageManager);
        setChapters(parsed.chapters);
        setTableOfContents(parsed.tableOfContents);
        setTocToChapterMap(mapping);
        setChapterAnchorsByChapter(anchorsByChapter);
        setCurrentChapterIndex(restoredChapterIdx);
        setCurrentPage(0);
        setPageCount(1);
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

    return {
      ...chapter,
      content: buildHydratedChapterContent(
        chapter,
        currentChapterIndex,
        imageManager,
        chapterAnchorsByChapter
      ),
    };
  }, [chapters, currentChapterIndex, imageManager, chapterAnchorsByChapter]);

  // Pre-paginate every chapter into a nested index so page numbers accumulate across chapters
  useEffect(() => {
    if (loading || chapters.length === 0 || !imageManager) return;
    const root = readerRootRef.current;
    if (!root || pageBox.width <= 0 || pageBox.height <= 0) return;

    let cancelled = false;
    bookPageIndexRef.current = new Map();
    totalBookPagesRef.current = 0;
    setBookPageIndex(new Map());

    const scratch = document.createElement('div');
    scratch.className = 'chapter-content epub-paged';
    scratch.setAttribute('aria-hidden', 'true');
    Object.assign(scratch.style, {
      position: 'absolute',
      left: '-99999px',
      top: '0',
      visibility: 'hidden',
      pointerEvents: 'none',
      width: `${pageBox.width}px`,
      height: `${pageBox.height}px`,
      columnWidth: `${pageBox.width}px`,
      columnGap: `${PAGE_GAP}px`,
      columnFill: 'auto',
      fontSize: `${readerSettings.epubFontSize}px`,
      lineHeight: `${readerSettings.epubLineHeight}`,
    });
    scratch.style.setProperty('--epub-page-height', `${pageBox.height}px`);
    root.appendChild(scratch);

    const buildIndex = async () => {
      await waitForFontsReady();
      if (cancelled) return;

      const nextIndex: BookPageIndex = new Map();
      let startPage = 0;
      const stride = pageBox.width + PAGE_GAP;

      for (let chapterIdx = 0; chapterIdx < chapters.length; chapterIdx++) {
        if (cancelled) return;
        const chapter = chapters[chapterIdx];
        scratch.innerHTML = buildHydratedChapterContent(
          chapter,
          chapterIdx,
          imageManager,
          chapterAnchorsByChapter
        );
        await waitForImagesInElement(scratch);
        if (cancelled) return;

        const scrollWidth = Math.max(scratch.scrollWidth, pageBox.width);
        const pageCount = Math.max(1, Math.ceil((scrollWidth + PAGE_GAP) / stride));
        const anchorPages = new Map<string, number>();
        const anchors = chapterAnchorsByChapter.get(chapterIdx) ?? [];
        for (const anchor of anchors) {
          const target = findAnchorElement(scratch, anchor);
          if (!target) continue;
          const measureEl = target.closest('.epub-page-break') ?? target;
          anchorPages.set(
            anchor,
            getColumnIndexForElement(measureEl, scratch, pageBox.width, PAGE_GAP, pageCount)
          );
        }

        nextIndex.set(chapterIdx, { startPage, pageCount, anchorPages });
        startPage += pageCount;

        if (chapterIdx < chapters.length - 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }

      if (cancelled) return;
      scratch.innerHTML = '';
      bookPageIndexRef.current = nextIndex;
      totalBookPagesRef.current = startPage;
      setBookPageIndex(nextIndex);
    };

    void buildIndex();

    return () => {
      cancelled = true;
      scratch.remove();
    };
  }, [
    loading,
    chapters,
    imageManager,
    chapterAnchorsByChapter,
    pageBox.width,
    pageBox.height,
    readerSettings.epubFontSize,
    readerSettings.epubLineHeight,
    fontRevision,
  ]);

  const getAnchorPageIndex = useCallback(
    (anchor: string): number | null => {
      const mapped = bookPageIndexRef.current
        .get(currentChapterIndexRef.current)
        ?.anchorPages.get(anchor);
      if (mapped !== undefined) return mapped;

      const container = chapterContentRef.current;
      if (!container) return null;
      const target = findAnchorElement(container, anchor);
      if (!target) return null;
      const measureEl = target.closest('.epub-page-break') ?? target;
      return getColumnIndexForElement(
        measureEl,
        container,
        pageBox.width,
        PAGE_GAP,
        Math.max(1, pageCountRef.current)
      );
    },
    [pageBox.width]
  );

  const jumpToPage = useCallback(
    (pageIndex: number) => {
      const totalPages = Math.max(1, pageCountRef.current);
      const nextPage = Math.max(0, Math.min(totalPages - 1, Math.floor(pageIndex)));
      if (nextPage === currentPageRef.current) return;
      currentPageRef.current = nextPage;
      setCurrentPage(nextPage);
      const container = chapterContentRef.current;
      readingMarkerRef.current = container
        ? findPageStartMarker(container, nextPage, pageBox.width, PAGE_GAP)
        : null;
      if (!isRestoredRef.current) return;
      const snapshot = buildProgressSnapshot(
        currentChapterIndexRef.current,
        nextPage,
        totalPages
      );
      if (snapshot) persisterRef.current.schedule(snapshot);
    },
    [buildProgressSnapshot, pageBox.width]
  );

  // Measure column pagination and keep reading position across reflow / typography changes
  useLayoutEffect(() => {
    if (loading) return;
    const viewport = pageViewportRef.current;
    const contentEl = chapterContentRef.current;
    if (!viewport || !contentEl) return;

    const actualWidth = Math.floor(viewport.clientWidth);
    const actualHeight = Math.floor(viewport.clientHeight);
    if (actualWidth <= 0 || actualHeight <= 0) return;

    if (actualWidth !== pageBox.width || actualHeight !== pageBox.height) {
      setPageBox({ width: actualWidth, height: actualHeight });
      return;
    }

    const stride = pageBox.width + PAGE_GAP;
    const contentScrollWidth = Math.max(contentEl.scrollWidth, pageBox.width);
    const nextCount = Math.max(1, Math.ceil((contentScrollWidth + PAGE_GAP) / stride));
    const prevCount = pageCountRef.current;
    const prevPage = currentPageRef.current;
    const pending = pendingPageTargetRef.current;
    let targetPage = prevPage;

    if (pending) {
      pendingPageTargetRef.current = null;
      if (typeof pending.pageIndex === 'number') {
        targetPage = Math.max(0, Math.min(nextCount - 1, Math.floor(pending.pageIndex)));
      } else if (pending.anchor) {
        const anchorEl = findAnchorElement(contentEl, pending.anchor);
        if (anchorEl) {
          const measureEl = anchorEl.closest('.epub-page-break') ?? anchorEl;
          targetPage = getColumnIndexForElement(
            measureEl,
            contentEl,
            pageBox.width,
            PAGE_GAP,
            nextCount
          );
        } else {
          targetPage = 0;
        }
      } else if (typeof pending.pageRatio === 'number') {
        targetPage = nextCount > 1 ? Math.round(pending.pageRatio * (nextCount - 1)) : 0;
      } else {
        targetPage = 0;
      }
    } else if (readingMarkerRef.current) {
      const markerPage = getColumnIndexForMarker(
        readingMarkerRef.current,
        contentEl,
        pageBox.width,
        PAGE_GAP,
        nextCount
      );
      if (markerPage !== null) {
        targetPage = markerPage;
      } else if (nextCount !== prevCount) {
        const ratio = prevCount > 1 ? prevPage / (prevCount - 1) : 0;
        targetPage = nextCount > 1 ? Math.round(ratio * (nextCount - 1)) : 0;
      }
    } else if (nextCount !== prevCount) {
      const ratio = prevCount > 1 ? prevPage / (prevCount - 1) : 0;
      targetPage = nextCount > 1 ? Math.round(ratio * (nextCount - 1)) : 0;
    }

    targetPage = Math.max(0, Math.min(nextCount - 1, targetPage));

    const changed = nextCount !== prevCount || targetPage !== prevPage;
    pageCountRef.current = nextCount;
    currentPageRef.current = targetPage;
    readingMarkerRef.current = findPageStartMarker(
      contentEl,
      targetPage,
      pageBox.width,
      PAGE_GAP
    );
    if (changed) {
      setPageCount(nextCount);
      setCurrentPage(targetPage);
    }

    if (pending?.restore) {
      isRestoredRef.current = true;
    } else if ((pending || changed) && isRestoredRef.current) {
      const snapshot = buildProgressSnapshot(
        currentChapterIndexRef.current,
        targetPage,
        nextCount
      );
      if (snapshot) persisterRef.current.schedule(snapshot);
    }
  }, [
    loading,
    currentChapter,
    pageBox,
    layoutTick,
    readerSettings.epubFontSize,
    readerSettings.epubLineHeight,
    readerSettings.epubContentWidth,
    buildProgressSnapshot,
  ]);

  // Re-paginate when viewport dimensions change (window resize, content width setting, etc.)
  useEffect(() => {
    if (loading || !currentChapter) return;
    const viewport = pageViewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;

    let lastWidth = -1;
    let lastHeight = -1;

    const measure = () => {
      const el = pageViewportRef.current;
      if (!el) return;
      const nextWidth = Math.floor(el.clientWidth);
      const nextHeight = Math.floor(el.clientHeight);
      if (nextWidth <= 0 || nextHeight <= 0) return;
      if (nextWidth === lastWidth && nextHeight === lastHeight) return;
      lastWidth = nextWidth;
      lastHeight = nextHeight;
      setPageBox((prev) =>
        prev.width === nextWidth && prev.height === nextHeight
          ? prev
          : { width: nextWidth, height: nextHeight }
      );
      setLayoutTick((tick) => tick + 1);
    };

    const observer = new ResizeObserver(measure);
    observer.observe(viewport);

    return () => observer.disconnect();
  }, [loading, currentChapter]);

  // Re-paginate after images finish loading inside the chapter
  useEffect(() => {
    if (loading || !currentChapter) return;
    const container = chapterContentRef.current;
    if (!container) return;

    const triggerRelayout = () => {
      setLayoutTick((tick) => tick + 1);
    };

    const images = Array.from(container.querySelectorAll('img'));
    const cleanups: Array<() => void> = [];
    images.forEach((img) => {
      const htmlImg = img as HTMLImageElement;
      if (htmlImg.complete) return;
      const onDone = () => triggerRelayout();
      htmlImg.addEventListener('load', onDone);
      htmlImg.addEventListener('error', onDone);
      cleanups.push(() => {
        htmlImg.removeEventListener('load', onDone);
        htmlImg.removeEventListener('error', onDone);
      });
    });

    if (images.length > 0) triggerRelayout();

    return () => {
      cleanups.forEach((cleanup) => cleanup());
    };
  }, [loading, currentChapter]);

  // Re-paginate when web fonts finish loading and alter text metrics
  useEffect(() => {
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    if (!fonts?.addEventListener) return;
    const handleFontsDone = () => {
      setLayoutTick((tick) => tick + 1);
      setFontRevision((rev) => rev + 1);
    };
    fonts.addEventListener('loadingdone', handleFontsDone);
    return () => {
      fonts.removeEventListener('loadingdone', handleFontsDone);
    };
  }, []);

  const navigateToChapter = useCallback(
    (
      targetIndex: number,
      anchor?: string,
      options?: { edge?: 'last'; pageIndex?: number }
    ) => {
      if (targetIndex < 0 || targetIndex >= chapters.length) return;

      if (targetIndex === currentChapterIndexRef.current) {
        if (typeof options?.pageIndex === 'number') {
          jumpToPage(options.pageIndex);
        } else if (anchor) {
          jumpToPage(getAnchorPageIndex(anchor) ?? 0);
        } else if (options?.edge === 'last') {
          jumpToPage(Math.max(0, pageCountRef.current - 1));
        } else {
          jumpToPage(0);
        }
        return;
      }

      const targetInfo = bookPageIndexRef.current.get(targetIndex);
      const mappedAnchorPage =
        anchor && targetInfo ? targetInfo.anchorPages.get(anchor) : undefined;
      const pending: PendingPageTarget = {};
      if (typeof options?.pageIndex === 'number') {
        pending.pageIndex = options.pageIndex;
      } else if (anchor) {
        pending.anchor = anchor;
      } else if (options?.edge === 'last') {
        pending.pageRatio = 1;
      } else {
        pending.pageRatio = 0;
      }
      pendingPageTargetRef.current = pending;

      let initialPage = 0;
      if (typeof options?.pageIndex === 'number') {
        initialPage = options.pageIndex;
      } else if (mappedAnchorPage !== undefined) {
        initialPage = mappedAnchorPage;
      } else if (options?.edge === 'last') {
        initialPage = Math.max(0, (targetInfo?.pageCount ?? 1) - 1);
      }
      const initialCount = Math.max(1, targetInfo?.pageCount ?? 1);
      const clampedInitial = Math.max(0, Math.min(initialCount - 1, Math.floor(initialPage)));

      currentChapterIndexRef.current = targetIndex;
      pageCountRef.current = initialCount;
      currentPageRef.current = clampedInitial;
      setCurrentChapterIndex(targetIndex);
      setPageCount(initialCount);
      setCurrentPage(clampedInitial);
    },
    [chapters.length, getAnchorPageIndex, jumpToPage]
  );

  const jumpToGlobalPage = useCallback(
    (globalIndex: number) => {
      const index = bookPageIndexRef.current;
      const totalPages = totalBookPagesRef.current;
      if (index.size === 0 || totalPages <= 0) return;
      const clamped = Math.max(0, Math.min(totalPages - 1, Math.floor(globalIndex)));
      let targetChapter = 0;
      let targetInfo = index.get(0);
      for (const [chapterIdx, info] of index) {
        if (clamped >= info.startPage && clamped < info.startPage + info.pageCount) {
          targetChapter = chapterIdx;
          targetInfo = info;
          break;
        }
      }
      if (!targetInfo) return;
      const localPage = clamped - targetInfo.startPage;
      if (targetChapter === currentChapterIndexRef.current) {
        jumpToPage(localPage);
      } else {
        navigateToChapter(targetChapter, undefined, { pageIndex: localPage });
      }
    },
    [jumpToPage, navigateToChapter]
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

  const goToPreviousPage = useCallback(() => {
    if (currentPageRef.current > 0) {
      jumpToPage(currentPageRef.current - 1);
    } else if (currentChapterIndexRef.current > 0) {
      navigateToChapter(currentChapterIndexRef.current - 1, undefined, { edge: 'last' });
    }
  }, [jumpToPage, navigateToChapter]);

  const goToNextPage = useCallback(() => {
    if (currentPageRef.current < pageCountRef.current - 1) {
      jumpToPage(currentPageRef.current + 1);
    } else if (currentChapterIndexRef.current < chapters.length - 1) {
      navigateToChapter(currentChapterIndexRef.current + 1);
    }
  }, [chapters.length, jumpToPage, navigateToChapter]);

  // Keyboard shortcuts: Left/Right page nav, [ toggle TOC, Escape step down full panels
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
          goToPreviousPage();
        } else if (e.key === 'ArrowRight') {
          goToNextPage();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    goToPreviousPage,
    goToNextPage,
    readerSettings.tocWidget.mode,
    readerSettings.controlWidget.mode,
    setTocWidgetMode,
    setControlWidgetMode,
    imagePreview?.open,
  ]);

  // Mouse wheel / trackpad scroll turns pages when the pointer is over the reading area
  useEffect(() => {
    if (loading || !currentChapter) return;
    const viewport = pageViewportRef.current;
    if (!viewport) return;

    let accumulatedDelta = 0;
    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    let lastTurnAt = 0;

    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      const rawDelta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      if (rawDelta === 0) return;
      event.preventDefault();

      accumulatedDelta += rawDelta;
      if (resetTimer !== null) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        resetTimer = null;
        accumulatedDelta = 0;
      }, 180);

      const now = Date.now();
      if (now - lastTurnAt < 320) return;
      if (Math.abs(accumulatedDelta) < 40) return;
      if (accumulatedDelta > 0) {
        goToNextPage();
      } else {
        goToPreviousPage();
      }
      accumulatedDelta = 0;
      lastTurnAt = now;
    };

    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      viewport.removeEventListener('wheel', handleWheel);
      if (resetTimer !== null) clearTimeout(resetTimer);
    };
  }, [loading, currentChapter, goToNextPage, goToPreviousPage]);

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

  const totalBookPages = useMemo(
    () => getBookTotalPages(bookPageIndex, chapters.length),
    [bookPageIndex, chapters.length]
  );
  const currentChapterPageInfo = bookPageIndex.get(currentChapterIndex);
  const hasGlobalPagination =
    totalBookPages > 0 && currentChapterPageInfo !== undefined;
  const globalPageIndex = hasGlobalPagination
    ? currentChapterPageInfo.startPage + currentPage
    : 0;
  const isAtBookStart = hasGlobalPagination
    ? globalPageIndex <= 0
    : currentChapterIndex === 0 && currentPage === 0;
  const isAtBookEnd = hasGlobalPagination
    ? globalPageIndex >= totalBookPages - 1
    : currentChapterIndex === chapters.length - 1 && currentPage >= pageCount - 1;

  useEffect(() => {
    if (!isRestoredRef.current || bookPageIndex.size === 0) return;
    const snapshot = buildProgressSnapshot(
      currentChapterIndexRef.current,
      currentPageRef.current,
      pageCountRef.current
    );
    if (snapshot) persisterRef.current.schedule(snapshot);
  }, [bookPageIndex, buildProgressSnapshot]);

  const totalProgressPercent = useMemo(() => {
    if (chapters.length === 0) return 0;
    if (hasGlobalPagination && totalBookPages > 1) {
      return Math.round((globalPageIndex / (totalBookPages - 1)) * 100);
    }
    const ratio = pageCount > 1 ? currentPage / (pageCount - 1) : 0;
    return Math.round(
      calculateEpubTotalProgress(currentChapterIndex, chapters.length, ratio)
    );
  }, [
    chapters.length,
    currentChapterIndex,
    currentPage,
    pageCount,
    hasGlobalPagination,
    totalBookPages,
    globalPageIndex,
  ]);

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

  // SVG progress ring geometry for collapsed control orb
  const ringRadius = 18;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - totalProgressPercent / 100);

  return (
    <div
      ref={readerRootRef}
      className={activeSwatch.isDark ? 'reader-theme-dark' : undefined}
      style={{
        height: '100vh',
        width: '100vw',
        overflow: 'hidden',
        backgroundColor: token.colorBgLayout,
        color: token.colorText,
        position: 'relative',
        transition: 'background-color 0.25s ease, color 0.25s ease',
        ['--antd-font-size-lg' as string]: `${readerSettings.epubFontSize}px`,
        ['--antd-line-height-lg' as string]: `${readerSettings.epubLineHeight}`,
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

      {/* Full-Viewport Paginated Reading Canvas (ALWAYS 100vw x 100vh, floating widgets render above it) */}
      <main
        data-gesture-scrollable
        style={{
          height: '100%',
          width: '100%',
          overflow: 'hidden',
          padding: '48px 28px 88px',
          boxSizing: 'border-box',
          display: 'flex',
          justifyContent: 'center',
        }}
      >
        {loading ? (
          <div
            style={{
              width: '100%',
              maxWidth: readerSettings.epubContentWidth,
              paddingTop: 12,
            }}
          >
            <Skeleton active paragraph={{ rows: 12 }} />
          </div>
        ) : currentChapter ? (
          <article
            style={{
              width: '100%',
              maxWidth: readerSettings.epubContentWidth,
              height: '100%',
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div style={{ flexShrink: 0 }}>
              <Title
                level={2}
                ellipsis={{ tooltip: currentChapter.title }}
                style={{
                  textAlign: 'center',
                  fontSize: Math.round(readerSettings.epubFontSize * 1.6),
                  lineHeight: 1.35,
                  letterSpacing: '-0.015em',
                  margin: 0,
                  color: token.colorTextHeading,
                }}
              >
                {currentChapter.title}
              </Title>

              <Divider style={{ margin: `${token.marginXS}px 0 ${token.marginLG}px` }} />
            </div>

            <div
              ref={pageViewportRef}
              className="epub-page-viewport"
              style={{
                position: 'relative',
                flex: 1,
                minHeight: 0,
                overflow: 'hidden',
              }}
            >
              {/* Inherits all --antd-* CSS variables natively from nested ConfigProvider */}
              <div
                ref={chapterContentRef}
                className="chapter-content epub-paged"
                dangerouslySetInnerHTML={{ __html: currentChapter.content || '' }}
                onClick={handleContentClick}
                style={{
                  width: pageBox.width,
                  height: '100%',
                  columnWidth: pageBox.width,
                  columnGap: PAGE_GAP,
                  columnFill: 'auto',
                  transform: `translateX(-${currentPage * (pageBox.width + PAGE_GAP)}px)`,
                  fontSize: readerSettings.epubFontSize,
                  lineHeight: readerSettings.epubLineHeight,
                  color: token.colorText,
                  userSelect: 'text',
                  WebkitUserSelect: 'text',
                  MozUserSelect: 'text',
                  msUserSelect: 'text',
                  ['--epub-page-height' as string]: `${pageBox.height}px`,
                }}
              />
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

              <Tooltip title={`${t('reader.previousPage')} (←)`}>
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<LeftOutlined />}
                  onClick={goToPreviousPage}
                  disabled={isAtBookStart}
                  aria-label={t('reader.previousPage')}
                />
              </Tooltip>

              <Text
                strong
                className="tabular-nums"
                style={{ fontSize: 12, padding: '0 4px', whiteSpace: 'nowrap', cursor: 'pointer' }}
                onClick={() => setControlWidgetMode('full')}
              >
                {hasGlobalPagination ? `${globalPageIndex + 1}/${totalBookPages}` : '…'} ·{' '}
                {totalProgressPercent}%
              </Text>

              <Tooltip title={`${t('reader.nextPage')} (→)`}>
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<RightOutlined />}
                  onClick={goToNextPage}
                  disabled={isAtBookEnd}
                  aria-label={t('reader.nextPage')}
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
                {/* Chapter & Page Progress Scrubber */}
                <div>
                  <div className="floating-section-row">
                    <Text ellipsis style={{ fontSize: 12, maxWidth: 230, color: token.colorTextSecondary }}>
                      {currentChapter?.title || book.metadata.title}
                    </Text>
                    <Text strong className="tabular-nums" style={{ fontSize: 12 }}>
                      {currentChapterIndex + 1} / {chapters.length} ({totalProgressPercent}%)
                    </Text>
                  </div>
                  <div className="floating-section-row" style={{ marginTop: 6 }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {hasGlobalPagination
                        ? t('reader.pageProgress', {
                            current: globalPageIndex + 1,
                            total: totalBookPages,
                          })
                        : '…'}
                    </Text>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
                    <Button
                      size="small"
                      shape="circle"
                      icon={<LeftOutlined />}
                      onClick={goToPreviousPage}
                      disabled={isAtBookStart}
                      aria-label={t('reader.previousPage')}
                    />
                    <Slider
                      min={1}
                      max={Math.max(2, hasGlobalPagination ? totalBookPages : pageCount)}
                      value={
                        hasGlobalPagination ? globalPageIndex + 1 : Math.min(currentPage + 1, pageCount)
                      }
                      onChange={(val) => {
                        if (hasGlobalPagination) {
                          jumpToGlobalPage(val - 1);
                        } else {
                          jumpToPage(val - 1);
                        }
                      }}
                      disabled={hasGlobalPagination ? totalBookPages <= 1 : pageCount <= 1}
                      tooltip={{
                        formatter: (val) =>
                          `${val} / ${hasGlobalPagination ? totalBookPages : pageCount}`,
                      }}
                      style={{ flex: 1, margin: '4px 6px' }}
                    />
                    <Button
                      size="small"
                      shape="circle"
                      icon={<RightOutlined />}
                      onClick={goToNextPage}
                      disabled={isAtBookEnd}
                      aria-label={t('reader.nextPage')}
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
