import { theme } from 'antd';
import type { ThemeConfig } from 'antd';
import type { EpubThemeId } from '../stores/readerSettingsStore';

/**
 * Root application Ant Design theme configuration.
 *
 * Uses ONLY Ant Design Seed Tokens + layout/sizing tokens so Ant Design's
 * built-in algorithm automatically computes all derived foreground/background
 * pairs (colorText*, colorBgContainer, colorBgElevated, colorBgSpotlight,
 * colorBorder*, colorFill*, hover/active shades) with guaranteed contrast.
 */
export const squirrelTheme: ThemeConfig = {
  cssVar: { prefix: 'antd' },
  algorithm: theme.defaultAlgorithm,
  token: {
    // Seed colors (let Ant Design derive all Map/Alias tokens including colorBgSpotlight!)
    colorPrimary: '#D4884A',
    colorSuccess: '#6B8E6B',
    colorWarning: '#C9A96E',
    colorError: '#C25D5D',
    colorInfo: '#8B9A8B',
    colorBgBase: '#FFFFFF',
    colorTextBase: '#3E2723',
    colorBgLayout: '#FAF7F2',

    // Unified Typography Scale
    fontFamily: '"MiSans", "Nunito", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    fontSize: 14,
    fontSizeSM: 12,
    fontSizeLG: 16,
    fontSizeXL: 20,
    fontSizeHeading1: 28,
    fontSizeHeading2: 22,
    fontSizeHeading3: 18,
    fontSizeHeading4: 16,
    fontSizeHeading5: 14,
    lineHeight: 1.5714,
    lineHeightLG: 1.5,
    lineHeightSM: 1.6667,

    // Unified Radius Scale
    borderRadiusXS: 4,
    borderRadiusSM: 6,
    borderRadius: 10,
    borderRadiusLG: 14,
    borderRadiusOuter: 16,

    // Unified Control Heights
    controlHeightSM: 28,
    controlHeight: 36,
    controlHeightLG: 42,
  },
  components: {
    Button: {
      borderRadius: 10,
      borderRadiusSM: 8,
      borderRadiusLG: 12,
      controlHeight: 36,
      controlHeightSM: 28,
      controlHeightLG: 42,
      paddingInline: 14,
      paddingInlineSM: 10,
      paddingInlineLG: 18,
      fontWeight: 500,
    },
    Input: {
      borderRadius: 10,
      borderRadiusSM: 8,
      borderRadiusLG: 12,
      controlHeight: 36,
      controlHeightSM: 28,
      controlHeightLG: 42,
      paddingInline: 12,
      paddingInlineSM: 10,
    },
    InputNumber: {
      borderRadius: 10,
      borderRadiusSM: 8,
      borderRadiusLG: 12,
      controlHeight: 36,
      controlHeightSM: 28,
      controlHeightLG: 42,
    },
    Select: {
      borderRadius: 10,
      borderRadiusSM: 8,
      borderRadiusLG: 12,
      controlHeight: 36,
      controlHeightSM: 28,
      controlHeightLG: 42,
    },
    Segmented: {
      borderRadius: 10,
      borderRadiusSM: 8,
      borderRadiusLG: 12,
      controlHeight: 36,
      controlHeightSM: 28,
      controlHeightLG: 42,
    },
    Card: {
      borderRadiusLG: 14,
      paddingLG: 20,
    },
    Modal: {
      borderRadiusLG: 16,
      paddingLG: 24,
      titleFontSize: 16,
    },
    Drawer: {
      borderRadiusLG: 16,
    },
    Popover: {
      borderRadiusLG: 14,
    },
    Dropdown: {
      borderRadiusLG: 12,
      borderRadiusSM: 8,
      paddingBlock: 6,
    },
    Tooltip: {
      borderRadius: 8,
      fontSize: 12,
    },
    Message: {
      borderRadiusLG: 12,
    },
    Notification: {
      borderRadiusLG: 14,
      paddingLG: 18,
    },
    Collapse: {
      borderRadiusLG: 14,
    },
    Alert: {
      borderRadiusLG: 10,
    },
    Form: {
      labelFontSize: 13,
      itemMarginBottom: 16,
      verticalLabelPadding: '0 0 6px',
    },
    Tag: {
      borderRadiusSM: 6,
    },
    Tree: {
      borderRadius: 8,
      titleHeight: 30,
    },
  },
};

export interface ReaderThemeSwatch {
  id: EpubThemeId;
  bg: string;
  text: string;
  border: string;
  isDark: boolean;
}

export const READER_THEME_SWATCHES: Record<EpubThemeId, ReaderThemeSwatch> = {
  paper: {
    id: 'paper',
    bg: '#FAF7F2',
    text: '#3E2723',
    border: '#DFD4C5',
    isDark: false,
  },
  light: {
    id: 'light',
    bg: '#FFFFFF',
    text: '#1F2328',
    border: '#D8DEE4',
    isDark: false,
  },
  sage: {
    id: 'sage',
    bg: '#EDF4EA',
    text: '#243424',
    border: '#C8DBC4',
    isDark: false,
  },
  dark: {
    id: 'dark',
    bg: '#1B1917',
    text: '#E6DFD5',
    border: '#3C3631',
    isDark: true,
  },
};

/**
 * Generates a nested Ant Design `ThemeConfig` for the EPUB reader using ONLY
 * Ant Design's algorithm (`defaultAlgorithm` / `darkAlgorithm`) and Seed Tokens.
 * Every foreground/background contrast pair (Tooltip, Slider, Tree, Input,
 * Segmented, Button, Divider, Alert, Empty) is derived automatically by Ant Design.
 */
export function getReaderThemeConfig(
  themeId: EpubThemeId,
  options?: { epubFontSize?: number; epubLineHeight?: number }
): ThemeConfig {
  const typographyTokens: Partial<NonNullable<ThemeConfig['token']>> = {};
  if (options?.epubFontSize) {
    typographyTokens.fontSizeLG = options.epubFontSize;
  }
  if (options?.epubLineHeight) {
    typographyTokens.lineHeightLG = options.epubLineHeight;
  }

  switch (themeId) {
    case 'dark':
      return {
        cssVar: { prefix: 'antd' },
        algorithm: theme.darkAlgorithm,
        token: {
          ...typographyTokens,
          colorPrimary: '#E0975A',
          colorBgBase: '#1B1917',
          colorTextBase: '#E6DFD5',
          colorBgLayout: '#1B1917',
        },
      };

    case 'sage':
      return {
        cssVar: { prefix: 'antd' },
        algorithm: theme.defaultAlgorithm,
        token: {
          ...typographyTokens,
          colorPrimary: '#5B8A5B',
          colorBgBase: '#F6FBF4',
          colorTextBase: '#243424',
          colorBgLayout: '#EDF4EA',
        },
      };

    case 'light':
      return {
        cssVar: { prefix: 'antd' },
        algorithm: theme.defaultAlgorithm,
        token: {
          ...typographyTokens,
          colorPrimary: '#D4884A',
          colorBgBase: '#FFFFFF',
          colorTextBase: '#1F2328',
          colorBgLayout: '#FFFFFF',
        },
      };

    case 'paper':
    default:
      return {
        cssVar: { prefix: 'antd' },
        algorithm: theme.defaultAlgorithm,
        token: {
          ...typographyTokens,
          colorPrimary: '#D4884A',
          colorBgBase: '#FFFFFF',
          colorTextBase: '#3E2723',
          colorBgLayout: '#FAF7F2',
        },
      };
  }
}
