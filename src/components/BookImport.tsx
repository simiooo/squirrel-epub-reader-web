import React, { useState, useCallback, useImperativeHandle } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Upload,
  Button,
  message,
  Drawer,
  Typography,
  Collapse,
  Tag,
  Space,
  Card,
  Spin,
  theme,
} from 'antd';
import {
  UploadOutlined,
  BugOutlined,
  DeleteOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  InboxOutlined,
} from '@ant-design/icons';
import { epubParser } from '../utils/epubParser';
import { createPdfParser } from '../utils/pdfParser';
import { addBook, findBookByChecksum } from '../db';
import { generateChecksum } from '../utils/bookHash';
import { detectBookFormat } from '../utils/fileFormat';
import { BookLoadError, getLocalizedBookError, normalizeBookError } from '../utils/bookErrors';
import type { Book, BookMetadata } from '../types';
import type { BookFormat } from '../types/pdf';

interface QueuedImportItem {
  key: string;
  file: File;
  status: 'parsing' | 'ready' | 'duplicate' | 'error';
  format?: BookFormat;
  metadata?: BookMetadata;
  cover?: string;
  checksum?: string;
  duplicateTitle?: string;
  error?: BookLoadError;
}

const { Text, Paragraph } = Typography;
const { useToken } = theme;

export interface BookImportHandle {
  importFiles: (files: File[]) => void;
}

interface BookImportProps {
  onImport: () => void;
  ref?: React.Ref<BookImportHandle>;
}

export const BookImport: React.FC<BookImportProps> = ({ onImport, ref }) => {
  const { t } = useTranslation();
  const { token } = useToken();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [queue, setQueue] = useState<QueuedImportItem[]>([]);
  const [importing, setImporting] = useState(false);

  const parseSingleFile = useCallback(async (itemKey: string, file: File) => {
    try {
      if (file.size === 0) {
        throw new BookLoadError({
          code: 'FILE_EMPTY',
          stage: 'validate',
          message: `File "${file.name}" is empty (0 bytes)`,
          recoverable: false,
          diagnostics: { fileName: file.name, fileSize: 0, mimeType: file.type || undefined },
        });
      }

      const [detection, checksum] = await Promise.all([
        detectBookFormat(file),
        generateChecksum(file),
      ]);

      if (!detection.format) {
        throw new BookLoadError({
          code: 'UNSUPPORTED_FORMAT',
          stage: 'format_detect',
          message: `Unsupported file format for "${file.name}"`,
          recoverable: false,
          diagnostics: {
            fileName: file.name,
            fileSize: file.size,
            mimeType: file.type || undefined,
            magicBytesHex: detection.magicBytesHex,
          },
        });
      }

      const existing = await findBookByChecksum(checksum);
      if (existing) {
        setQueue((prev) =>
          prev.map((item) =>
            item.key === itemKey
              ? {
                  ...item,
                  status: 'duplicate',
                  format: detection.format ?? undefined,
                  checksum,
                  duplicateTitle: existing.metadata.title,
                  cover: existing.cover,
                  metadata: existing.metadata,
                }
              : item
          )
        );
        return;
      }

      const format = detection.format;
      const fallbackTitle = file.name.replace(/\.[^/.]+$/, '');
      let metadata: BookMetadata;
      let cover: string | undefined;

      if (format === 'epub') {
        const parsed = await epubParser.load(file);
        metadata = {
          ...parsed.metadata,
          title:
            parsed.metadata.title && parsed.metadata.title !== 'Unknown Title'
              ? parsed.metadata.title
              : fallbackTitle,
        };
        cover = parsed.cover;
      } else {
        const parser = createPdfParser();
        try {
          const parsed = await parser.load(file, {
            extractCover: true,
            parseOutline: false,
          });
          metadata = {
            title:
              parsed.metadata.title && parsed.metadata.title !== 'Unknown Title'
                ? parsed.metadata.title
                : fallbackTitle,
            author: parsed.metadata.author || 'Unknown Author',
            description: parsed.metadata.subject,
            publisher: parsed.metadata.creator,
            publicationDate: parsed.metadata.creationDate?.toISOString(),
            identifier: undefined,
          };
          cover = parsed.cover;
        } finally {
          await parser.destroy();
        }
      }

      setQueue((prev) =>
        prev.map((item) =>
          item.key === itemKey
            ? {
                ...item,
                status: 'ready',
                format,
                metadata,
                cover,
                checksum,
              }
            : item
        )
      );
    } catch (err) {
      const normalized = normalizeBookError(err, {
        code: 'UNKNOWN_ERROR',
        stage: 'validate',
        diagnostics: {
          fileName: file.name,
          fileSize: file.size,
          mimeType: file.type || undefined,
        },
      });
      console.error('[BookImport] Failed to parse file:', normalized);
      setQueue((prev) =>
        prev.map((item) =>
          item.key === itemKey
            ? {
                ...item,
                status: 'error',
                error: normalized,
              }
            : item
        )
      );
    }
  }, []);

  const enqueueFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;

      const newItems: QueuedImportItem[] = files.map((file, idx) => ({
        key: `${Date.now()}-${idx}-${file.name}`,
        file,
        status: 'parsing',
      }));

      setQueue((prev) => [...prev, ...newItems]);
      setDrawerOpen(true);

      newItems.forEach((item) => {
        void parseSingleFile(item.key, item.file);
      });
    },
    [parseSingleFile]
  );

  useImperativeHandle(
    ref,
    () => ({
      importFiles: (files: File[]) => {
        enqueueFiles(files);
      },
    }),
    [enqueueFiles]
  );

  const handleBeforeUpload = useCallback(
    (file: File) => {
      enqueueFiles([file]);
      return false;
    },
    [enqueueFiles]
  );

  const handleRemoveItem = useCallback((key: string) => {
    setQueue((prev) => prev.filter((item) => item.key !== key));
  }, []);

  const readyItems = queue.filter((item) => item.status === 'ready');
  const parsingCount = queue.filter((item) => item.status === 'parsing').length;

  const handleImportAll = useCallback(async () => {
    if (readyItems.length === 0) return;

    setImporting(true);
    let successCount = 0;

    try {
      for (const item of readyItems) {
        if (!item.metadata || !item.format || !item.checksum) continue;
        try {
          const book: Book = {
            id: crypto.randomUUID(),
            metadata: item.metadata,
            cover: item.cover,
            file: item.file,
            format: item.format,
            checksum: item.checksum,
            addedAt: new Date(),
            updatedAt: new Date(),
          };
          await addBook(book);
          successCount++;
        } catch (err) {
          console.error('[BookImport] Failed to add book:', err);
          message.error(
            `${t('book.importFailed')}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      if (successCount > 0) {
        message.success(
          successCount === 1
            ? t('book.importSuccess')
            : t('book.importBatchSuccess', { count: successCount })
        );
        onImport();
      }

      // Keep only errored items visible so user can inspect diagnostics; otherwise close cleanly
      setQueue((prev) => {
        const remainingErrors = prev.filter((item) => item.status === 'error');
        if (remainingErrors.length === 0) {
          setDrawerOpen(false);
        }
        return remainingErrors;
      });
    } finally {
      setImporting(false);
    }
  }, [readyItems, onImport, t]);

  const handleCloseDrawer = useCallback(() => {
    if (importing) return;
    setDrawerOpen(false);
    setQueue([]);
  }, [importing]);

  return (
    <>
      <Upload
        multiple
        beforeUpload={handleBeforeUpload}
        accept=".epub,.pdf,application/epub+zip,application/pdf"
        showUploadList={false}
      >
        <Button icon={<UploadOutlined />} type="primary" loading={parsingCount > 0}>
          {t('book.import')}
        </Button>
      </Upload>

      <Drawer
        title={t('book.importLocalOnly')}
        open={drawerOpen}
        onClose={handleCloseDrawer}
        size={460}
        footer={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <Upload
              multiple
              beforeUpload={handleBeforeUpload}
              accept=".epub,.pdf,application/epub+zip,application/pdf"
              showUploadList={false}
            >
              <Button icon={<InboxOutlined />}>{t('book.addMoreFiles')}</Button>
            </Upload>
            <Space>
              <Button onClick={handleCloseDrawer} disabled={importing}>
                {t('common.cancel')}
              </Button>
              <Button
                type="primary"
                onClick={handleImportAll}
                loading={importing}
                disabled={readyItems.length === 0 || parsingCount > 0}
              >
                {readyItems.length > 1
                  ? t('book.importCount', { count: readyItems.length })
                  : t('book.importToLocal')}
              </Button>
            </Space>
          </div>
        }
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <div
            style={{
              padding: '10px 14px',
              backgroundColor: token.colorFillAlter,
              borderRadius: token.borderRadius,
              fontSize: token.fontSizeSM,
              color: token.colorTextSecondary,
            }}
          >
            {t('book.localOnlyTip')}
          </div>

          {queue.map((item) => {
            const localizedError = item.error ? getLocalizedBookError(item.error, t) : null;

            return (
              <Card
                key={item.key}
                size="small"
                style={{
                  borderRadius: token.borderRadiusLG,
                  borderColor: item.status === 'error' ? token.colorErrorBorder : undefined,
                }}
              >
                <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                  {item.cover ? (
                    <img
                      src={item.cover}
                      alt={item.metadata?.title || item.file.name}
                      style={{
                        width: 52,
                        height: 76,
                        objectFit: 'cover',
                        borderRadius: token.borderRadiusSM + 2,
                        flexShrink: 0,
                      }}
                    />
                  ) : (
                    <div
                      style={{
                        width: 52,
                        height: 76,
                        borderRadius: token.borderRadiusSM + 2,
                        backgroundColor: token.colorFillSecondary,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      {item.status === 'parsing' ? (
                        <Spin size="small" />
                      ) : item.status === 'error' ? (
                        <CloseCircleOutlined style={{ color: token.colorError, fontSize: 20 }} />
                      ) : (
                        <Text type="secondary" style={{ fontSize: 11 }}>
                          {item.format?.toUpperCase() || '?'}
                        </Text>
                      )}
                    </div>
                  )}

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                      <Text strong ellipsis style={{ flex: 1 }}>
                        {item.metadata?.title || item.file.name}
                      </Text>
                      <Button
                        type="text"
                        size="small"
                        icon={<DeleteOutlined />}
                        onClick={() => handleRemoveItem(item.key)}
                        aria-label={t('common.delete')}
                      />
                    </div>

                    {item.status === 'parsing' && (
                      <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                        {t('common.loading')}
                      </Text>
                    )}

                    {item.status === 'ready' && (
                      <Space size={6} wrap style={{ marginTop: 4 }}>
                        <Tag color="blue">{item.format?.toUpperCase()}</Tag>
                        <Tag color="success" icon={<CheckCircleOutlined />}>
                          {t('book.readyToImport')}
                        </Tag>
                        <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                          {item.metadata?.author}
                        </Text>
                      </Space>
                    )}

                    {item.status === 'duplicate' && (
                      <Space size={6} wrap style={{ marginTop: 4 }}>
                        <Tag color="warning">{t('book.duplicateBadge')}</Tag>
                        <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                          {t('book.alreadyExists', { title: item.duplicateTitle })}
                        </Text>
                      </Space>
                    )}

                    {item.status === 'error' && item.error && localizedError && (
                      <div style={{ marginTop: 6 }}>
                        <Space size={4} wrap style={{ marginBottom: 4 }}>
                          <Tag color="error">{item.error.code}</Tag>
                          <Text type="danger" style={{ fontSize: token.fontSizeSM }}>
                            {localizedError.title}
                          </Text>
                        </Space>
                        <Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
                          {localizedError.description}
                        </Text>
                        <Collapse
                          ghost
                          size="small"
                          style={{ marginTop: 4 }}
                          items={[
                            {
                              key: 'diag',
                              label: (
                                <Space size={4}>
                                  <BugOutlined />
                                  <Text type="secondary" style={{ fontSize: 12 }}>
                                    {t('errors.diagnosticDetails')}
                                  </Text>
                                </Space>
                              ),
                              children: (
                                <Paragraph
                                  copyable
                                  style={{
                                    margin: 0,
                                    fontFamily: token.fontFamilyCode,
                                    fontSize: 12,
                                    whiteSpace: 'pre-wrap',
                                    wordBreak: 'break-word',
                                    maxHeight: 160,
                                    overflow: 'auto',
                                    backgroundColor: token.colorFillAlter,
                                    padding: '8px 10px',
                                    borderRadius: token.borderRadiusSM + 2,
                                  }}
                                >
                                  {item.error.toDiagnosticReport()}
                                </Paragraph>
                              ),
                            },
                          ]}
                        />
                      </div>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </Space>
      </Drawer>
    </>
  );
};
