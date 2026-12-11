import React, { useMemo } from 'react';
import { Button, Dropdown, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { useTranslation } from 'react-i18next';
import { CheckOutlined, SunOutlined, MoonOutlined } from '@ant-design/icons';
import {
  useReaderSettingsStore,
  type EpubThemeId,
} from '../stores/readerSettingsStore';
import { READER_THEME_SWATCHES } from '../theme/appTheme';

const THEME_LIST: EpubThemeId[] = ['paper', 'light', 'sage', 'dark'];

export const ThemeSwitcher: React.FC = () => {
  const { t } = useTranslation();
  const currentTheme = useReaderSettingsStore((state) => state.settings.epubTheme);
  const setEpubTheme = useReaderSettingsStore((state) => state.setEpubTheme);

  const currentSwatch = READER_THEME_SWATCHES[currentTheme] ?? READER_THEME_SWATCHES.paper;

  const menuItems: MenuProps['items'] = useMemo(
    () =>
      THEME_LIST.map((themeId) => {
        const sw = READER_THEME_SWATCHES[themeId];
        const isActive = themeId === currentTheme;
        return {
          key: themeId,
          label: (
            <span
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 14,
                minWidth: 112,
                fontWeight: isActive ? 600 : 400,
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <span
                  aria-hidden="true"
                  style={{
                    width: 14,
                    height: 14,
                    borderRadius: 999,
                    backgroundColor: sw.bg,
                    border: `1.5px solid ${sw.border}`,
                    display: 'inline-block',
                    flexShrink: 0,
                  }}
                />
                <span>{t(`reader.themes.${themeId}`)}</span>
              </span>
              {isActive && <CheckOutlined style={{ fontSize: 12 }} />}
            </span>
          ),
        };
      }),
    [currentTheme, t]
  );

  return (
    <Dropdown
      menu={{
        items: menuItems,
        selectedKeys: [currentTheme],
        onClick: ({ key }) => {
          setEpubTheme(key as EpubThemeId);
        },
      }}
      trigger={['click']}
      placement="bottomRight"
    >
      <Tooltip title={t('reader.theme')}>
        <Button
          type="text"
          icon={currentSwatch.isDark ? <MoonOutlined /> : <SunOutlined />}
          aria-label={t('reader.theme')}
        />
      </Tooltip>
    </Dropdown>
  );
};

export default ThemeSwitcher;
