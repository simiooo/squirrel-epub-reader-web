import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { PdfMetadata, PdfOutlineItem, ParsedPdf } from '../types/pdf';
import { BookLoadError, normalizeBookError } from './bookErrors';

let workerConfigured = false;

function getPdfjsBaseUrl(): string {
  const base = import.meta.env?.BASE_URL || '/';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  return `${normalizedBase}pdfjs/`;
}

function configurePdfWorker(): void {
  if (workerConfigured) return;
  const pdfjsBase = getPdfjsBaseUrl();
  pdfjsLib.GlobalWorkerOptions.workerSrc = `${pdfjsBase}pdf.worker.min.mjs`;
  workerConfigured = true;
}

function getDocumentParams(data: Uint8Array) {
  const pdfjsBase = getPdfjsBaseUrl();
  return {
    data,
    wasmUrl: `${pdfjsBase}wasm/`,
    cMapUrl: `${pdfjsBase}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${pdfjsBase}standard_fonts/`,
    iccUrl: `${pdfjsBase}iccs/`,
    useSystemFonts: true,
  };
}

function toHexHeader(bytes: Uint8Array): string {
  return Array.from(bytes.slice(0, 16))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}

function hasPdfSignature(bytes: Uint8Array): boolean {
  const signature = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
  const limit = Math.min(bytes.length, 1024);
  for (let i = 0; i <= limit - signature.length; i++) {
    let matched = true;
    for (let j = 0; j < signature.length; j++) {
      if (bytes[i + j] !== signature[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function classifyPdfJsError(
  error: unknown,
  stage: 'worker_init' | 'load_document' | 'validate',
  diagnostics: Record<string, unknown>
): BookLoadError {
  if (error instanceof BookLoadError) {
    return error;
  }

  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  const msg = error instanceof Error ? error.message : String(error);

  if (name === 'PasswordException' || /password/i.test(msg)) {
    return new BookLoadError({
      code: 'PDF_PASSWORD_REQUIRED',
      stage,
      format: 'pdf',
      message: `PDF requires a password to open: ${msg}`,
      recoverable: false,
      cause: error,
      diagnostics: { extra: diagnostics },
    });
  }

  if (
    /worker/i.test(msg) ||
    /Setting up fake worker failed/i.test(msg) ||
    /Failed to fetch dynamically imported module/i.test(msg)
  ) {
    return new BookLoadError({
      code: 'PDF_WORKER_LOAD_FAILED',
      stage: 'worker_init',
      format: 'pdf',
      message: `PDF.js worker failed to initialize (${pdfjsLib.GlobalWorkerOptions.workerSrc}): ${msg}`,
      recoverable: true,
      cause: error,
      diagnostics: {
        extra: {
          ...diagnostics,
          workerSrc: pdfjsLib.GlobalWorkerOptions.workerSrc,
        },
      },
    });
  }

  if (name === 'InvalidPDFException' || /Invalid PDF structure/i.test(msg)) {
    return new BookLoadError({
      code: 'PDF_CORRUPTED',
      stage,
      format: 'pdf',
      message: `Invalid or corrupted PDF structure: ${msg}`,
      recoverable: false,
      cause: error,
      diagnostics: { extra: diagnostics },
    });
  }

  if (name === 'MissingPDFException') {
    return new BookLoadError({
      code: 'FILE_MISSING',
      stage,
      format: 'pdf',
      message: `PDF data missing: ${msg}`,
      recoverable: false,
      cause: error,
      diagnostics: { extra: diagnostics },
    });
  }

  return normalizeBookError(error, {
    code: 'PDF_CORRUPTED',
    stage,
    format: 'pdf',
    diagnostics: { extra: diagnostics },
  });
}

interface PdfInfo {
  Title?: string;
  Author?: string;
  Subject?: string;
  Keywords?: string;
  Creator?: string;
  Producer?: string;
  CreationDate?: string;
  ModDate?: string;
  [key: string]: unknown;
}

export interface PdfLoadOptions {
  /** 是否提取第一页封面缩略图（仅导入时通常需要，阅读时可跳过以提速） */
  extractCover?: boolean;
  /** 是否解析目录大纲 */
  parseOutline?: boolean;
}

export class PdfParser {
  private loadingTask: PDFDocumentLoadingTask | null = null;
  private pdfDocument: PDFDocumentProxy | null = null;
  private isDestroyed = false;

  async load(file: File | Blob, options: PdfLoadOptions = {}): Promise<ParsedPdf> {
    const { extractCover = true, parseOutline = true } = options;

    if (!file) {
      throw new BookLoadError({
        code: 'FILE_MISSING',
        stage: 'file_read',
        format: 'pdf',
        message: 'PDF file blob is missing',
        recoverable: false,
      });
    }

    const fileName = file instanceof File ? file.name : undefined;
    const fileInfo = {
      fileName,
      fileSize: file.size,
      mimeType: file.type || undefined,
    };

    if (file.size === 0) {
      throw new BookLoadError({
        code: 'FILE_EMPTY',
        stage: 'file_read',
        format: 'pdf',
        message: 'PDF file is empty (0 bytes)',
        recoverable: false,
        diagnostics: fileInfo,
      });
    }

    // Release any previous document bound to this parser instance
    await this.destroy();
    this.isDestroyed = false;

    let bytes: Uint8Array;
    try {
      const arrayBuffer = await file.arrayBuffer();
      bytes = new Uint8Array(arrayBuffer);
    } catch (error) {
      throw new BookLoadError({
        code: 'FILE_READ_ERROR',
        stage: 'file_read',
        format: 'pdf',
        message: `Failed to read PDF file bytes: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
        recoverable: true,
        diagnostics: fileInfo,
      });
    }

    const magicBytesHex = toHexHeader(bytes);
    if (!hasPdfSignature(bytes)) {
      throw new BookLoadError({
        code: 'PDF_INVALID_HEADER',
        stage: 'validate',
        format: 'pdf',
        message: 'File does not contain a valid %PDF- header signature',
        recoverable: false,
        diagnostics: {
          ...fileInfo,
          magicBytesHex,
        },
      });
    }

    configurePdfWorker();

    let loadingTask: PDFDocumentLoadingTask;
    let loadedDoc: PDFDocumentProxy;
    try {
      loadingTask = pdfjsLib.getDocument(getDocumentParams(bytes));
      this.loadingTask = loadingTask;
      loadedDoc = await loadingTask.promise;
    } catch (error) {
      this.loadingTask = null;
      throw classifyPdfJsError(error, 'load_document', {
        ...fileInfo,
        magicBytesHex,
      });
    }

    // If destroy() was called while loading (e.g. component unmounted), immediately clean up
    if (this.isDestroyed) {
      await loadingTask.destroy().catch(() => {});
      this.loadingTask = null;
      throw new BookLoadError({
        code: 'UNKNOWN_ERROR',
        stage: 'load_document',
        format: 'pdf',
        message: 'PDF loading was cancelled because the reader closed',
        recoverable: true,
        diagnostics: fileInfo,
      });
    }

    if (loadedDoc.numPages <= 0) {
      await loadingTask.destroy().catch(() => {});
      this.loadingTask = null;
      throw new BookLoadError({
        code: 'PDF_EMPTY_DOCUMENT',
        stage: 'load_document',
        format: 'pdf',
        message: 'PDF document contains 0 pages',
        recoverable: false,
        diagnostics: {
          ...fileInfo,
          magicBytesHex,
        },
      });
    }

    this.pdfDocument = loadedDoc;

    const metadata = await this.extractMetadata();
    const outline = parseOutline ? await this.parseOutline() : [];
    const cover = extractCover ? await this.extractCover() : undefined;

    return {
      metadata,
      outline,
      pageCount: loadedDoc.numPages,
      cover,
      file,
    };
  }

  private async extractMetadata(): Promise<PdfMetadata> {
    if (!this.pdfDocument) {
      throw new Error('PDF not loaded');
    }

    try {
      const meta = await this.pdfDocument.getMetadata();
      const info = (meta.info ?? {}) as PdfInfo;

      return {
        title: (info.Title && String(info.Title).trim()) || 'Unknown Title',
        author: (info.Author && String(info.Author).trim()) || 'Unknown Author',
        subject: info.Subject ? String(info.Subject).trim() || undefined : undefined,
        keywords: info.Keywords ? String(info.Keywords).trim() || undefined : undefined,
        creator: info.Creator ? String(info.Creator).trim() || undefined : undefined,
        producer: info.Producer ? String(info.Producer).trim() || undefined : undefined,
        creationDate: info.CreationDate ? this.parsePdfDate(String(info.CreationDate)) : undefined,
        modificationDate: info.ModDate ? this.parsePdfDate(String(info.ModDate)) : undefined,
        pageCount: this.pdfDocument.numPages,
      };
    } catch (error) {
      console.warn('[PdfParser] Failed to extract metadata, using defaults:', error);
      return {
        title: 'Unknown Title',
        author: 'Unknown Author',
        pageCount: this.pdfDocument.numPages,
      };
    }
  }

  private parsePdfDate(dateStr: string): Date | undefined {
    try {
      if (dateStr.startsWith('D:')) {
        const year = parseInt(dateStr.substring(2, 6), 10);
        const month = parseInt(dateStr.substring(6, 8) || '1', 10) - 1;
        const day = parseInt(dateStr.substring(8, 10) || '1', 10);
        const hour = parseInt(dateStr.substring(10, 12) || '0', 10);
        const minute = parseInt(dateStr.substring(12, 14) || '0', 10);
        const second = parseInt(dateStr.substring(14, 16) || '0', 10);
        const date = new Date(year, month, day, hour, minute, second);
        return Number.isNaN(date.getTime()) ? undefined : date;
      }
      const date = new Date(dateStr);
      return Number.isNaN(date.getTime()) ? undefined : date;
    } catch {
      return undefined;
    }
  }

  private async parseOutline(): Promise<PdfOutlineItem[]> {
    if (!this.pdfDocument) return [];

    try {
      const outline = await this.pdfDocument.getOutline();
      if (!outline || outline.length === 0) return [];
      return await this.processOutlineItems(outline);
    } catch (error) {
      console.warn('[PdfParser] Failed to parse outline:', error);
      return [];
    }
  }

  private async resolveDestinationPage(dest: unknown): Promise<number> {
    if (!this.pdfDocument || !dest) return 1;

    try {
      let explicitDest: unknown[] | null = null;
      if (typeof dest === 'string') {
        explicitDest = (await this.pdfDocument.getDestination(dest)) as unknown[] | null;
      } else if (Array.isArray(dest)) {
        explicitDest = dest;
      }

      if (!explicitDest || explicitDest.length === 0) {
        return 1;
      }

      const ref = explicitDest[0];
      if (typeof ref === 'number') {
        return Math.max(1, Math.min(ref + 1, this.pdfDocument.numPages));
      }

      if (ref && typeof ref === 'object') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pageIndex = await this.pdfDocument.getPageIndex(ref as any);
        return Math.max(1, Math.min(pageIndex + 1, this.pdfDocument.numPages));
      }
    } catch {
      // Fallback to page 1 if outline destination cannot be resolved
    }

    return 1;
  }

  private async processOutlineItems(items: unknown[]): Promise<PdfOutlineItem[]> {
    if (!this.pdfDocument) return [];

    const result: PdfOutlineItem[] = [];

    for (const item of items) {
      const outlineItem = item as {
        title?: string;
        dest?: string | unknown[] | null;
        items?: unknown[];
      };

      const pageNumber = await this.resolveDestinationPage(outlineItem.dest);

      result.push({
        title: outlineItem.title?.trim() || 'Untitled',
        pageNumber,
        dest: outlineItem.dest ?? undefined,
        items: outlineItem.items?.length
          ? await this.processOutlineItems(outlineItem.items)
          : [],
      });
    }

    return result;
  }

  private async extractCover(): Promise<string | undefined> {
    if (!this.pdfDocument) return undefined;

    let page: PDFPageProxy | null = null;
    const canvas = document.createElement('canvas');

    try {
      page = await this.pdfDocument.getPage(1);
      const baseViewport = page.getViewport({ scale: 1.0 });
      // Target a crisp ~300px wide thumbnail regardless of raw PDF page dimensions
      const targetScale = Math.min(1.0, Math.max(0.2, 300 / Math.max(baseViewport.width, 1)));
      const viewport = page.getViewport({ scale: targetScale });

      const context = canvas.getContext('2d');
      if (!context) return undefined;

      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));

      const renderTask = page.render({
        canvasContext: context,
        canvas,
        viewport,
      });

      await renderTask.promise;

      return await new Promise<string | undefined>((resolve) => {
        canvas.toBlob(
          (blob) => {
            if (!blob) {
              resolve(undefined);
              return;
            }
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = () => resolve(undefined);
            reader.readAsDataURL(blob);
          },
          'image/jpeg',
          0.85
        );
      });
    } catch (error) {
      console.warn('[PdfParser] Failed to extract cover:', error);
      return undefined;
    } finally {
      page?.cleanup();
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  async getPage(pageNumber: number): Promise<PDFPageProxy | null> {
    if (!this.pdfDocument || this.isDestroyed) {
      return null;
    }

    if (pageNumber < 1 || pageNumber > this.pdfDocument.numPages) {
      return null;
    }

    return this.pdfDocument.getPage(pageNumber);
  }

  async validate(file: File | Blob): Promise<{ valid: boolean; error?: string; errorObj?: BookLoadError }> {
    const validator = new PdfParser();
    try {
      await validator.load(file, { extractCover: false, parseOutline: false });
      return { valid: true };
    } catch (error) {
      const normalized = normalizeBookError(error, {
        code: 'PDF_CORRUPTED',
        stage: 'validate',
        format: 'pdf',
      });
      return {
        valid: false,
        error: normalized.message,
        errorObj: normalized,
      };
    } finally {
      await validator.destroy();
    }
  }

  getDocument(): PDFDocumentProxy | null {
    return this.pdfDocument;
  }

  async destroy(): Promise<void> {
    this.isDestroyed = true;
    const doc = this.pdfDocument;
    const task = this.loadingTask;
    this.pdfDocument = null;
    this.loadingTask = null;

    if (task) {
      try {
        await task.destroy();
      } catch {
        // Ignore teardown errors if worker was already terminated
      }
    } else if (doc) {
      try {
        await doc.cleanup();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

export function createPdfParser(): PdfParser {
  return new PdfParser();
}

export const pdfParser = new PdfParser();
