import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Tooltip,
  Drawer,
  Segmented,
  Space,
  Typography,
  Slider,
  Card,
  theme,
} from 'antd';
import {
  SettingOutlined,
  CloudSyncOutlined,
  MobileOutlined,
  ReadOutlined,
  CheckOutlined,
  UndoOutlined,
} from '@ant-design/icons';
import { GestureSettingsTab } from './gesture/GestureSettingsTab';
import { CloudStorageTab } from './cloud/CloudStorageTab';
import {
  useReaderSettingsStore,
  EPUB_FONT_SIZE_MIN,
  EPUB_FONT_SIZE_MAX,
  EPUB_FONT_SIZE_STEP,
  PDF_SCALE_MIN,
  PDF_SCALE_MAX,
  PDF_SCALE_STEP,
  type EpubThemeId,
  type PdfColorMode,
  type PdfScanEnhanceMode,
} from '../stores/readerSettingsStore';
import { READER_THEME_SWATCHES } from '../theme/appTheme';

const { Text } = Typography;

interface SettingsButtonProps {
  onCloudSyncComplete?: () => void;
}

type SettingsSection = 'reader' | 'gesture' | 'cloud';

const THEME_LIST: EpubThemeId[] = ['paper', 'light', 'sage', 'dark'];

export const SettingsButton: React.FC<SettingsButtonProps> = ({ onCloudSyncComplete }) => {
  const { t } = useTranslation();
  const { token } = theme.useToken();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeSection, setActiveSection] = useState<SettingsSection>('reader');

  const readerSettings = useReaderSettingsStore((state) => state.settings);
  const setEpubTheme = useReaderSettingsStore((state) => state.setEpubTheme);
  const setEpubFontSize = useReaderSettingsStore((state) => state.setEpubFontSize);
  const setEpubLineHeight = useReaderSettingsStore((state) => state.setEpubLineHeight);
  const setEpubContentWidth = useReaderSettingsStore((state) => state.setEpubContentWidth);
  const setPdfDefaultScale = useReaderSettingsStore((state) => state.setPdfDefaultScale);
  const setPdfColorMode = useReaderSettingsStore((state) => state.setPdfColorMode);
  const setPdfScanEnhance = useReaderSettingsStore((state) => state.setPdfScanEnhance);
  const resetReaderSettings = useReaderSettingsStore((state) => state.resetSettings);

  const handleCloudSyncComplete = () => {
    onCloudSyncComplete?.();
  };

  return (
    <>
      <Tooltip title={t('settings.title')}>
        <Button
          type="text"
          icon={<SettingOutlined />}
          onClick={() => setSettingsOpen(true)}
          aria-label={t('settings.title')}
        />
      </Tooltip>

      <Drawer
        title={t('settings.title')}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        size={500}
        styles={{
          body: { padding: '16px 20px' },
        }}
      >
        <Segmented
          block
          value={activeSection}
          onChange={(val) => setActiveSection(val as SettingsSection)}
          style={{ marginBottom: 20 }}
          options={[
            {
              value: 'reader',
              label: (
                <Space size={6}>
                  <ReadOutlined />
                  <span>{t('settings.readerDefaults')}</span>
                </Space>
              ),
            },
            {
              value: 'gesture',
              label: (
                <Space size={6}>
                  <MobileOutlined />
                  <span>{t('gesture.title')}</span>
                </Space>
              ),
            },
            {
              value: 'cloud',
              label: (
                <Space size={6}>
                  <CloudSyncOutlined />
                  <span>{t('cloudStorage.title')}</span>
                </Space>
              ),
            },
          ]}
        />

        {activeSection === 'reader' && (
          <Card size="small" style={{ borderRadius: token.borderRadiusLG }}>
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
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

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>{t('reader.fontSize')}</Text>
                  <Text strong className="tabular-nums" style={{ fontSize: 13 }}>{readerSettings.epubFontSize}px</Text>
                </div>
                <Slider
                  min={EPUB_FONT_SIZE_MIN}
                  max={EPUB_FONT_SIZE_MAX}
                  step={EPUB_FONT_SIZE_STEP}
                  value={readerSettings.epubFontSize}
                  onChange={setEpubFontSize}
                />
              </div>

              <div>
                <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 6 }}>
                  {t('reader.lineHeight')}
                </Text>
                <Segmented
                  block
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

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>{t('settings.pdfDefaultScale')}</Text>
                  <Text strong className="tabular-nums" style={{ fontSize: 13 }}>
                    {Math.round(readerSettings.pdfDefaultScale * 100)}%
                  </Text>
                </div>
                <Slider
                  min={PDF_SCALE_MIN}
                  max={PDF_SCALE_MAX}
                  step={PDF_SCALE_STEP}
                  value={readerSettings.pdfDefaultScale}
                  onChange={setPdfDefaultScale}
                />
              </div>

              <div>
                <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 6 }}>
                  {t('reader.pdfEyeCare')}
                </Text>
                <Segmented
                  block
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

              <Button icon={<UndoOutlined />} onClick={resetReaderSettings} block>
                {t('reader.resetSettings')}
              </Button>
            </Space>
          </Card>
        )}

        {activeSection === 'gesture' && <GestureSettingsTab />}

        {activeSection === 'cloud' && (
          <CloudStorageTab onSyncComplete={handleCloudSyncComplete} />
        )}
      </Drawer>
    </>
  );
};

export default SettingsButton;
