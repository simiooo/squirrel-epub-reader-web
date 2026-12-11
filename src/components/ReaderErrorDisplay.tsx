import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Result, Button, Collapse, Typography, Space, Tag, message, theme } from 'antd';
import {
  HomeOutlined,
  ReloadOutlined,
  CopyOutlined,
  BugOutlined,
  CheckOutlined,
} from '@ant-design/icons';
import { BookLoadError, getLocalizedBookError } from '../utils/bookErrors';

const { Text, Paragraph } = Typography;
const { useToken } = theme;

interface ReaderErrorDisplayProps {
  error: BookLoadError;
  onRetry?: () => void;
  onBack: () => void;
}

export const ReaderErrorDisplay: React.FC<ReaderErrorDisplayProps> = ({
  error,
  onRetry,
  onBack,
}) => {
  const { t } = useTranslation();
  const { token } = useToken();
  const [copied, setCopied] = useState(false);

  const localized = useMemo(() => getLocalizedBookError(error, t), [error, t]);
  const diagnosticReport = useMemo(() => error.toDiagnosticReport(), [error]);

  const handleCopyDiagnostics = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(diagnosticReport);
      setCopied(true);
      message.success(t('errors.diagnosticsCopied'));
      setTimeout(() => setCopied(false), 2000);
    } catch {
      message.error(t('errors.diagnosticsCopyFailed'));
    }
  }, [diagnosticReport, t]);

  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        minHeight: '100%',
        padding: token.paddingLG,
        backgroundColor: token.colorBgLayout,
      }}
    >
      <div style={{ maxWidth: 680, width: '100%' }}>
        <Result
          status="error"
          title={localized.title}
          subTitle={
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Text>{localized.description}</Text>
              <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                {localized.suggestion}
              </Text>
              <Space wrap size={8} style={{ justifyContent: 'center', marginTop: 4 }}>
                <Tag color="error">{error.code}</Tag>
                <Tag>{`${t('errors.stageLabel')}: ${error.stage}`}</Tag>
                {error.format && <Tag color="blue">{error.format.toUpperCase()}</Tag>}
              </Space>
            </Space>
          }
          extra={
            <Space wrap>
              {error.recoverable && onRetry && (
                <Button type="primary" icon={<ReloadOutlined />} onClick={onRetry}>
                  {t('errors.retry')}
                </Button>
              )}
              <Button icon={<HomeOutlined />} onClick={onBack}>
                {t('nav.backToBookshelf')}
              </Button>
            </Space>
          }
        />

        <Collapse
          ghost
          items={[
            {
              key: 'diagnostics',
              label: (
                <Space size={8}>
                  <BugOutlined />
                  <Text type="secondary">{t('errors.diagnosticDetails')}</Text>
                </Space>
              ),
              children: (
                <div
                  style={{
                    backgroundColor: token.colorBgContainer,
                    border: `1px solid ${token.colorBorderSecondary}`,
                    borderRadius: token.borderRadius,
                    padding: token.padding,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: token.marginSM,
                    }}
                  >
                    <Text strong style={{ fontSize: token.fontSizeSM }}>
                      {t('errors.diagnosticSummary')}
                    </Text>
                    <Button
                      size="small"
                      icon={copied ? <CheckOutlined /> : <CopyOutlined />}
                      onClick={handleCopyDiagnostics}
                    >
                      {copied ? t('errors.copied') : t('errors.copyDiagnostics')}
                    </Button>
                  </div>
                  <Paragraph
                    style={{
                      margin: 0,
                      fontFamily: token.fontFamilyCode,
                      fontSize: token.fontSizeSM,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      maxHeight: 280,
                      overflow: 'auto',
                      backgroundColor: token.colorFillAlter,
                      padding: token.paddingSM,
                      borderRadius: token.borderRadiusSM,
                    }}
                  >
                    {diagnosticReport}
                  </Paragraph>
                </div>
              ),
            },
          ]}
        />
      </div>
    </div>
  );
};
