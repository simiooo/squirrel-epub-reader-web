import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export const EPUB_FONT_SIZE_MIN = 12;
export const EPUB_FONT_SIZE_MAX = 28;
export const EPUB_FONT_SIZE_STEP = 2;

export const EPUB_LINE_HEIGHT_MIN = 1.3;
export const EPUB_LINE_HEIGHT_MAX = 2.4;

export const EPUB_CONTENT_WIDTH_MIN = 600;
export const EPUB_CONTENT_WIDTH_MAX = 1200;

export const PDF_SCALE_MIN = 0.25;
export const PDF_SCALE_MAX = 4.0;
export const PDF_SCALE_STEP = 0.25;

export type EpubThemeId = 'paper' | 'light' | 'sage' | 'dark';
export type PdfColorMode = 'theme' | 'original';
export type PdfScanEnhanceMode = 'auto' | 'strong' | 'off';
export type FloatingWidgetMode = 'collapsed' | 'minimal' | 'full';

export interface FloatingWidgetLayout {
  mode: FloatingWidgetMode;
  /** Stored normalized viewport anchor (0..1) or null for default placement */
  xRatio: number | null;
  yRatio: number | null;
}

export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

export function clampEpubFontSize(value: unknown): number {
  return Math.round(clampNumber(value, EPUB_FONT_SIZE_MIN, EPUB_FONT_SIZE_MAX, 16));
}

export function clampEpubLineHeight(value: unknown): number {
  return Math.round(clampNumber(value, EPUB_LINE_HEIGHT_MIN, EPUB_LINE_HEIGHT_MAX, 1.7) * 10) / 10;
}

export function clampEpubContentWidth(value: unknown): number {
  return Math.round(clampNumber(value, EPUB_CONTENT_WIDTH_MIN, EPUB_CONTENT_WIDTH_MAX, 820));
}

export function clampPdfScale(value: unknown, fallback = 1.0): number {
  return Math.round(clampNumber(value, PDF_SCALE_MIN, PDF_SCALE_MAX, fallback) * 100) / 100;
}

function sanitizeEpubTheme(value: unknown): EpubThemeId {
  if (value === 'paper' || value === 'light' || value === 'sage' || value === 'dark') {
    return value;
  }
  return 'paper';
}

function sanitizePdfColorMode(value: unknown): PdfColorMode {
  if (value === 'theme' || value === 'original') {
    return value;
  }
  return 'theme';
}

function sanitizePdfScanEnhance(value: unknown): PdfScanEnhanceMode {
  if (value === 'auto' || value === 'strong' || value === 'off') {
    return value;
  }
  return 'auto';
}

function sanitizeWidgetMode(value: unknown, fallback: FloatingWidgetMode): FloatingWidgetMode {
  if (value === 'collapsed' || value === 'minimal' || value === 'full') {
    return value;
  }
  return fallback;
}

function sanitizeRatio(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
}

function sanitizeWidgetLayout(
  partial: Partial<FloatingWidgetLayout> | undefined,
  fallback: FloatingWidgetLayout
): FloatingWidgetLayout {
  return {
    mode: sanitizeWidgetMode(partial?.mode, fallback.mode),
    xRatio: partial && 'xRatio' in partial ? sanitizeRatio(partial.xRatio) : fallback.xRatio,
    yRatio: partial && 'yRatio' in partial ? sanitizeRatio(partial.yRatio) : fallback.yRatio,
  };
}

export interface ReaderSettings {
  tocVisible: boolean;
  tocPinned: boolean;
  epubTheme: EpubThemeId;
  epubFontSize: number;
  epubLineHeight: number;
  epubContentWidth: number;
  pdfDefaultScale: number;
  pdfColorMode: PdfColorMode;
  pdfScanEnhance: PdfScanEnhanceMode;
  tocWidget: FloatingWidgetLayout;
  controlWidget: FloatingWidgetLayout;
}

export const DEFAULT_TOC_WIDGET: FloatingWidgetLayout = {
  mode: 'collapsed',
  xRatio: null,
  yRatio: null,
};

export const DEFAULT_CONTROL_WIDGET: FloatingWidgetLayout = {
  mode: 'minimal',
  xRatio: null,
  yRatio: null,
};

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  tocVisible: false,
  tocPinned: false,
  epubTheme: 'paper',
  epubFontSize: 16,
  epubLineHeight: 1.7,
  epubContentWidth: 820,
  pdfDefaultScale: 1.0,
  pdfColorMode: 'theme',
  pdfScanEnhance: 'auto',
  tocWidget: DEFAULT_TOC_WIDGET,
  controlWidget: DEFAULT_CONTROL_WIDGET,
};

function sanitizeSettings(partial?: Partial<ReaderSettings>): ReaderSettings {
  return {
    tocVisible:
      typeof partial?.tocVisible === 'boolean'
        ? partial.tocVisible
        : DEFAULT_READER_SETTINGS.tocVisible,
    tocPinned:
      typeof partial?.tocPinned === 'boolean'
        ? partial.tocPinned
        : DEFAULT_READER_SETTINGS.tocPinned,
    epubTheme: sanitizeEpubTheme(partial?.epubTheme),
    epubFontSize: clampEpubFontSize(partial?.epubFontSize),
    epubLineHeight: clampEpubLineHeight(partial?.epubLineHeight),
    epubContentWidth: clampEpubContentWidth(partial?.epubContentWidth),
    pdfDefaultScale: clampPdfScale(partial?.pdfDefaultScale, DEFAULT_READER_SETTINGS.pdfDefaultScale),
    pdfColorMode: sanitizePdfColorMode(partial?.pdfColorMode),
    pdfScanEnhance: sanitizePdfScanEnhance(partial?.pdfScanEnhance),
    tocWidget: sanitizeWidgetLayout(partial?.tocWidget, DEFAULT_TOC_WIDGET),
    controlWidget: sanitizeWidgetLayout(partial?.controlWidget, DEFAULT_CONTROL_WIDGET),
  };
}

interface ReaderSettingsStore {
  settings: ReaderSettings;
  setTocVisible: (visible: boolean) => void;
  toggleTocVisible: () => void;
  setTocPinned: (pinned: boolean) => void;
  setEpubTheme: (theme: EpubThemeId) => void;
  setEpubFontSize: (fontSize: number) => void;
  increaseEpubFontSize: () => void;
  decreaseEpubFontSize: () => void;
  setEpubLineHeight: (lineHeight: number) => void;
  setEpubContentWidth: (width: number) => void;
  setPdfDefaultScale: (scale: number) => void;
  setPdfColorMode: (mode: PdfColorMode) => void;
  setPdfScanEnhance: (mode: PdfScanEnhanceMode) => void;
  setTocWidgetMode: (mode: FloatingWidgetMode) => void;
  setTocWidgetPosition: (xRatio: number, yRatio: number) => void;
  setControlWidgetMode: (mode: FloatingWidgetMode) => void;
  setControlWidgetPosition: (xRatio: number, yRatio: number) => void;
  resetFloatingPositions: () => void;
  resetSettings: () => void;
}

export const useReaderSettingsStore = create<ReaderSettingsStore>()(
  persist(
    (set) => ({
      settings: DEFAULT_READER_SETTINGS,
      setTocVisible: (visible) =>
        set((state) => ({
          settings: {
            ...state.settings,
            tocVisible: visible,
            tocWidget: {
              ...state.settings.tocWidget,
              mode: visible ? 'full' : 'collapsed',
            },
          },
        })),
      toggleTocVisible: () =>
        set((state) => {
          const nextMode: FloatingWidgetMode =
            state.settings.tocWidget.mode === 'full' ? 'collapsed' : 'full';
          return {
            settings: {
              ...state.settings,
              tocVisible: nextMode === 'full',
              tocWidget: { ...state.settings.tocWidget, mode: nextMode },
            },
          };
        }),
      setTocPinned: (pinned) =>
        set((state) => ({
          settings: { ...state.settings, tocPinned: pinned },
        })),
      setEpubTheme: (epubTheme) =>
        set((state) => ({
          settings: { ...state.settings, epubTheme: sanitizeEpubTheme(epubTheme) },
        })),
      setEpubFontSize: (fontSize) =>
        set((state) => ({
          settings: { ...state.settings, epubFontSize: clampEpubFontSize(fontSize) },
        })),
      increaseEpubFontSize: () =>
        set((state) => ({
          settings: {
            ...state.settings,
            epubFontSize: clampEpubFontSize(state.settings.epubFontSize + EPUB_FONT_SIZE_STEP),
          },
        })),
      decreaseEpubFontSize: () =>
        set((state) => ({
          settings: {
            ...state.settings,
            epubFontSize: clampEpubFontSize(state.settings.epubFontSize - EPUB_FONT_SIZE_STEP),
          },
        })),
      setEpubLineHeight: (lineHeight) =>
        set((state) => ({
          settings: { ...state.settings, epubLineHeight: clampEpubLineHeight(lineHeight) },
        })),
      setEpubContentWidth: (width) =>
        set((state) => ({
          settings: { ...state.settings, epubContentWidth: clampEpubContentWidth(width) },
        })),
      setPdfDefaultScale: (scale) =>
        set((state) => ({
          settings: { ...state.settings, pdfDefaultScale: clampPdfScale(scale) },
        })),
      setPdfColorMode: (mode) =>
        set((state) => ({
          settings: { ...state.settings, pdfColorMode: sanitizePdfColorMode(mode) },
        })),
      setPdfScanEnhance: (mode) =>
        set((state) => ({
          settings: { ...state.settings, pdfScanEnhance: sanitizePdfScanEnhance(mode) },
        })),
      setTocWidgetMode: (mode) =>
        set((state) => ({
          settings: {
            ...state.settings,
            tocVisible: mode === 'full',
            tocWidget: { ...state.settings.tocWidget, mode },
          },
        })),
      setTocWidgetPosition: (xRatio, yRatio) =>
        set((state) => ({
          settings: {
            ...state.settings,
            tocWidget: {
              ...state.settings.tocWidget,
              xRatio: sanitizeRatio(xRatio),
              yRatio: sanitizeRatio(yRatio),
            },
          },
        })),
      setControlWidgetMode: (mode) =>
        set((state) => ({
          settings: {
            ...state.settings,
            controlWidget: { ...state.settings.controlWidget, mode },
          },
        })),
      setControlWidgetPosition: (xRatio, yRatio) =>
        set((state) => ({
          settings: {
            ...state.settings,
            controlWidget: {
              ...state.settings.controlWidget,
              xRatio: sanitizeRatio(xRatio),
              yRatio: sanitizeRatio(yRatio),
            },
          },
        })),
      resetFloatingPositions: () =>
        set((state) => ({
          settings: {
            ...state.settings,
            tocWidget: { ...state.settings.tocWidget, xRatio: null, yRatio: null },
            controlWidget: { ...state.settings.controlWidget, xRatio: null, yRatio: null },
          },
        })),
      resetSettings: () => set({ settings: DEFAULT_READER_SETTINGS }),
    }),
    {
      name: 'squirrel-reader-settings',
      version: 3,
      partialize: (state) => ({ settings: state.settings }),
      migrate: (persistedState: unknown, version: number) => {
        const state = persistedState as { settings?: Partial<ReaderSettings> } | undefined;
        if (version < 3) {
          return {
            settings: sanitizeSettings({
              ...state?.settings,
              tocWidget: DEFAULT_TOC_WIDGET,
              controlWidget: DEFAULT_CONTROL_WIDGET,
            }),
          };
        }
        return {
          settings: sanitizeSettings(state?.settings),
        };
      },
      merge: (persistedState, currentState) => {
        const persisted = persistedState as { settings?: Partial<ReaderSettings> } | undefined;
        return {
          ...currentState,
          settings: sanitizeSettings(persisted?.settings),
        };
      },
    }
  )
);
