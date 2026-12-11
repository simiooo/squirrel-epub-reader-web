import type { TFunction } from 'i18next';
import type { BookFormat } from '../types/pdf';

export type BookLoadStage =
  | 'db_load'
  | 'format_detect'
  | 'file_read'
  | 'validate'
  | 'worker_init'
  | 'unzip'
  | 'parse_container'
  | 'parse_opf'
  | 'parse_toc'
  | 'parse_chapters'
  | 'load_document'
  | 'load_pages'
  | 'render_page';

export type BookLoadErrorCode =
  | 'BOOK_NOT_FOUND'
  | 'FILE_MISSING'
  | 'FILE_EMPTY'
  | 'FILE_READ_ERROR'
  | 'UNSUPPORTED_FORMAT'
  | 'FORMAT_MISMATCH'
  | 'EPUB_INVALID_ZIP'
  | 'EPUB_MISSING_CONTAINER'
  | 'EPUB_INVALID_CONTAINER'
  | 'EPUB_MISSING_OPF'
  | 'EPUB_INVALID_OPF'
  | 'EPUB_EMPTY_SPINE'
  | 'EPUB_NO_READABLE_CHAPTERS'
  | 'EPUB_DRM_ENCRYPTED'
  | 'EPUB_PARSE_ERROR'
  | 'PDF_INVALID_HEADER'
  | 'PDF_CORRUPTED'
  | 'PDF_PASSWORD_REQUIRED'
  | 'PDF_WORKER_LOAD_FAILED'
  | 'PDF_EMPTY_DOCUMENT'
  | 'PDF_PAGE_LOAD_FAILED'
  | 'PDF_RENDER_FAILED'
  | 'UNKNOWN_ERROR';

export interface BookLoadDiagnostics {
  stage: BookLoadStage;
  format?: BookFormat;
  bookId?: string;
  fileName?: string;
  fileSize?: number;
  mimeType?: string;
  magicBytesHex?: string;
  timestamp: string;
  warnings?: string[];
  extra?: Record<string, unknown>;
}

export interface BookLoadErrorOptions {
  code: BookLoadErrorCode;
  stage: BookLoadStage;
  message: string;
  format?: BookFormat;
  recoverable?: boolean;
  cause?: unknown;
  diagnostics?: Partial<Omit<BookLoadDiagnostics, 'stage' | 'timestamp'>>;
}

export class BookLoadError extends Error {
  readonly code: BookLoadErrorCode;
  readonly stage: BookLoadStage;
  readonly format?: BookFormat;
  readonly recoverable: boolean;
  readonly originalError?: unknown;
  readonly diagnostics: BookLoadDiagnostics;

  constructor(options: BookLoadErrorOptions) {
    super(options.message);
    this.name = 'BookLoadError';
    this.code = options.code;
    this.stage = options.stage;
    this.format = options.format ?? options.diagnostics?.format;
    this.recoverable = options.recoverable ?? true;
    this.originalError = options.cause;
    this.diagnostics = {
      stage: options.stage,
      format: this.format,
      timestamp: new Date().toISOString(),
      ...options.diagnostics,
    };
  }

  withDiagnostics(extra: Partial<Omit<BookLoadDiagnostics, 'stage' | 'timestamp'>>): BookLoadError {
    return new BookLoadError({
      code: this.code,
      stage: this.stage,
      message: this.message,
      format: extra.format ?? this.format,
      recoverable: this.recoverable,
      cause: this.originalError,
      diagnostics: {
        ...this.diagnostics,
        ...extra,
        extra: {
          ...this.diagnostics.extra,
          ...extra.extra,
        },
        warnings: [
          ...(this.diagnostics.warnings ?? []),
          ...(extra.warnings ?? []),
        ],
      },
    });
  }

  toDiagnosticReport(): string {
    const causeMessage =
      this.originalError instanceof Error
        ? `${this.originalError.name}: ${this.originalError.message}`
        : this.originalError !== undefined
          ? String(this.originalError)
          : undefined;

    const causeStack =
      this.originalError instanceof Error && this.originalError.stack
        ? this.originalError.stack.split('\n').slice(0, 8).join('\n')
        : undefined;

    return JSON.stringify(
      {
        errorCode: this.code,
        stage: this.stage,
        format: this.format ?? 'unknown',
        message: this.message,
        cause: causeMessage,
        diagnostics: this.diagnostics,
        stack: causeStack ?? this.stack?.split('\n').slice(0, 8).join('\n'),
      },
      null,
      2
    );
  }
}

export function isBookLoadError(error: unknown): error is BookLoadError {
  return error instanceof BookLoadError;
}

export function normalizeBookError(
  error: unknown,
  fallback: {
    code: BookLoadErrorCode;
    stage: BookLoadStage;
    format?: BookFormat;
    diagnostics?: Partial<Omit<BookLoadDiagnostics, 'stage' | 'timestamp'>>;
  }
): BookLoadError {
  if (isBookLoadError(error)) {
    return fallback.diagnostics ? error.withDiagnostics(fallback.diagnostics) : error;
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  return new BookLoadError({
    code: fallback.code,
    stage: fallback.stage,
    format: fallback.format,
    message: rawMessage || 'Unknown book loading error',
    cause: error,
    diagnostics: fallback.diagnostics,
  });
}

export interface LocalizedErrorDisplay {
  title: string;
  description: string;
  suggestion: string;
}

const ERROR_CODE_KEY_MAP: Record<BookLoadErrorCode, string> = {
  BOOK_NOT_FOUND: 'bookNotFound',
  FILE_MISSING: 'fileMissing',
  FILE_EMPTY: 'fileEmpty',
  FILE_READ_ERROR: 'fileReadError',
  UNSUPPORTED_FORMAT: 'unsupportedFormat',
  FORMAT_MISMATCH: 'formatMismatch',
  EPUB_INVALID_ZIP: 'epubInvalidZip',
  EPUB_MISSING_CONTAINER: 'epubMissingContainer',
  EPUB_INVALID_CONTAINER: 'epubInvalidContainer',
  EPUB_MISSING_OPF: 'epubMissingOpf',
  EPUB_INVALID_OPF: 'epubInvalidOpf',
  EPUB_EMPTY_SPINE: 'epubEmptySpine',
  EPUB_NO_READABLE_CHAPTERS: 'epubNoReadableChapters',
  EPUB_DRM_ENCRYPTED: 'epubDrmEncrypted',
  EPUB_PARSE_ERROR: 'epubParseError',
  PDF_INVALID_HEADER: 'pdfInvalidHeader',
  PDF_CORRUPTED: 'pdfCorrupted',
  PDF_PASSWORD_REQUIRED: 'pdfPasswordRequired',
  PDF_WORKER_LOAD_FAILED: 'pdfWorkerLoadFailed',
  PDF_EMPTY_DOCUMENT: 'pdfEmptyDocument',
  PDF_PAGE_LOAD_FAILED: 'pdfPageLoadFailed',
  PDF_RENDER_FAILED: 'pdfRenderFailed',
  UNKNOWN_ERROR: 'unknownError',
};

export function getLocalizedBookError(
  error: BookLoadError,
  t: TFunction
): LocalizedErrorDisplay {
  const key = ERROR_CODE_KEY_MAP[error.code] ?? 'unknownError';
  const title = t(`errors.${key}.title`, {
    defaultValue: t('book.loadBookFailed', { defaultValue: 'Failed to load book' }),
  });
  const description = t(`errors.${key}.description`, {
    defaultValue: error.message,
  });
  const suggestion = t(`errors.${key}.suggestion`, {
    defaultValue: t('errors.defaultSuggestion', {
      defaultValue: 'Please verify the file integrity or try re-importing the book.',
    }),
  });

  return { title, description, suggestion };
}
