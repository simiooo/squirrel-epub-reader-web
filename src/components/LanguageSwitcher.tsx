import React, { useMemo } from 'react';
import { Button, Dropdown, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { useTranslation } from 'react-i18next';
import { GlobalOutlined, CheckOutlined } from '@ant-design/icons';

const LANGUAGES = [
  { value: 'zh', label: '中文', short: '中' },
  { value: 'en', label: 'English', short: 'EN' },
  { value: 'ko', label: '한국어', short: 'KO' },
  { value: 'ja', label: '日本語', short: 'JA' },
  { value: 'es', label: 'Español', short: 'ES' },
  { value: 'fr', label: 'Français', short: 'FR' },
];

const getCurrentLang = (lang: string): string => {
  const langCode = lang.split('-')[0];
  return LANGUAGES.some((item) => item.value === langCode) ? langCode : 'zh';
};

export const LanguageSwitcher: React.FC = () => {
  const { i18n, t } = useTranslation();
  const currentLang = getCurrentLang(i18n.language);
  const currentInfo = LANGUAGES.find((item) => item.value === currentLang) ?? LANGUAGES[0];

  const menuItems: MenuProps['items'] = useMemo(
    () =>
      LANGUAGES.map((lang) => ({
        key: lang.value,
        label: (
          <span
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 16,
              minWidth: 96,
              fontWeight: lang.value === currentLang ? 600 : 400,
            }}
          >
            <span>{lang.label}</span>
            {lang.value === currentLang && <CheckOutlined style={{ fontSize: 12 }} />}
          </span>
        ),
      })),
    [currentLang]
  );

  return (
    <Dropdown
      menu={{
        items: menuItems,
        selectedKeys: [currentLang],
        onClick: ({ key }) => {
          void i18n.changeLanguage(key);
        },
      }}
      trigger={['click']}
      placement="bottomRight"
    >
      <Tooltip title={t('settings.language', { defaultValue: currentInfo.label })}>
        <Button type="text" icon={<GlobalOutlined />} aria-label="Language">
          {currentInfo.short}
        </Button>
      </Tooltip>
    </Dropdown>
  );
};

export default LanguageSwitcher;
