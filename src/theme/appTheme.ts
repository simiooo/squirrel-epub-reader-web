import { theme } from 'antd';
import type { ThemeConfig } from 'antd';
import type { EpubThemeId } from '../stores/readerSettingsStore';

/**
 * Root application Ant Design theme configuration.
 * Enables `cssVar: { prefix: 'antd' }` so every `--antd-*` CSS variable used
 * across EPUB content styles and floating surfaces stays 100% synced with Ant Design tokens.
 */
export const squirrelTheme: ThemeConfig = {
  cssVar: { prefix: 'antd' },
  token: {
    colorPrimary: '#D4884A',
    colorSuccess: '#6B8E6B',
    colorWarning: '#C9A96E',
    colorError: '#C25D5D',
    colorInfo: '#8B9A8B',
    colorBgBase: '#FAF7F2',
    colorTextBase: '#3E2723',
    colorBorder: '#E0D6C8',
    colorBorderSecondary: '#EDE7DD',
    colorBgContainer: '#FFFFFF',
    colorBgElevated: '#FFFFFF',
    colorBgLayout: '#FAF7F2',
    colorBgSpotlight: '#F5EFE6',
    colorText: '#3E2723',
    colorTextSecondary: '#6D5D4D',
    colorTextTertiary: '#8D7D6D',
    colorTextQuaternary: '#AD9D8D',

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

    borderRadiusXS: 4,
    borderRadiusSM: 6,
    borderRadius: 10,
    borderRadiusLG: 14,
    borderRadiusOuter: 16,

    controlHeightSM: 28,
    controlHeight: 36,
    controlHeightLG: 42,

    boxShadow: '0 2px 10px rgba(62, 39, 35, 0.08)',
    boxShadowSecondary: '0 8px 24px rgba(62, 39, 35, 0.12)',
  },
  components: {
    Button: {
      colorPrimary: '#D4884A',
      colorPrimaryHover: '#C07A3E',
      colorPrimaryActive: '#A86830',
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
      colorBgContainer: 'transparent',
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
  glassBg: string;
  isDark: boolean;
}

export const READER_THEME_SWATCHES: Record<EpubThemeId, ReaderThemeSwatch> = {
  paper: {
    id: 'paper',
    bg: '#FAF7F2',
    text: '#3E2723',
    border: '#E0D6C8',
    glassBg: 'rgba(255, 252, 247, 0.88)',
    isDark: false,
  },
  light: {
    id: 'light',
    bg: '#FFFFFF',
    text: '#1F2328',
    border: '#D8DEE4',
    glassBg: 'rgba(255, 255, 255, 0.9)',
    isDark: false,
  },
  sage: {
    id: 'sage',
    bg: '#EDF4EA',
    text: '#243424',
    border: '#CFE0CB',
    glassBg: 'rgba(244, 249, 242, 0.9)',
    isDark: false,
  },
  dark: {
    id: 'dark',
    bg: '#1B1917',
    text: '#E6DFD5',
    border: '#3C3631',
    glassBg: 'rgba(34, 31, 28, 0.9)',
    isDark: true,
  },
};

/**
 * Generates a nested Ant Design `ThemeConfig` for the EPUB reader.
 * Uses `theme.darkAlgorithm` / `theme.defaultAlgorithm` + semantic tokens so
 * all Ant Design controls (Tree, Input, Button, Segmented, Slider, Divider, Tooltip)
 * and `--antd-*` CSS variables adapt natively with zero manual dark-mode overrides.
 */
export function getReaderThemeConfig(
  themeId: EpubThemeId,
  options?: { epubFontSize?: number; epubLineHeight?: number }
): ThemeConfig {
  const baseTokens: Partial<NonNullable<ThemeConfig['token']>> = {};
  if (options?.epubFontSize) {
    baseTokens.fontSizeLG = options.epubFontSize;
  }
  if (options?.epubLineHeight) {
    baseTokens.lineHeightLG = options.epubLineHeight;
  }

  switch (themeId) {
    case 'dark':
      return {
        cssVar: { prefix: 'antd' },
        algorithm: theme.darkAlgorithm,
        token: {
          ...baseTokens,
          colorPrimary: '#E0975A',
          colorBgBase: '#1B1917',
          colorBgLayout: '#1B1917',
          colorBgContainer: '#24211E',
          colorBgElevated: '#2A2622',
          colorTextBase: '#E6DFD5',
          colorText: '#E6DFD5',
          colorTextHeading: '#F5EFE6',
          colorTextSecondary: '#A89F94',
          colorBorder: '#3E3832',
          colorBorderSecondary: '#2F2A26',
          boxShadow: '0 6px 20px rgba(0, 0, 0, 0.4)',
          boxShadowSecondary: '0 12px 32px rgba(0, 0, 0, 0.5)',
        },
        components: {
          Segmented: {
            trackBg: '#2F2A26',
            itemSelectedBg: '#3E3832',
            itemSelectedColor: '#F5EFE6',
          },
          Tree: {
            colorBgContainer: 'transparent',
            nodeSelectedBg: 'rgba(224, 151, 90, 0.22)',
            nodeHoverBg: 'rgba(255, 248, 240, 0.08)',
          },
        },
      };

    case 'sage':
      return {
        cssVar: { prefix: 'antd' },
        algorithm: theme.defaultAlgorithm,
        token: {
          ...baseTokens,
          colorPrimary: '#5B8A5B',
          colorBgBase: '#EDF4EA',
          colorBgLayout: '#EDF4EA',
          colorBgContainer: '#F5FAF3',
          colorBgElevated: '#F7FBF5',
          colorTextBase: '#243424',
          colorText: '#243424',
          colorTextHeading: '#182718',
          colorTextSecondary: '#4E634E',
          colorBorder: '#CFE0CB',
          colorBorderSecondary: '#DCEAD8',
        },
        components: {
          Segmented: {
            trackBg: '#DFECDA',
            itemSelectedBg: '#FFFFFF',
          },
          Tree: {
            colorBgContainer: 'transparent',
            nodeSelectedBg: 'rgba(91, 138, 91, 0.14)',
            nodeHoverBg: 'rgba(91, 138, 91, 0.08)',
          },
        },
      };

    case 'light':
      return {
        cssVar: { prefix: 'antd' },
        algorithm: theme.defaultAlgorithm,
        token: {
          ...baseTokens,
          colorPrimary: '#D4884A',
          colorBgBase: '#FFFFFF',
          colorBgLayout: '#FFFFFF',
          colorBgContainer: '#FFFFFF',
          colorBgElevated: '#FFFFFF',
          colorTextBase: '#1F2328',
          colorText: '#1F2328',
          colorTextHeading: '#111827',
          colorTextSecondary: '#59636E',
          colorBorder: '#D8DEE4',
          colorBorderSecondary: '#EAEEF2',
        },
        components: {
          Segmented: {
            trackBg: '#F3F5F7',
            itemSelectedBg: '#FFFFFF',
          },
          Tree: {
            colorBgContainer: 'transparent',
          },
        },
      };

    case 'paper':
    default:
      return {
        cssVar: { prefix: 'antd' },
        algorithm: theme.defaultAlgorithm,
        token: {
          ...baseTokens,
          colorPrimary: '#D4884A',
          colorBgBase: '#FAF7F2',
          colorBgLayout: '#FAF7F2',
          colorBgContainer: '#FFFFFF',
          colorBgElevated: '#FFFCF7',
          colorTextBase: '#3E2723',
          colorText: '#3E2723',
          colorTextHeading: '#2C1B17',
          colorTextSecondary: '#6D5D4D',
          colorBorder: '#E0D6C8',
          colorBorderSecondary: '#EDE7DD',
        },
        components: {
          Segmented: {
            trackBg: '#F2ECE2',
            itemSelectedBg: '#FFFFFF',
          },
          Tree: {
            colorBgContainer: 'transparent',
            nodeSelectedBg: '#F5EFE6',
            nodeHoverBg: '#F0EAE0',
          },
        },
      };
  }
}
