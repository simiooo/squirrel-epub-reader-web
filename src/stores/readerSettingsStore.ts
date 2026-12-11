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

export interface EpubThemePalette {
  id: EpubThemeId;
  bg: string;
  surface: string;
  text: string;
  textSecondary: string;
  heading: string;
  border: string;
  borderSecondary: string;
  fill: string;
  fillSecondary: string;
  fillAlter: string;
  glassBg: string;
  glassBorder: string;
  swatch: string;
  isDark: boolean;
}

export const EPUB_THEMES: Record<EpubThemeId, EpubThemePalette> = {
  paper: {
    id: 'paper',
    bg: '#FAF7F2',
    surface: '#FFFFFF',
    text: '#3E2723',
    textSecondary: '#6D5D4D',
    heading: '#2C1B17',
    border: '#E0D6C8',
    borderSecondary: '#EDE7DD',
    fill: 'rgba(62, 39, 35, 0.06)',
    fillSecondary: 'rgba(62, 39, 35, 0.04)',
    fillAlter: 'rgba(62, 39, 35, 0.02)',
    glassBg: 'rgba(255, 252, 247, 0.84)',
    glassBorder: 'rgba(224, 214, 200, 0.78)',
    swatch: '#F6EFE2',
    isDark: false,
  },
  light: {
    id: 'light',
    bg: '#FFFFFF',
    surface: '#FFFFFF',
    text: '#1F2328',
    textSecondary: '#59636E',
    heading: '#111827',
    border: '#D8DEE4',
    borderSecondary: '#EAEEF2',
    fill: 'rgba(31, 35, 40, 0.06)',
    fillSecondary: 'rgba(31, 35, 40, 0.04)',
    fillAlter: 'rgba(31, 35, 40, 0.02)',
    glassBg: 'rgba(255, 255, 255, 0.86)',
    glassBorder: 'rgba(216, 222, 228, 0.82)',
    swatch: '#FFFFFF',
    isDark: false,
  },
  sage: {
    id: 'sage',
    bg: '#EDF4EA',
    surface: '#F4F9F2',
    text: '#243424',
    textSecondary: '#4E634E',
    heading: '#182718',
    border: '#CFE0CB',
    borderSecondary: '#DCEAD8',
    fill: 'rgba(36, 52, 36, 0.06)',
    fillSecondary: 'rgba(36, 52, 36, 0.04)',
    fillAlter: 'rgba(36, 52, 36, 0.02)',
    glassBg: 'rgba(244, 249, 242, 0.86)',
    glassBorder: 'rgba(207, 224, 203, 0.82)',
    swatch: '#DFECDA',
    isDark: false,
  },
  dark: {
    id: 'dark',
    bg: '#1B1917',
    surface: '#24211E',
    text: '#E6DFD5',
    textSecondary: '#A89F94',
    heading: '#F5EFE6',
    border: '#3C3631',
    borderSecondary: '#2E2925',
    fill: 'rgba(255, 248, 240, 0.08)',
    fillSecondary: 'rgba(255, 248, 240, 0.05)',
    fillAlter: 'rgba(255, 248, 240, 0.03)',
    glassBg: 'rgba(34, 31, 28, 0.86)',
    glassBorder: 'rgba(80, 72, 65, 0.72)',
    swatch: '#26221F',
    isDark: true,
  },
};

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
  return Math.round(clampNumber(value, EPUB_CONTENT_WIDTH_MIN, EPUB_CONTENT_WIDTH_MAX, 800));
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

export interface ReaderSettings {
  tocVisible: boolean;
  tocPinned: boolean;
  epubTheme: EpubThemeId;
  epubFontSize: number;
  epubLineHeight: number;
  epubContentWidth: number;
  pdfDefaultScale: number;
}

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  tocVisible: false,
  tocPinned: false,
  epubTheme: 'paper',
  epubFontSize: 16,
  epubLineHeight: 1.7,
  epubContentWidth: 800,
  pdfDefaultScale: 1.0,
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
  resetSettings: () => void;
}

export const useReaderSettingsStore = create<ReaderSettingsStore>()(
  persist(
    (set) => ({
      settings: DEFAULT_READER_SETTINGS,
      setTocVisible: (visible) =>
        set((state) => ({
          settings: { ...state.settings, tocVisible: visible },
        })),
      toggleTocVisible: () =>
        set((state) => ({
          settings: { ...state.settings, tocVisible: !state.settings.tocVisible },
        })),
      setTocPinned: (pinned) =>
        set((state) => ({
          settings: {
            ...state.settings,
            tocPinned: pinned,
            tocVisible: pinned ? true : state.settings.tocVisible,
          },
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
      resetSettings: () => set({ settings: DEFAULT_READER_SETTINGS }),
    }),
    {
      name: 'squirrel-reader-settings',
      version: 2,
      partialize: (state) => ({ settings: state.settings }),
      migrate: (persistedState: unknown, version: number) => {
        const state = persistedState as { settings?: Partial<ReaderSettings> } | undefined;
        if (version < 2) {
          // Default to floating TOC on upgrade to v2 for a more spacious canvas
          return {
            settings: sanitizeSettings({
              ...state?.settings,
              tocVisible: false,
              tocPinned: false,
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
