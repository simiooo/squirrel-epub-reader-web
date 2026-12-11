import type { BookFormat } from '../types/pdf';

export interface FormatDetectionResult {
  format: BookFormat | null;
  detectedBy: 'magic' | 'metadata' | 'extension' | 'mime' | 'none';
  magicBytesHex: string;
  extensionFormat: BookFormat | null;
  mimeFormat: BookFormat | null;
  hasFormatMismatch: boolean;
}

const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

function toHexString(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  // PDF spec allows %PDF- header anywhere within the first 1024 bytes
  const limit = Math.min(bytes.length, 1024);
  for (let i = 0; i <= limit - PDF_SIGNATURE.length; i++) {
    let matched = true;
    for (let j = 0; j < PDF_SIGNATURE.length; j++) {
      if (bytes[i + j] !== PDF_SIGNATURE[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function hasZipMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  // Local file header PK\x03\x04, empty archive PK\x05\x06, or spanned archive PK\x07\x08
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

export function getFormatFromFileName(fileName?: string): BookFormat | null {
  if (!fileName) return null;
  const lower = fileName.toLowerCase().trim();
  if (lower.endsWith('.epub')) return 'epub';
  if (lower.endsWith('.pdf')) return 'pdf';
  return null;
}

export function getFormatFromMimeType(mimeType?: string): BookFormat | null {
  if (!mimeType) return null;
  const lower = mimeType.toLowerCase().trim();
  if (lower === 'application/pdf') return 'pdf';
  if (lower === 'application/epub+zip' || lower === 'application/epub') return 'epub';
  return null;
}

/**
 * Inspect file header bytes alongside filename, MIME type, and stored metadata
 * to reliably identify whether a Blob/File is an EPUB or PDF.
 */
export async function detectBookFormat(
  file: Blob,
  storedFormat?: BookFormat
): Promise<FormatDetectionResult> {
  const fileName = file instanceof File ? file.name : undefined;
  const extensionFormat = getFormatFromFileName(fileName);
  const mimeFormat = getFormatFromMimeType(file.type);

  const headerSlice = file.slice(0, 1024);
  const headerBytes = new Uint8Array(await headerSlice.arrayBuffer());
  const magicBytesHex = toHexString(headerBytes.slice(0, 16));

  let magicFormat: BookFormat | null = null;
  if (hasPdfMagic(headerBytes)) {
    magicFormat = 'pdf';
  } else if (hasZipMagic(headerBytes)) {
    magicFormat = 'epub';
  }

  if (magicFormat) {
    const claimedFormat = storedFormat ?? extensionFormat ?? mimeFormat;
    const hasFormatMismatch = claimedFormat !== null && claimedFormat !== magicFormat;
    return {
      format: magicFormat,
      detectedBy: 'magic',
      magicBytesHex,
      extensionFormat,
      mimeFormat,
      hasFormatMismatch,
    };
  }

  if (storedFormat) {
    return {
      format: storedFormat,
      detectedBy: 'metadata',
      magicBytesHex,
      extensionFormat,
      mimeFormat,
      hasFormatMismatch: false,
    };
  }

  if (extensionFormat) {
    return {
      format: extensionFormat,
      detectedBy: 'extension',
      magicBytesHex,
      extensionFormat,
      mimeFormat,
      hasFormatMismatch: false,
    };
  }

  if (mimeFormat) {
    return {
      format: mimeFormat,
      detectedBy: 'mime',
      magicBytesHex,
      extensionFormat,
      mimeFormat,
      hasFormatMismatch: false,
    };
  }

  return {
    format: null,
    detectedBy: 'none',
    magicBytesHex,
    extensionFormat,
    mimeFormat,
    hasFormatMismatch: false,
  };
}
