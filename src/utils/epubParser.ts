import JSZip from 'jszip';
import type { BookMetadata, Chapter, ParsedEpub, ParsedChapter, EpubImage } from '../types';
import { BookLoadError, normalizeBookError } from './bookErrors';

interface ManifestItem {
  id: string;
  href: string;
  resolvedPath: string;
  mediaType: string;
  properties: string[];
}

interface ZipPathIndex {
  exact: Map<string, JSZip.JSZipObject>;
  normalized: Map<string, JSZip.JSZipObject>;
  lowercase: Map<string, JSZip.JSZipObject>;
}

const FONT_OBFUSCATION_ALGORITHMS = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#RC',
]);

const EXTERNAL_URL_RE = /^(?:https?:|mailto:|ftp:|tel:|data:|javascript:|blob:)/i;

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Normalize a ZIP-internal path: convert backslashes, collapse `.` and `..`,
 * and strip leading slashes.
 */
export function normalizeZipPath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = cleaned.split('/');
  const resolved: string[] = [];

  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }

  return resolved.join('/');
}

/**
 * Resolve a relative href against a base file path (e.g. OPF, NCX, Nav, or chapter file).
 * Preserves fragment (`#anchor`) when `keepFragment` is true.
 */
export function resolveEpubPath(
  baseFilePath: string,
  rawHref: string,
  options: { keepFragment?: boolean } = {}
): string {
  const trimmed = rawHref.trim();
  if (!trimmed) return '';

  const hashIdx = trimmed.indexOf('#');
  const pathWithQuery = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';

  const queryIdx = pathWithQuery.indexOf('?');
  const pathPart = queryIdx >= 0 ? pathWithQuery.slice(0, queryIdx) : pathWithQuery;

  if (!pathPart) {
    return options.keepFragment ? fragment : '';
  }

  const decodedPath = safeDecodeURIComponent(pathPart);

  let combined: string;
  if (decodedPath.startsWith('/')) {
    combined = decodedPath.slice(1);
  } else {
    const normalizedBase = normalizeZipPath(baseFilePath);
    const lastSlash = normalizedBase.lastIndexOf('/');
    const baseDir = lastSlash >= 0 ? normalizedBase.slice(0, lastSlash + 1) : '';
    combined = baseDir + decodedPath;
  }

  const normalized = normalizeZipPath(combined);
  return options.keepFragment && fragment ? `${normalized}${fragment}` : normalized;
}

function guessMimeType(path: string, fallback = 'image/jpeg'): string {
  const clean = path.split(/[?#]/)[0];
  const ext = clean.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXTENSION[ext] ?? fallback;
}

function getCleanLocalName(el: Element): string {
  const raw = (el.localName || el.nodeName).toLowerCase();
  const colonIdx = raw.indexOf(':');
  return colonIdx >= 0 ? raw.slice(colonIdx + 1) : raw;
}

function getElementsByLocalName(root: Document | Element, localName: string): Element[] {
  const lower = localName.toLowerCase();
  const result: Element[] = [];
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    if (getCleanLocalName(el) === lower) {
      result.push(el);
    }
  }
  return result;
}

function getDirectChildrenByLocalName(parent: Element, localName: string): Element[] {
  const lower = localName.toLowerCase();
  const result: Element[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    if (getCleanLocalName(child) === lower) {
      result.push(child);
    }
  }
  return result;
}

function hasXmlParserError(doc: Document): boolean {
  if (doc.getElementsByTagName('parsererror').length > 0) {
    return true;
  }
  const byNs = doc.getElementsByTagNameNS('*', 'parsererror');
  return byNs.length > 0;
}

function detectEncodingFromBytes(bytes: Uint8Array): string {
  // Check BOM first
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return 'utf-8';
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return 'utf-16le';
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return 'utf-16be';
  }

  // Inspect ASCII header for XML encoding or HTML meta charset
  const sampleLen = Math.min(bytes.length, 1024);
  let asciiHeader = '';
  for (let i = 0; i < sampleLen; i++) {
    const byte = bytes[i];
    if (byte >= 0x20 && byte <= 0x7e) {
      asciiHeader += String.fromCharCode(byte);
    } else if (byte === 0x0a || byte === 0x0d || byte === 0x09) {
      asciiHeader += ' ';
    }
  }

  const xmlEncodingMatch = asciiHeader.match(/<\?xml[^>]*encoding=["']([^"']+)["']/i);
  if (xmlEncodingMatch?.[1]) {
    return xmlEncodingMatch[1].trim().toLowerCase();
  }

  const metaCharsetMatch = asciiHeader.match(/charset=["']?\s*([a-zA-Z0-9._-]+)/i);
  if (metaCharsetMatch?.[1]) {
    return metaCharsetMatch[1].trim().toLowerCase();
  }

  return 'utf-8';
}

function decodeTextBytes(bytes: Uint8Array): string {
  const encoding = detectEncodingFromBytes(bytes);
  try {
    const decoder = new TextDecoder(encoding, { fatal: false });
    return decoder.decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    const fallback = new TextDecoder('utf-8', { fatal: false });
    return fallback.decode(bytes).replace(/^\uFEFF/, '');
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob as data URL'));
    reader.readAsDataURL(blob);
  });
}

function toHexHeader(bytes: Uint8Array): string {
  return Array.from(bytes.slice(0, 16))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}

/**
 * Convert a parsed XML/XHTML or HTML body element into an HTML5-serialized string.
 * Importing into an HTMLDocument guarantees non-void elements like `<a id="p1"/>` or
 * `<div/>` are serialized as `<a id="p1"></a>` / `<div></div>` rather than XML
 * self-closing tags that break HTML5 rendering via dangerouslySetInnerHTML.
 */
function serializeBodyAsHtml(body: Element): string {
  const htmlDoc = document.implementation.createHTMLDocument('');
  const importedBody = htmlDoc.importNode(body, true);
  return importedBody.innerHTML;
}

export class EpubParser {
  private zip: JSZip | null = null;
  private zipIndex: ZipPathIndex = {
    exact: new Map(),
    normalized: new Map(),
    lowercase: new Map(),
  };
  private opfPath = '';
  private opfContent: Document | null = null;
  private manifest: Map<string, ManifestItem> = new Map();
  private manifestByPath: Map<string, ManifestItem> = new Map();
  private spine: string[] = [];
  private spineTocAttr: string | null = null;
  private images: Map<string, EpubImage> = new Map();
  private imageIdByPath: Map<string, string> = new Map();
  private warnings: string[] = [];

  private reset(): void {
    this.zip = null;
    this.zipIndex = {
      exact: new Map(),
      normalized: new Map(),
      lowercase: new Map(),
    };
    this.opfPath = '';
    this.opfContent = null;
    this.manifest = new Map();
    this.manifestByPath = new Map();
    this.spine = [];
    this.spineTocAttr = null;
    this.images = new Map();
    this.imageIdByPath = new Map();
    this.warnings = [];
  }

  /**
   * Parse an EPUB file in complete isolation so concurrent loads never share mutable state.
   */
  async load(file: File | Blob): Promise<ParsedEpub & { images: EpubImage[] }> {
    const worker = new EpubParser();
    return worker.parse(file);
  }

  private async parse(file: File | Blob): Promise<ParsedEpub & { images: EpubImage[] }> {
    this.reset();

    if (!file) {
      throw new BookLoadError({
        code: 'FILE_MISSING',
        stage: 'file_read',
        format: 'epub',
        message: 'EPUB file blob is missing',
        recoverable: false,
      });
    }

    const fileName = file instanceof File ? file.name : undefined;
    const baseDiagnostics = {
      format: 'epub' as const,
      fileName,
      fileSize: file.size,
      mimeType: file.type || undefined,
    };

    if (file.size === 0) {
      throw new BookLoadError({
        code: 'FILE_EMPTY',
        stage: 'file_read',
        format: 'epub',
        message: 'EPUB file is empty (0 bytes)',
        recoverable: false,
        diagnostics: baseDiagnostics,
      });
    }

    let fileBuffer: ArrayBuffer;
    let magicBytesHex: string | undefined;
    try {
      fileBuffer = await file.arrayBuffer();
      magicBytesHex = toHexHeader(new Uint8Array(fileBuffer, 0, Math.min(fileBuffer.byteLength, 16)));
    } catch (error) {
      throw new BookLoadError({
        code: 'FILE_READ_ERROR',
        stage: 'file_read',
        format: 'epub',
        message: `Failed to read EPUB file bytes: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
        recoverable: true,
        diagnostics: baseDiagnostics,
      });
    }

    try {
      this.zip = await JSZip.loadAsync(fileBuffer);
    } catch (error) {
      throw new BookLoadError({
        code: 'EPUB_INVALID_ZIP',
        stage: 'unzip',
        format: 'epub',
        message: `Failed to unzip EPUB archive: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
        recoverable: false,
        diagnostics: {
          ...baseDiagnostics,
          magicBytesHex,
        },
      });
    }

    this.buildZipIndex();

    try {
      await this.checkDrmEncryption();
      await this.findOpfPath();
      await this.parseOpf();

      const metadata = this.extractMetadata();
      const cover = await this.extractCover();
      const tableOfContents = await this.parseTableOfContents();
      const tocTitleByPath = this.buildTocTitleMap(tableOfContents);
      const chapters = await this.parseChapters(tocTitleByPath);

      if (chapters.length === 0) {
        throw new BookLoadError({
          code: 'EPUB_NO_READABLE_CHAPTERS',
          stage: 'parse_chapters',
          format: 'epub',
          message: 'No readable chapters could be extracted from this EPUB',
          recoverable: false,
          diagnostics: {
            ...baseDiagnostics,
            magicBytesHex,
            warnings: [...this.warnings],
            extra: {
              opfPath: this.opfPath,
              manifestCount: this.manifest.size,
              spineCount: this.spine.length,
            },
          },
        });
      }

      if (this.warnings.length > 0) {
        console.warn('[EpubParser] Parsed with warnings:', this.warnings);
      }

      return {
        metadata,
        cover,
        tableOfContents,
        chapters,
        images: Array.from(this.images.values()),
        warnings: this.warnings.length > 0 ? [...this.warnings] : undefined,
      };
    } catch (error) {
      throw normalizeBookError(error, {
        code: 'EPUB_PARSE_ERROR',
        stage: 'parse_chapters',
        format: 'epub',
        diagnostics: {
          ...baseDiagnostics,
          magicBytesHex,
          warnings: this.warnings.length > 0 ? [...this.warnings] : undefined,
        },
      });
    }
  }

  private buildZipIndex(): void {
    if (!this.zip) return;

    this.zip.forEach((relativePath, zipEntry) => {
      if (zipEntry.dir) return;
      this.zipIndex.exact.set(relativePath, zipEntry);

      const normalized = normalizeZipPath(relativePath);
      if (!this.zipIndex.normalized.has(normalized)) {
        this.zipIndex.normalized.set(normalized, zipEntry);
      }

      const decoded = normalizeZipPath(safeDecodeURIComponent(relativePath));
      if (!this.zipIndex.normalized.has(decoded)) {
        this.zipIndex.normalized.set(decoded, zipEntry);
      }

      const lower = normalized.toLowerCase();
      if (!this.zipIndex.lowercase.has(lower)) {
        this.zipIndex.lowercase.set(lower, zipEntry);
      }

      const decodedLower = decoded.toLowerCase();
      if (!this.zipIndex.lowercase.has(decodedLower)) {
        this.zipIndex.lowercase.set(decodedLower, zipEntry);
      }
    });
  }

  private findZipFile(targetPath: string): JSZip.JSZipObject | null {
    if (!targetPath) return null;

    const exact = this.zipIndex.exact.get(targetPath);
    if (exact) return exact;

    const normalized = normalizeZipPath(targetPath);
    const byNorm = this.zipIndex.normalized.get(normalized);
    if (byNorm) return byNorm;

    const decoded = normalizeZipPath(safeDecodeURIComponent(targetPath));
    const byDecoded = this.zipIndex.normalized.get(decoded);
    if (byDecoded) return byDecoded;

    const byLower =
      this.zipIndex.lowercase.get(normalized.toLowerCase()) ??
      this.zipIndex.lowercase.get(decoded.toLowerCase());
    return byLower ?? null;
  }

  private async readZipText(zipFile: JSZip.JSZipObject): Promise<string> {
    const bytes = await zipFile.async('uint8array');
    return decodeTextBytes(bytes);
  }

  private async checkDrmEncryption(): Promise<void> {
    const encryptionFile = this.findZipFile('META-INF/encryption.xml');
    if (!encryptionFile) return;

    try {
      const content = await this.readZipText(encryptionFile);
      const parser = new DOMParser();
      const doc = parser.parseFromString(content, 'application/xml');
      if (hasXmlParserError(doc)) return;

      const encryptedNodes = getElementsByLocalName(doc, 'EncryptedData');
      const drmProtectedUris: string[] = [];

      for (const node of encryptedNodes) {
        const methodEl = getElementsByLocalName(node, 'EncryptionMethod')[0];
        const algorithm = methodEl?.getAttribute('Algorithm')?.trim() ?? '';
        if (FONT_OBFUSCATION_ALGORITHMS.has(algorithm)) {
          continue;
        }

        const cipherRef = getElementsByLocalName(node, 'CipherReference')[0];
        const uri = cipherRef?.getAttribute('URI')?.trim() ?? 'unknown';
        // Ignore font files even if using custom obfuscation
        if (/\.(ttf|otf|woff|woff2)$/i.test(uri)) {
          continue;
        }
        drmProtectedUris.push(uri);
      }

      if (drmProtectedUris.length > 0) {
        throw new BookLoadError({
          code: 'EPUB_DRM_ENCRYPTED',
          stage: 'validate',
          format: 'epub',
          message: `EPUB contains DRM-encrypted content (${drmProtectedUris.length} encrypted resources)`,
          recoverable: false,
          diagnostics: {
            extra: {
              encryptedSamples: drmProtectedUris.slice(0, 5),
              totalEncrypted: drmProtectedUris.length,
            },
          },
        });
      }
    } catch (error) {
      if (error instanceof BookLoadError) {
        throw error;
      }
      this.warnings.push(`Failed to inspect META-INF/encryption.xml: ${String(error)}`);
    }
  }

  private findFallbackOpfPath(): string | null {
    for (const [path] of this.zipIndex.normalized) {
      if (path.toLowerCase().endsWith('.opf')) {
        return path;
      }
    }
    return null;
  }

  private async findOpfPath(): Promise<void> {
    const containerFile = this.findZipFile('META-INF/container.xml');
    if (!containerFile) {
      const fallbackOpf = this.findFallbackOpfPath();
      if (fallbackOpf) {
        this.warnings.push(`META-INF/container.xml missing; falling back to discovered OPF: ${fallbackOpf}`);
        this.opfPath = fallbackOpf;
        return;
      }

      throw new BookLoadError({
        code: 'EPUB_MISSING_CONTAINER',
        stage: 'parse_container',
        format: 'epub',
        message: 'Invalid EPUB: META-INF/container.xml not found and no .opf package discovered',
        recoverable: false,
      });
    }

    const content = await this.readZipText(containerFile);
    const parser = new DOMParser();
    let doc = parser.parseFromString(content, 'application/xml');
    if (hasXmlParserError(doc)) {
      this.warnings.push('container.xml had XML syntax issues; retrying with HTML parser');
      doc = parser.parseFromString(content, 'text/html');
    }

    const rootfiles = getElementsByLocalName(doc, 'rootfile');
    const primaryRootfile =
      rootfiles.find(
        (el) => el.getAttribute('media-type')?.toLowerCase() === 'application/oebps-package+xml'
      ) ?? rootfiles.find((el) => Boolean(el.getAttribute('full-path')));

    const rawOpfPath = primaryRootfile?.getAttribute('full-path')?.trim();
    if (!rawOpfPath) {
      const fallbackOpf = this.findFallbackOpfPath();
      if (fallbackOpf) {
        this.warnings.push(`rootfile full-path missing in container.xml; using discovered OPF: ${fallbackOpf}`);
        this.opfPath = fallbackOpf;
        return;
      }

      throw new BookLoadError({
        code: 'EPUB_INVALID_CONTAINER',
        stage: 'parse_container',
        format: 'epub',
        message: 'Invalid EPUB: rootfile full-path not found in META-INF/container.xml',
        recoverable: false,
      });
    }

    this.opfPath = normalizeZipPath(safeDecodeURIComponent(rawOpfPath));
  }

  private async parseOpf(): Promise<void> {
    if (!this.opfPath) {
      throw new BookLoadError({
        code: 'EPUB_MISSING_OPF',
        stage: 'parse_opf',
        format: 'epub',
        message: 'OPF path is empty',
        recoverable: false,
      });
    }

    let opfFile = this.findZipFile(this.opfPath);
    if (!opfFile) {
      const fallbackOpf = this.findFallbackOpfPath();
      if (fallbackOpf) {
        this.warnings.push(`OPF not found at ${this.opfPath}; falling back to ${fallbackOpf}`);
        this.opfPath = fallbackOpf;
        opfFile = this.findZipFile(fallbackOpf);
      }
    }

    if (!opfFile) {
      throw new BookLoadError({
        code: 'EPUB_MISSING_OPF',
        stage: 'parse_opf',
        format: 'epub',
        message: `OPF package file not found in archive: ${this.opfPath}`,
        recoverable: false,
        diagnostics: {
          extra: { opfPath: this.opfPath },
        },
      });
    }

    const content = await this.readZipText(opfFile);
    const parser = new DOMParser();
    let doc = parser.parseFromString(content, 'application/xml');
    if (hasXmlParserError(doc)) {
      this.warnings.push(`OPF (${this.opfPath}) had XML syntax issues; retrying with HTML parser`);
      doc = parser.parseFromString(content, 'text/html');
    }

    this.opfContent = doc;

    // Parse manifest
    const manifestEl = getElementsByLocalName(doc, 'manifest')[0];
    const manifestItems = manifestEl
      ? getElementsByLocalName(manifestEl, 'item')
      : getElementsByLocalName(doc, 'item');

    for (const item of manifestItems) {
      const id = item.getAttribute('id')?.trim();
      const href = item.getAttribute('href')?.trim();
      if (!id || !href) continue;

      const mediaType = item.getAttribute('media-type')?.trim().toLowerCase() ?? '';
      const properties = (item.getAttribute('properties') ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const resolvedPath = resolveEpubPath(this.opfPath, href);

      const manifestEntry: ManifestItem = {
        id,
        href,
        resolvedPath,
        mediaType,
        properties,
      };

      this.manifest.set(id, manifestEntry);
      if (resolvedPath) {
        this.manifestByPath.set(resolvedPath, manifestEntry);
        this.manifestByPath.set(resolvedPath.toLowerCase(), manifestEntry);
      }
    }

    // Parse spine
    const spineEl = getElementsByLocalName(doc, 'spine')[0];
    if (spineEl) {
      this.spineTocAttr = spineEl.getAttribute('toc')?.trim() || null;
      const spineItems = getElementsByLocalName(spineEl, 'itemref');
      for (const item of spineItems) {
        const idref = item.getAttribute('idref')?.trim();
        if (idref) {
          this.spine.push(idref);
        }
      }
    }

    if (this.manifest.size === 0 && this.spine.length === 0) {
      throw new BookLoadError({
        code: 'EPUB_INVALID_OPF',
        stage: 'parse_opf',
        format: 'epub',
        message: `OPF package (${this.opfPath}) contains neither manifest items nor spine entries`,
        recoverable: false,
        diagnostics: {
          extra: { opfPath: this.opfPath },
        },
      });
    }
  }

  private extractMetadata(): BookMetadata {
    if (!this.opfContent) {
      return { title: 'Unknown Title', author: 'Unknown Author' };
    }

    const metadataRoot = getElementsByLocalName(this.opfContent, 'metadata')[0] ?? this.opfContent;

    const getFirstText = (localName: string): string | undefined => {
      const elements = getElementsByLocalName(metadataRoot, localName);
      for (const el of elements) {
        const text = el.textContent?.trim();
        if (text) return text;
      }
      return undefined;
    };

    const creators = getElementsByLocalName(metadataRoot, 'creator')
      .map((el) => el.textContent?.trim())
      .filter((value): value is string => Boolean(value));

    return {
      title: getFirstText('title') || 'Unknown Title',
      author: creators.length > 0 ? creators.join(', ') : 'Unknown Author',
      description: getFirstText('description'),
      language: getFirstText('language'),
      publisher: getFirstText('publisher'),
      publicationDate: getFirstText('date'),
      identifier: getFirstText('identifier'),
    };
  }

  private async extractCover(): Promise<string | undefined> {
    if (!this.opfContent) return undefined;

    try {
      let coverManifestItem: ManifestItem | undefined;

      // 1. EPUB3 properties="cover-image"
      for (const entry of this.manifest.values()) {
        if (entry.properties.includes('cover-image')) {
          coverManifestItem = entry;
          break;
        }
      }

      // 2. EPUB2 <meta name="cover" content="...">
      if (!coverManifestItem) {
        const metas = getElementsByLocalName(this.opfContent, 'meta');
        const coverMeta = metas.find((m) => m.getAttribute('name')?.toLowerCase() === 'cover');
        const coverContent = coverMeta?.getAttribute('content')?.trim();

        if (coverContent) {
          coverManifestItem = this.manifest.get(coverContent);
          if (!coverManifestItem) {
            const resolvedCover = resolveEpubPath(this.opfPath, coverContent);
            coverManifestItem =
              this.manifestByPath.get(resolvedCover) ??
              this.manifestByPath.get(resolvedCover.toLowerCase());
          }
        }
      }

      // 3. Fallback: manifest image item with "cover" in id or href
      if (!coverManifestItem) {
        for (const entry of this.manifest.values()) {
          if (
            entry.mediaType.startsWith('image/') &&
            (entry.id.toLowerCase().includes('cover') || entry.href.toLowerCase().includes('cover'))
          ) {
            coverManifestItem = entry;
            break;
          }
        }
      }

      // 4. Fallback: <guide><reference type="cover" href="..."/></guide>
      if (!coverManifestItem) {
        const references = getElementsByLocalName(this.opfContent, 'reference');
        const coverRef = references.find((ref) => ref.getAttribute('type')?.toLowerCase() === 'cover');
        const coverHref = coverRef?.getAttribute('href')?.trim();
        if (coverHref) {
          const resolvedGuidePath = resolveEpubPath(this.opfPath, coverHref);
          const guideItem =
            this.manifestByPath.get(resolvedGuidePath) ??
            this.manifestByPath.get(resolvedGuidePath.toLowerCase());

          if (guideItem?.mediaType.startsWith('image/')) {
            coverManifestItem = guideItem;
          } else {
            const coverDocFile = this.findZipFile(resolvedGuidePath);
            if (coverDocFile) {
              const html = await this.readZipText(coverDocFile);
              const coverImgPath = this.extractFirstImagePathFromDocument(html, resolvedGuidePath);
              if (coverImgPath) {
                const imgZipFile = this.findZipFile(coverImgPath);
                if (imgZipFile) {
                  const buf = await imgZipFile.async('arraybuffer');
                  const mime =
                    this.manifestByPath.get(coverImgPath)?.mediaType || guessMimeType(coverImgPath);
                  return await blobToDataUrl(new Blob([buf], { type: mime }));
                }
              }
            }
          }
        }
      }

      if (coverManifestItem) {
        const coverFile = this.findZipFile(coverManifestItem.resolvedPath);
        if (coverFile) {
          const buf = await coverFile.async('arraybuffer');
          const mime =
            coverManifestItem.mediaType.startsWith('image/')
              ? coverManifestItem.mediaType
              : guessMimeType(coverManifestItem.resolvedPath);
          return await blobToDataUrl(new Blob([buf], { type: mime }));
        }
      }
    } catch (error) {
      this.warnings.push(`Failed to extract cover image: ${String(error)}`);
    }

    return undefined;
  }

  private extractFirstImagePathFromDocument(content: string, docPath: string): string | null {
    const doc = this.parseDocumentContent(content, docPath);
    const img = doc.querySelector('img[src]');
    if (img) {
      const src = img.getAttribute('src')?.trim();
      if (src && !EXTERNAL_URL_RE.test(src)) {
        return resolveEpubPath(docPath, src);
      }
    }

    const svgImages = getElementsByLocalName(doc, 'image');
    for (const svgImg of svgImages) {
      const href =
        svgImg.getAttribute('href') ??
        svgImg.getAttribute('xlink:href') ??
        svgImg.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (href && !EXTERNAL_URL_RE.test(href.trim())) {
        return resolveEpubPath(docPath, href);
      }
    }

    return null;
  }

  private async parseTableOfContents(): Promise<Chapter[]> {
    if (!this.opfContent) return [];

    // Locate EPUB3 nav item (prioritize explicit properties="nav")
    let navItem: ManifestItem | undefined;
    let fallbackNavItem: ManifestItem | undefined;
    let ncxItem: ManifestItem | undefined;

    if (this.spineTocAttr) {
      const tocFromSpine = this.manifest.get(this.spineTocAttr);
      if (tocFromSpine) {
        ncxItem = tocFromSpine;
      }
    }

    for (const entry of this.manifest.values()) {
      if (!ncxItem && entry.mediaType === 'application/x-dtbncx+xml') {
        ncxItem = entry;
      }
      if (entry.properties.includes('nav')) {
        navItem = entry;
      } else if (
        !fallbackNavItem &&
        (entry.mediaType === 'application/xhtml+xml' || entry.mediaType === 'text/html')
      ) {
        const lowerHref = entry.href.toLowerCase();
        if (lowerHref.includes('nav') || lowerHref.includes('toc')) {
          fallbackNavItem = entry;
        }
      }
    }

    // Prefer explicit EPUB3 nav document, then NCX, then heuristic nav
    const candidates: Array<{ type: 'nav' | 'ncx'; item: ManifestItem }> = [];
    if (navItem) candidates.push({ type: 'nav', item: navItem });
    if (ncxItem) candidates.push({ type: 'ncx', item: ncxItem });
    if (!navItem && fallbackNavItem) candidates.push({ type: 'nav', item: fallbackNavItem });

    for (const candidate of candidates) {
      try {
        const toc =
          candidate.type === 'nav'
            ? await this.parseNavDocument(candidate.item)
            : await this.parseNcx(candidate.item);
        if (toc.length > 0) {
          return toc;
        }
      } catch (error) {
        this.warnings.push(
          `Failed to parse ${candidate.type.toUpperCase()} TOC (${candidate.item.resolvedPath}): ${String(error)}`
        );
      }
    }

    return this.createTocFromSpine();
  }

  private async parseNcx(ncxEntry: ManifestItem): Promise<Chapter[]> {
    const ncxFile = this.findZipFile(ncxEntry.resolvedPath);
    if (!ncxFile) return [];

    const content = await this.readZipText(ncxFile);
    const parser = new DOMParser();
    let doc = parser.parseFromString(content, 'application/xml');
    if (hasXmlParserError(doc)) {
      this.warnings.push(`NCX (${ncxEntry.resolvedPath}) had XML syntax issues; retrying with HTML parser`);
      doc = parser.parseFromString(content, 'text/html');
    }

    const navMap = getElementsByLocalName(doc, 'navMap')[0];
    if (!navMap) return [];

    const usedIds = new Set<string>();
    const makeUniqueId = (rawId: string, fallback: string): string => {
      const base = rawId.trim() || fallback;
      let candidate = base;
      let suffix = 1;
      while (usedIds.has(candidate)) {
        candidate = `${base}-${suffix++}`;
      }
      usedIds.add(candidate);
      return candidate;
    };

    let counter = 0;
    const parseNavPoint = (elem: Element, level: number): Chapter => {
      const rawId = elem.getAttribute('id') || '';
      const id = makeUniqueId(rawId, `ncx-${level}-${counter++}`);

      const contentElem = getDirectChildrenByLocalName(elem, 'content')[0] ??
        getElementsByLocalName(elem, 'content')[0];
      const rawSrc = contentElem?.getAttribute('src')?.trim() || '';
      const resolvedHref = rawSrc
        ? resolveEpubPath(ncxEntry.resolvedPath, rawSrc, { keepFragment: true })
        : '';

      const navLabel = getDirectChildrenByLocalName(elem, 'navLabel')[0] ??
        getElementsByLocalName(elem, 'navLabel')[0];
      const textElem = navLabel ? getElementsByLocalName(navLabel, 'text')[0] : undefined;
      const title = textElem?.textContent?.trim() || 'Untitled';

      const chapter: Chapter = {
        id,
        title,
        href: resolvedHref,
        level,
      };

      const childNavPoints = getDirectChildrenByLocalName(elem, 'navPoint');
      if (childNavPoints.length > 0) {
        chapter.children = childNavPoints.map((child) => parseNavPoint(child, level + 1));
      }

      return chapter;
    };

    const topLevelNavPoints = getDirectChildrenByLocalName(navMap, 'navPoint');
    return topLevelNavPoints.map((np) => parseNavPoint(np, 0));
  }

  private async parseNavDocument(navEntry: ManifestItem): Promise<Chapter[]> {
    const navFile = this.findZipFile(navEntry.resolvedPath);
    if (!navFile) return [];

    const content = await this.readZipText(navFile);
    const doc = this.parseDocumentContent(content, navEntry.resolvedPath);

    // Inspect <nav> elements safely without using invalid CSS selector `nav[epub:type="toc"]`
    const navElements = getElementsByLocalName(doc, 'nav');
    const tocNav =
      navElements.find((nav) => {
        const epubType =
          nav.getAttribute('epub:type') ??
          nav.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ??
          '';
        const role = nav.getAttribute('role') ?? '';
        const id = nav.getAttribute('id') ?? '';
        return (
          epubType.split(/\s+/).includes('toc') ||
          role.split(/\s+/).includes('doc-toc') ||
          id.toLowerCase() === 'toc'
        );
      }) ?? navElements[0];

    if (!tocNav) return [];

    let counter = 0;
    const parseList = (listElem: Element, level: number): Chapter[] => {
      const chapters: Chapter[] = [];
      const items = getDirectChildrenByLocalName(listElem, 'li');

      for (const item of items) {
        const directLink = getDirectChildrenByLocalName(item, 'a')[0];
        const directSpan = getDirectChildrenByLocalName(item, 'span')[0];
        const fallbackLink = directLink ?? item.querySelector('a');
        const subList =
          getDirectChildrenByLocalName(item, 'ol')[0] ??
          getDirectChildrenByLocalName(item, 'ul')[0];

        const rawHref = directLink?.getAttribute('href')?.trim() ??
          (!directSpan ? fallbackLink?.getAttribute('href')?.trim() : '') ??
          '';
        const title =
          directLink?.textContent?.trim() ||
          directSpan?.textContent?.trim() ||
          fallbackLink?.textContent?.trim() ||
          '';

        const children = subList ? parseList(subList, level + 1) : undefined;

        if (!title && (!children || children.length === 0)) {
          continue;
        }

        const resolvedHref = rawHref
          ? resolveEpubPath(navEntry.resolvedPath, rawHref, { keepFragment: true })
          : children?.[0]?.href || '';

        const chapter: Chapter = {
          id: `nav-${level}-${counter++}`,
          title: title || 'Untitled',
          href: resolvedHref,
          level,
        };

        if (children && children.length > 0) {
          chapter.children = children;
        }

        chapters.push(chapter);
      }

      return chapters;
    };

    const topList =
      getElementsByLocalName(tocNav, 'ol')[0] ?? getElementsByLocalName(tocNav, 'ul')[0];
    return topList ? parseList(topList, 0) : [];
  }

  private createTocFromSpine(): Chapter[] {
    return this.spine.map((idref, index) => {
      const entry = this.manifest.get(idref);
      return {
        id: idref,
        title: `Chapter ${index + 1}`,
        href: entry?.resolvedPath || '',
        level: 0,
      };
    });
  }

  private buildTocTitleMap(toc: Chapter[]): Map<string, string> {
    const titleMap = new Map<string, string>();
    const visit = (items: Chapter[]): void => {
      for (const item of items) {
        const filePath = item.href.split('#')[0];
        const sameAsFirstChild =
          Boolean(item.children?.length) && item.children![0].href === item.href;

        if (!sameAsFirstChild && filePath && item.title && !titleMap.has(filePath)) {
          titleMap.set(filePath, item.title);
          titleMap.set(filePath.toLowerCase(), item.title);
        }
        if (item.children?.length) {
          visit(item.children);
        }
        if (sameAsFirstChild && filePath && item.title && !titleMap.has(filePath)) {
          titleMap.set(filePath, item.title);
          titleMap.set(filePath.toLowerCase(), item.title);
        }
      }
    };
    visit(toc);
    return titleMap;
  }

  private parseDocumentContent(content: string, filePath: string): Document {
    const parser = new DOMParser();

    // Try XHTML first if content looks like XML/XHTML, then fall back cleanly to HTML5 on any error
    const looksLikeXml =
      content.trimStart().startsWith('<?xml') ||
      filePath.toLowerCase().endsWith('.xhtml') ||
      filePath.toLowerCase().endsWith('.xml');

    if (looksLikeXml) {
      const xhtmlDoc = parser.parseFromString(content, 'application/xhtml+xml');
      if (!hasXmlParserError(xhtmlDoc) && xhtmlDoc.querySelector('body')) {
        return xhtmlDoc;
      }
      this.warnings.push(
        `Chapter "${filePath}" had XHTML parse errors (e.g. HTML entities or unclosed tags); fell back to HTML parser`
      );
    }

    return parser.parseFromString(content, 'text/html');
  }

  private async registerImageFromZip(imagePath: string): Promise<string | null> {
    const existingId = this.imageIdByPath.get(imagePath) ?? this.imageIdByPath.get(imagePath.toLowerCase());
    if (existingId) {
      return existingId;
    }

    const imageFile = this.findZipFile(imagePath);
    if (!imageFile) {
      return null;
    }

    const manifestItem =
      this.manifestByPath.get(imagePath) ?? this.manifestByPath.get(imagePath.toLowerCase());
    const mimeType =
      manifestItem?.mediaType.startsWith('image/')
        ? manifestItem.mediaType
        : guessMimeType(imagePath);

    const arrayBuffer = await imageFile.async('arraybuffer');
    const blob = new Blob([arrayBuffer], { type: mimeType });
    const imageId = `img-${this.images.size}`;

    this.images.set(imageId, {
      id: imageId,
      path: imagePath,
      blob,
      mimeType,
    });
    this.imageIdByPath.set(imagePath, imageId);
    this.imageIdByPath.set(imagePath.toLowerCase(), imageId);

    return imageId;
  }

  private async parseChapters(tocTitleByPath: Map<string, string>): Promise<ParsedChapter[]> {
    const spineEntries: Array<{ id: string; entry: ManifestItem }> = [];

    for (const idref of this.spine) {
      const entry = this.manifest.get(idref);
      if (!entry) {
        this.warnings.push(`Spine itemref "${idref}" not found in manifest`);
        continue;
      }
      spineEntries.push({ id: idref, entry });
    }

    // Fallback: if spine is empty or invalid, collect readable XHTML/HTML documents from manifest
    if (spineEntries.length === 0) {
      this.warnings.push('Spine yielded no valid entries; falling back to manifest HTML documents');
      const htmlItems = Array.from(this.manifest.values()).filter(
        (item) =>
          item.mediaType === 'application/xhtml+xml' ||
          item.mediaType === 'text/html' ||
          /\.(xhtml|html|htm)$/i.test(item.href)
      );
      const nonNavItems = htmlItems.filter((item) => !item.properties.includes('nav'));
      const chosen = nonNavItems.length > 0 ? nonNavItems : htmlItems;
      for (const entry of chosen) {
        spineEntries.push({ id: entry.id, entry });
      }
    }

    const chapters: ParsedChapter[] = [];

    for (let i = 0; i < spineEntries.length; i++) {
      const { id: idref, entry } = spineEntries[i];
      const chapterPath = entry.resolvedPath;
      const chapterFile = this.findZipFile(chapterPath);

      if (!chapterFile) {
        this.warnings.push(`Chapter file missing in archive: ${chapterPath} (idref: ${idref})`);
        continue;
      }

      const content = await this.readZipText(chapterFile);
      const doc = this.parseDocumentContent(content, chapterPath);

      // Extract chapter title: prefer TOC title -> heading -> <title> -> fallback
      const tocTitle =
        tocTitleByPath.get(chapterPath) ?? tocTitleByPath.get(chapterPath.toLowerCase());
      const h1Text = doc.querySelector('h1')?.textContent?.trim();
      const h2Text = doc.querySelector('h2')?.textContent?.trim();
      const docTitleText = doc.querySelector('title')?.textContent?.trim();
      const meaningfulDocTitle =
        docTitleText &&
        !/^(unknown|untitled|cover|index)$/i.test(docTitleText) &&
        !docTitleText.endsWith('.xhtml') &&
        !docTitleText.endsWith('.html')
          ? docTitleText
          : undefined;

      const title = tocTitle || h1Text || h2Text || meaningfulDocTitle || `Chapter ${i + 1}`;

      const body = doc.querySelector('body');
      let chapterContent: string;

      if (body) {
        // Strip potentially unsafe or layout-polluting embedded tags
        const stripElements = body.querySelectorAll('script, style, link, meta, base, title');
        stripElements.forEach((el) => el.remove());

        // Process standard <img> tags
        const imgElements = Array.from(body.querySelectorAll('img'));
        for (const img of imgElements) {
          let rawSrc = img.getAttribute('src')?.trim() || '';
          if (!rawSrc) {
            const srcset = img.getAttribute('srcset')?.trim();
            if (srcset) {
              rawSrc = srcset.split(',')[0]?.trim().split(/\s+/)[0] || '';
            }
          }

          if (!rawSrc || EXTERNAL_URL_RE.test(rawSrc)) {
            continue;
          }

          const imagePath = resolveEpubPath(chapterPath, rawSrc);
          const imageId = await this.registerImageFromZip(imagePath);

          if (imageId) {
            img.setAttribute('data-epub-image', imageId);
            img.removeAttribute('src');
            img.removeAttribute('srcset');
            img.classList.add('epub-lazy-image');
          } else {
            this.warnings.push(
              `Image not found in EPUB: "${rawSrc}" (resolved: "${imagePath}") in chapter "${chapterPath}"`
            );
            img.setAttribute('data-epub-missing-image', imagePath);
            img.removeAttribute('src');
          }
        }

        // Process inline SVG <image href="..." / xlink:href="..."> tags (common for covers & figures)
        const svgImageElements = getElementsByLocalName(body, 'image');
        for (const svgImg of svgImageElements) {
          const rawHref = (
            svgImg.getAttribute('href') ??
            svgImg.getAttribute('xlink:href') ??
            svgImg.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ??
            ''
          ).trim();

          if (!rawHref || EXTERNAL_URL_RE.test(rawHref)) {
            continue;
          }

          const imagePath = resolveEpubPath(chapterPath, rawHref);
          const imageId = await this.registerImageFromZip(imagePath);

          if (imageId) {
            svgImg.setAttribute('data-epub-image', imageId);
            svgImg.removeAttribute('href');
            svgImg.removeAttribute('xlink:href');
            svgImg.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
          } else {
            this.warnings.push(
              `SVG image not found in EPUB: "${rawHref}" (resolved: "${imagePath}") in chapter "${chapterPath}"`
            );
          }
        }

        // Process links: normalize internal EPUB links relative to the current chapter
        const links = body.querySelectorAll('a[href]');
        links.forEach((link) => {
          const rawHref = link.getAttribute('href')?.trim();
          if (!rawHref) return;

          link.setAttribute('data-epub-link', 'true');
          link.removeAttribute('target');

          if (!EXTERNAL_URL_RE.test(rawHref)) {
            if (rawHref.startsWith('#')) {
              link.setAttribute('data-epub-href', rawHref);
            } else {
              const resolvedHref = resolveEpubPath(chapterPath, rawHref, { keepFragment: true });
              link.setAttribute('data-epub-href', resolvedHref);
            }
          }
        });

        // Clean truly empty spacing-only <p> and <div> elements without risking real content
        const candidateBlocks = body.querySelectorAll('p, div');
        candidateBlocks.forEach((el) => {
          if (el.childElementCount > 0) return;

          // Keep elements that have semantic/visual styling or role
          if (el.hasAttribute('style') || el.getAttribute('role') === 'separator') {
            return;
          }

          const textContent = el.textContent || '';
          const isOnlyWhitespace = /^[\s\u00A0\u200B\uFEFF]*$/.test(textContent);
          if (!isOnlyWhitespace) return;

          const hasAnchorId = Boolean(el.getAttribute('id') || el.getAttribute('name'));
          if (hasAnchorId) {
            el.classList.add('epub-anchor-target');
          } else {
            el.remove();
          }
        });

        // CRITICAL: serialize via HTMLDocument so XML self-closing tags like <a id="p1"/>
        // become valid HTML5 <a id="p1"></a> and never swallow subsequent chapter content
        chapterContent = serializeBodyAsHtml(body);
      } else {
        // Rare fragment chapter without <body>: parse safely as HTML body fragment
        const fallbackDoc = new DOMParser().parseFromString(content, 'text/html');
        fallbackDoc.body.querySelectorAll('script, style, link, meta, base, title').forEach((el) => el.remove());
        chapterContent = fallbackDoc.body.innerHTML;
      }

      chapters.push({
        id: idref,
        title,
        href: chapterPath,
        level: 0,
        content: chapterContent,
      });
    }

    return chapters;
  }

  async validate(file: File | Blob): Promise<{ valid: boolean; error?: string; errorObj?: BookLoadError }> {
    try {
      if (!file) {
        const err = new BookLoadError({
          code: 'FILE_MISSING',
          stage: 'validate',
          format: 'epub',
          message: 'EPUB file is missing',
        });
        return { valid: false, error: err.message, errorObj: err };
      }

      if (file.size === 0) {
        const err = new BookLoadError({
          code: 'FILE_EMPTY',
          stage: 'validate',
          format: 'epub',
          message: 'EPUB file is empty (0 bytes)',
        });
        return { valid: false, error: err.message, errorObj: err };
      }

      const worker = new EpubParser();
      let fileBuffer: ArrayBuffer;
      try {
        fileBuffer = await file.arrayBuffer();
      } catch (readErr) {
        const err = new BookLoadError({
          code: 'FILE_READ_ERROR',
          stage: 'file_read',
          format: 'epub',
          message: `Failed to read EPUB file bytes: ${readErr instanceof Error ? readErr.message : String(readErr)}`,
          cause: readErr,
        });
        return { valid: false, error: err.message, errorObj: err };
      }

      try {
        worker.zip = await JSZip.loadAsync(fileBuffer);
      } catch (zipErr) {
        const err = new BookLoadError({
          code: 'EPUB_INVALID_ZIP',
          stage: 'unzip',
          format: 'epub',
          message: `Invalid EPUB archive: ${zipErr instanceof Error ? zipErr.message : String(zipErr)}`,
          cause: zipErr,
        });
        return { valid: false, error: err.message, errorObj: err };
      }

      worker.buildZipIndex();
      await worker.checkDrmEncryption();
      await worker.findOpfPath();
      await worker.parseOpf();

      return { valid: true };
    } catch (error) {
      const normalized = normalizeBookError(error, {
        code: 'EPUB_PARSE_ERROR',
        stage: 'validate',
        format: 'epub',
      });
      return {
        valid: false,
        error: normalized.message,
        errorObj: normalized,
      };
    }
  }
}

export const epubParser = new EpubParser();
