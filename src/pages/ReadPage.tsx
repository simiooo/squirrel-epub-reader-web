import { useEffect, useState, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Spin } from 'antd';
import { BookReader } from '../components/BookReader';
import { PdfReader } from '../components/PdfReader';
import { ReaderErrorDisplay } from '../components/ReaderErrorDisplay';
import { getBook } from '../db';
import { BookLoadError, normalizeBookError } from '../utils/bookErrors';
import { detectBookFormat } from '../utils/fileFormat';
import type { Book } from '../types';
import type { BookFormat } from '../types/pdf';

export const ReadPage: React.FC = () => {
  const { t } = useTranslation();
  const { bookId } = useParams<{ bookId: string }>();
  const navigate = useNavigate();

  const [book, setBook] = useState<Book | null>(null);
  const [bookFormat, setBookFormat] = useState<BookFormat | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<BookLoadError | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let cancelled = false;

    const loadBook = async () => {
      if (!bookId) {
        setError(
          new BookLoadError({
            code: 'BOOK_NOT_FOUND',
            stage: 'db_load',
            message: 'Missing bookId route parameter',
            recoverable: false,
          })
        );
        setLoading(false);
        return;
      }

      setLoading(true);
      setError(null);
      setBook(null);
      setBookFormat(null);

      try {
        const loadedBook = await getBook(bookId);
        if (cancelled) return;

        if (!loadedBook) {
          setError(
            new BookLoadError({
              code: 'BOOK_NOT_FOUND',
              stage: 'db_load',
              message: `Book "${bookId}" does not exist in IndexedDB`,
              recoverable: false,
              diagnostics: { bookId },
            })
          );
          return;
        }

        if (!loadedBook.file) {
          setError(
            new BookLoadError({
              code: 'FILE_MISSING',
              stage: 'file_read',
              format: loadedBook.format,
              message: `Book "${loadedBook.metadata.title}" has no stored file blob`,
              recoverable: false,
              diagnostics: { bookId },
            })
          );
          return;
        }

        if (loadedBook.file.size === 0) {
          setError(
            new BookLoadError({
              code: 'FILE_EMPTY',
              stage: 'file_read',
              format: loadedBook.format,
              message: `Book "${loadedBook.metadata.title}" file is empty (0 bytes)`,
              recoverable: false,
              diagnostics: {
                bookId,
                fileSize: 0,
                mimeType: loadedBook.file.type || undefined,
              },
            })
          );
          return;
        }

        const detection = await detectBookFormat(loadedBook.file, loadedBook.format);
        if (cancelled) return;

        if (!detection.format) {
          setError(
            new BookLoadError({
              code: 'UNSUPPORTED_FORMAT',
              stage: 'format_detect',
              message: 'Unable to determine whether file is EPUB or PDF from file header or metadata',
              recoverable: false,
              diagnostics: {
                bookId,
                fileSize: loadedBook.file.size,
                mimeType: loadedBook.file.type || undefined,
                magicBytesHex: detection.magicBytesHex,
                extra: {
                  storedFormat: loadedBook.format,
                  detectedBy: detection.detectedBy,
                },
              },
            })
          );
          return;
        }

        if (detection.hasFormatMismatch) {
          console.warn(
            `[ReadPage] Book "${loadedBook.metadata.title}" format mismatch: metadata=${loadedBook.format}, magic=${detection.format}. Using magic-detected format.`
          );
        }

        setBook(loadedBook);
        setBookFormat(detection.format);
        document.title = loadedBook.metadata.title;
      } catch (err) {
        if (cancelled) return;
        const normalized = normalizeBookError(err, {
          code: 'UNKNOWN_ERROR',
          stage: 'db_load',
          diagnostics: { bookId },
        });
        console.error('[ReadPage] Failed to load book from database:', normalized);
        setError(normalized);
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    loadBook();

    return () => {
      cancelled = true;
      document.title = '松鼠EPUB阅读器';
    };
  }, [bookId, retryCount]);

  const handleClose = useCallback(() => {
    navigate('/');
  }, [navigate]);

  const handleRetry = useCallback(() => {
    setRetryCount((prev) => prev + 1);
  }, []);

  if (loading) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}>
        <Spin size="large" tip={t('common.loading')}>
          <div style={{ padding: 48 }} />
        </Spin>
      </div>
    );
  }

  if (error || !book || !bookFormat) {
    const displayError =
      error ??
      new BookLoadError({
        code: 'BOOK_NOT_FOUND',
        stage: 'db_load',
        message: 'Book could not be resolved',
        recoverable: false,
        diagnostics: { bookId },
      });

    return (
      <div style={{ height: '100vh', overflow: 'auto' }}>
        <ReaderErrorDisplay error={displayError} onRetry={handleRetry} onBack={handleClose} />
      </div>
    );
  }

  if (bookFormat === 'pdf') {
    return <PdfReader key={book.id} book={book} onClose={handleClose} />;
  }

  return <BookReader key={book.id} book={book} onClose={handleClose} />;
};
