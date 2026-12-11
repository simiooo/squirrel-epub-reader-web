import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Typography,
  Collapse,
  Empty,
  Spin,
  Tag,
  Space,
  Button,
  Input,
  Segmented,
  message,
  theme,
} from 'antd';
import {
  CloudOutlined,
  SyncOutlined,
  DownOutlined,
  SearchOutlined,
  InboxOutlined,
  BookOutlined,
} from '@ant-design/icons';
import { AnimatePresence, motion } from 'framer-motion';
import { BookList } from '../components/BookList';
import { BookImport, type BookImportHandle } from '../components/BookImport';
import { LanguageSwitcher } from '../components/LanguageSwitcher';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { SettingsButton } from '../components/SettingsButton';
import { GestureOverlay } from '../components/gesture/GestureOverlay';
import { CloudBookList } from '../components/cloud/CloudBookList';
import { getAllConnectors, getAllCloudBooks, deleteCloudBook } from '../db';
import { refreshCloudBooks, getConnectorInstance } from '../services/bookSyncService';
import type { StoredConnector, StoredCloudBook } from '../types';

const { Title, Text } = Typography;
const { useToken } = theme;

export const HomePage: React.FC = () => {
  const { t } = useTranslation();
  const { token } = useToken();
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const [connectors, setConnectors] = useState<StoredConnector[]>([]);
  const [cloudBooksByConnector, setCloudBooksByConnector] = useState<Map<string, StoredCloudBook[]>>(new Map());
  const [cachedBookIds, setCachedBookIds] = useState<Set<string>>(new Set());
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [refreshingConnector, setRefreshingConnector] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [formatFilter, setFormatFilter] = useState<'all' | 'epub' | 'pdf'>('all');
  const [localBookCount, setLocalBookCount] = useState(0);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const dragDepthRef = useRef(0);
  const bookImportRef = useRef<BookImportHandle>(null);

  const fetchCloudData = useCallback(async () => {
    const [storedConnectors, allCloudBooks] = await Promise.all([
      getAllConnectors(),
      getAllCloudBooks(),
    ]);

    const booksByConnector = new Map<string, StoredCloudBook[]>();
    allCloudBooks.forEach((book) => {
      const books = booksByConnector.get(book.connectorId) || [];
      books.push(book);
      booksByConnector.set(book.connectorId, books);
    });

    return {
      authenticatedConnectors: storedConnectors.filter((c) => c.authStatus === 'authenticated'),
      booksByConnector,
      cached: new Set(allCloudBooks.filter((b) => b.cached).map((b) => b.bookId)),
    };
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchCloudData();
      setConnectors(data.authenticatedConnectors);
      setCloudBooksByConnector(data.booksByConnector);
      setCachedBookIds(data.cached);
    } catch (error) {
      console.error('Failed to load data:', error);
    } finally {
      setLoading(false);
    }
  }, [fetchCloudData]);

  useEffect(() => {
    let cancelled = false;
    fetchCloudData()
      .then((data) => {
        if (cancelled) return;
        setConnectors(data.authenticatedConnectors);
        setCloudBooksByConnector(data.booksByConnector);
        setCachedBookIds(data.cached);
      })
      .catch((error) => {
        if (!cancelled) console.error('Failed to load data:', error);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [refreshTrigger, fetchCloudData]);

  // Global drag-and-drop import anywhere on the bookshelf
  const handleDragEnter = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingFile(true);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFile(false);
    }
  }, []);

  const handleDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDraggingFile(false);

    const files = Array.from(e.dataTransfer.files || []);
    if (files.length > 0) {
      bookImportRef.current?.importFiles(files);
    }
  }, []);

  const handleImport = useCallback(() => {
    setRefreshTrigger((prev) => prev + 1);
  }, []);

  const handleSyncComplete = useCallback(() => {
    setRefreshTrigger((prev) => prev + 1);
  }, []);

  const handleDownloadCloudBook = useCallback(async (cloudBook: StoredCloudBook, _connector: StoredConnector) => {
    setDownloadingIds((prev) => new Set(prev).add(cloudBook.id));
    try {
      setCachedBookIds((prev) => new Set(prev).add(cloudBook.bookId));
      setRefreshTrigger((prev) => prev + 1);
    } finally {
      setDownloadingIds((prev) => {
        const next = new Set(prev);
        next.delete(cloudBook.id);
        return next;
      });
    }
  }, []);

  const handleDeleteCloudBook = useCallback(
    async (cloudBook: StoredCloudBook, connector: StoredConnector) => {
      try {
        const connectorInstance = getConnectorInstance(connector);
        if (connectorInstance) {
          await connectorInstance.deleteBook({
            remotePath: cloudBook.remotePath,
            coverPath: cloudBook.coverPath,
            metadataPath: cloudBook.metadataPath,
          });
        }

        await deleteCloudBook(cloudBook.id);
        setRefreshTrigger((prev) => prev + 1);
        message.success(t('cloudStorage.cloudBooks.deleteSuccess'));
      } catch (error) {
        console.error('Failed to delete cloud book:', error);
        message.error(
          t('cloudStorage.cloudBooks.deleteFailed', {
            error: error instanceof Error ? error.message : 'Unknown error',
          })
        );
      }
    },
    [t]
  );

  const handleRefreshConnector = useCallback(
    async (connector: StoredConnector) => {
      setRefreshingConnector(connector.id);
      try {
        await refreshCloudBooks(connector);
        await loadData();
        message.success(t('cloudStorage.connectorSyncSuccess', { name: connector.name, books: 0 }));
      } catch (error) {
        message.error(t('cloudStorage.connectorSyncFailed'));
        console.error('Refresh failed:', error);
      } finally {
        setRefreshingConnector(null);
      }
    },
    [t, loadData]
  );

  if (loading && refreshTrigger === 0) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
        <Spin size="large" />
      </div>
    );
  }

  return (
    <div
      data-gesture-scrollable
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      style={{
        minHeight: '100vh',
        backgroundColor: token.colorBgLayout,
        padding: '0 0 48px',
        overflow: 'auto',
      }}
    >
      <GestureOverlay />

      {/* Full-viewport frosted drag-and-drop overlay */}
      <AnimatePresence>
        {isDraggingFile && (
          <motion.div
            className="bookshelf-drop-overlay"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
          >
            <div className="bookshelf-drop-card">
              <InboxOutlined style={{ fontSize: 52, color: token.colorPrimary, marginBottom: 16 }} />
              <Title level={3} style={{ margin: '0 0 8px' }}>
                {t('book.dropToImport')}
              </Title>
              <Text type="secondary">{t('book.dropToImportHint')}</Text>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Compact Sticky Floating Glass Header — all controls unified at 36px height & 10px radius */}
      <header className="bookshelf-floating-header">
        <Space size={10} align="center">
          <BookOutlined style={{ fontSize: 18, color: token.colorPrimary }} />
          <Title level={4} style={{ margin: 0, fontSize: 16, lineHeight: 1.25 }}>
            {t('nav.myBookshelf')}
          </Title>
          {localBookCount > 0 && (
            <Tag className="tabular-nums" style={{ margin: 0, borderRadius: token.borderRadiusSM, fontSize: 12 }}>
              {localBookCount}
            </Tag>
          )}
        </Space>

        <Space size={10} wrap style={{ flex: 1, justifyContent: 'center', maxWidth: 500 }}>
          <Input
            allowClear
            prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
            placeholder={t('book.searchPlaceholder')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            style={{ width: 224 }}
          />
          <Segmented
            value={formatFilter}
            onChange={(val) => setFormatFilter(val as 'all' | 'epub' | 'pdf')}
            options={[
              { label: t('book.filterAll'), value: 'all' },
              { label: 'EPUB', value: 'epub' },
              { label: 'PDF', value: 'pdf' },
            ]}
          />
        </Space>

        <Space size={8} align="center">
          <ThemeSwitcher />
          <LanguageSwitcher />
          <SettingsButton onCloudSyncComplete={handleSyncComplete} />
          <BookImport ref={bookImportRef} onImport={handleImport} />
        </Space>
      </header>

      {/* Local Bookshelf Grid */}
      <main
        style={{
          padding: '24px 24px 32px',
          maxWidth: 1600,
          margin: '0 auto',
        }}
      >
        <BookList
          refreshTrigger={refreshTrigger}
          onSyncSuccess={handleSyncComplete}
          searchQuery={searchQuery}
          formatFilter={formatFilter}
          onBooksCountChange={setLocalBookCount}
        />
      </main>

      {/* Cloud Bookshelf Section */}
      {connectors.length > 0 && (
        <section
          style={{
            padding: '0 24px 32px',
            maxWidth: 1600,
            margin: '0 auto',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              marginBottom: 16,
            }}
          >
            <CloudOutlined style={{ fontSize: 18, color: token.colorPrimary }} />
            <Title level={4} style={{ margin: 0 }}>
              {t('cloudStorage.cloudBooks.title')}
            </Title>
          </div>

          <Collapse
            defaultActiveKey={connectors.map((c) => c.id)}
            expandIcon={({ isActive }) => (
              <DownOutlined style={{ transition: 'transform 0.2s' }} rotate={isActive ? 0 : -90} />
            )}
            style={{
              backgroundColor: token.colorBgContainer,
              borderRadius: token.borderRadiusLG,
            }}
            items={connectors.map((connector) => {
              const cloudBooks = cloudBooksByConnector.get(connector.id) || [];
              return {
                key: connector.id,
                label: (
                  <Space>
                    <Text strong>{connector.name}</Text>
                    <Tag style={{ borderRadius: token.borderRadiusSM }}>{cloudBooks.length}</Tag>
                  </Space>
                ),
                extra: (
                  <Space onClick={(e) => e.stopPropagation()}>
                    <Button
                      type="text"
                      size="small"
                      icon={<SyncOutlined spin={refreshingConnector === connector.id} />}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleRefreshConnector(connector);
                      }}
                      loading={refreshingConnector === connector.id}
                    >
                      {t('cloudStorage.sync')}
                    </Button>
                  </Space>
                ),
                children:
                  cloudBooks.length === 0 ? (
                    <Empty description={t('book.noBooks')} image={Empty.PRESENTED_IMAGE_SIMPLE} />
                  ) : (
                    <CloudBookList
                      connectorId={connector.id}
                      connector={connector}
                      onDownload={handleDownloadCloudBook}
                      onDelete={handleDeleteCloudBook}
                      cachedBookIds={cachedBookIds}
                      downloadingIds={downloadingIds}
                      refreshTrigger={refreshTrigger}
                    />
                  ),
              };
            })}
          />
        </section>
      )}
    </div>
  );
};

export default HomePage;
