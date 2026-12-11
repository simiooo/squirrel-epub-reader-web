import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import {
  List,
  Button,
  Empty,
  message,
  Popconfirm,
  Tag,
  Progress,
  theme,
} from 'antd';
import {
  DeleteOutlined,
  EyeOutlined,
  BookOutlined,
  CloudUploadOutlined,
  CheckCircleOutlined,
} from '@ant-design/icons';
import { getAllBooks, getProgress, deleteBook, getAllConnectors } from '../db';
import type { Book, ReadingProgress, StoredConnector } from '../types';
import { SyncToCloudModal } from './cloud/SyncToCloudModal';

interface BookListProps {
  refreshTrigger?: number;
  onSyncSuccess?: () => void;
  searchQuery?: string;
  formatFilter?: 'all' | 'epub' | 'pdf';
  onBooksCountChange?: (totalCount: number) => void;
}

export const BookList: React.FC<BookListProps> = ({
  refreshTrigger,
  onSyncSuccess,
  searchQuery = '',
  formatFilter = 'all',
  onBooksCountChange,
}) => {
  const { t } = useTranslation();
  const { token } = theme.useToken();
  const navigate = useNavigate();
  const [books, setBooks] = useState<Book[]>([]);
  const [progressMap, setProgressMap] = useState<Map<string, ReadingProgress>>(new Map());
  const [loading, setLoading] = useState(true);
  const [connectors, setConnectors] = useState<StoredConnector[]>([]);
  const [syncModalVisible, setSyncModalVisible] = useState(false);
  const [selectedBook, setSelectedBook] = useState<Book | null>(null);
  const [syncedBookIds, setSyncedBookIds] = useState<Set<string>>(new Set());

  const fetchBooksData = useCallback(async () => {
    const [allBooks, allConnectors] = await Promise.all([
      getAllBooks(),
      getAllConnectors(),
    ]);

    const progressEntries = await Promise.all(
      allBooks.map(async (book) => {
        const progress = await getProgress(book.id);
        return [book.id, progress] as [string, ReadingProgress | undefined];
      })
    );

    const nextProgressMap = new Map<string, ReadingProgress>();
    progressEntries.forEach(([bookId, progress]) => {
      if (progress) {
        nextProgressMap.set(bookId, progress);
      }
    });

    return {
      allBooks,
      authenticatedConnectors: allConnectors.filter((c) => c.authStatus === 'authenticated'),
      nextProgressMap,
    };
  }, []);

  const loadBooks = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchBooksData();
      setBooks(data.allBooks);
      onBooksCountChange?.(data.allBooks.length);
      setConnectors(data.authenticatedConnectors);
      setProgressMap(data.nextProgressMap);
    } catch (error) {
      message.error(t('book.loadFailed'));
      console.error(error);
    } finally {
      setLoading(false);
    }
  }, [fetchBooksData, t, onBooksCountChange]);

  useEffect(() => {
    let cancelled = false;
    fetchBooksData()
      .then((data) => {
        if (cancelled) return;
        setBooks(data.allBooks);
        onBooksCountChange?.(data.allBooks.length);
        setConnectors(data.authenticatedConnectors);
        setProgressMap(data.nextProgressMap);
      })
      .catch((error) => {
        if (!cancelled) {
          message.error(t('book.loadFailed'));
          console.error(error);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [refreshTrigger, fetchBooksData, onBooksCountChange, t]);

  const filteredBooks = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return books.filter((book) => {
      const bookFormat = book.format || 'epub';
      if (formatFilter !== 'all' && bookFormat !== formatFilter) {
        return false;
      }
      if (!query) return true;
      return (
        book.metadata.title.toLowerCase().includes(query) ||
        book.metadata.author.toLowerCase().includes(query)
      );
    });
  }, [books, searchQuery, formatFilter]);

  const handleDelete = async (bookId: string) => {
    try {
      await deleteBook(bookId);
      message.success(t('book.deleteSuccess'));
      await loadBooks();
    } catch (error) {
      message.error(t('book.deleteFailed'));
      console.error(error);
    }
  };

  const handleSyncToCloud = useCallback((book: Book) => {
    setSelectedBook(book);
    setSyncModalVisible(true);
  }, []);

  const handleSyncSuccess = useCallback(() => {
    if (selectedBook) {
      setSyncedBookIds((prev) => new Set(prev).add(selectedBook.id));
    }
    setSyncModalVisible(false);
    setSelectedBook(null);
    onSyncSuccess?.();
  }, [selectedBook, onSyncSuccess]);

  const formatDate = (date: Date) => {
    return new Date(date).toLocaleDateString(i18n.language === 'en' ? 'en-US' : 'zh-CN', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };

  const hasConnectors = connectors.length > 0;

  if (books.length === 0 && !loading) {
    return (
      <Empty
        description={t('book.noBooks')}
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        style={{ marginTop: 96 }}
      />
    );
  }

  if (filteredBooks.length === 0 && !loading) {
    return (
      <Empty
        description={t('book.noMatchingBooks')}
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        style={{ marginTop: 80 }}
      />
    );
  }

  return (
    <>
      <List
        grid={{
          gutter: 18,
          xs: 2,
          sm: 3,
          md: 4,
          lg: 5,
          xl: 6,
          xxl: 8,
        }}
        dataSource={filteredBooks}
        loading={loading}
        renderItem={(book) => {
          const progress = progressMap.get(book.id);
          const progressPercent = progress?.totalProgress || 0;
          const isSynced = syncedBookIds.has(book.id);
          const formatLabel = (book.format || 'epub').toUpperCase();

          return (
            <List.Item>
              <div
                className="book-card book-card-compact"
                role="button"
                tabIndex={0}
                onClick={() => navigate(`/read/${book.id}`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    navigate(`/read/${book.id}`);
                  }
                }}
                style={{ cursor: 'pointer' }}
              >
                {book.cover ? (
                  <div className="book-card-cover">
                    <img alt={book.metadata.title} src={book.cover} />
                    {progressPercent > 0 && (
                      <div className="book-card-progress">
                        <Progress
                          percent={Math.round(progressPercent)}
                          size="small"
                          showInfo={false}
                          status={progressPercent >= 100 ? 'success' : 'active'}
                        />
                      </div>
                    )}
                    <div className="book-card-format-badge">{formatLabel}</div>
                    {isSynced && (
                      <div className="book-card-status">
                        <Tag color="success">
                          <CheckCircleOutlined />
                        </Tag>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="book-card-no-cover">
                    <BookOutlined />
                    <span>{book.metadata.title}</span>
                    {progressPercent > 0 && (
                      <div className="book-card-progress">
                        <Progress
                          percent={Math.round(progressPercent)}
                          size="small"
                          showInfo={false}
                          status={progressPercent >= 100 ? 'success' : 'active'}
                        />
                      </div>
                    )}
                    <div className="book-card-format-badge">{formatLabel}</div>
                    {isSynced && (
                      <div className="book-card-status">
                        <Tag color="success">
                          <CheckCircleOutlined />
                        </Tag>
                      </div>
                    )}
                  </div>
                )}

                <div className="book-card-overlay">
                  <div className="book-card-info">
                    <div className="book-card-title">{book.metadata.title}</div>
                    <div className="book-card-author">{book.metadata.author}</div>
                    <div className="book-card-meta">
                      <span>{formatDate(book.addedAt)}</span>
                      {progressPercent > 0 && (
                        <>
                          <span>·</span>
                          <span>{Math.round(progressPercent)}%</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="book-card-actions">
                    <Button
                      type="primary"
                      size="small"
                      icon={<EyeOutlined />}
                      data-gesture-clickable="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/read/${book.id}`);
                      }}
                    >
                      {t('book.read')}
                    </Button>

                    {hasConnectors && (
                      <Button
                        type="primary"
                        size="small"
                        icon={isSynced ? <CheckCircleOutlined /> : <CloudUploadOutlined />}
                        data-gesture-clickable="true"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!isSynced) {
                            handleSyncToCloud(book);
                          }
                        }}
                        disabled={isSynced}
                        style={
                          isSynced
                            ? { background: token.colorSuccess, borderColor: token.colorSuccess }
                            : undefined
                        }
                      >
                        {isSynced ? t('cloudStorage.cloudBooks.syncStatus.synced') : t('cloudStorage.sync')}
                      </Button>
                    )}

                    <Popconfirm
                      title={t('book.deleteConfirm')}
                      description={t('book.deleteConfirmDesc')}
                      onConfirm={(e) => {
                        e?.stopPropagation();
                        void handleDelete(book.id);
                      }}
                      okText={t('common.delete')}
                      cancelText={t('common.cancel')}
                    >
                      <Button
                        type="primary"
                        size="small"
                        danger
                        icon={<DeleteOutlined />}
                        data-gesture-clickable="true"
                        onClick={(e) => e.stopPropagation()}
                        aria-label={t('common.delete')}
                      />
                    </Popconfirm>
                  </div>
                </div>
              </div>
            </List.Item>
          );
        }}
      />

      <SyncToCloudModal
        visible={syncModalVisible}
        book={selectedBook}
        onCancel={() => {
          setSyncModalVisible(false);
          setSelectedBook(null);
        }}
        onSuccess={handleSyncSuccess}
      />
    </>
  );
};

export default BookList;
