// SPDX-License-Identifier: AGPL-3.0-only
import { deflateSync } from 'node:zlib';

import { extractImages } from 'unpdf';

import { ExtractError } from './types';

const DEFAULT_OCR_MAX_PAGES = 20;
const DEFAULT_OCR_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_OCR_TIMEOUT_MS = 10_000;
const MAX_IMAGES_PER_PAGE = 8;
const MAX_IMAGE_PIXELS = 40_000_000;

export interface PdfOcrOptions {
  /** Local image OCR recognizer (for example, `TesseractOcr.extract`). */
  recognizeImage: (pngBytes: Buffer, opts?: { timeoutMs?: number }) => Promise<string | null>;
  maxPages?: number;
  maxFileBytes?: number;
  timeoutMs?: number;
}

export interface RawPdfImage {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  channels?: 1 | 3 | 4;
}

type PdfDocument = Parameters<typeof extractImages>[0];

/**
 * Runs bounded local OCR over a single PDF page's embedded raster images.
 * Returns trimmed text for the page, or `''` when no images or readable text are found.
 */
export async function ocrPdfPage(
  pdf: PdfDocument,
  pageNumber: number,
  opts: PdfOcrOptions,
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS;
  const images = await extractImages(pdf, pageNumber);
  if (images.length === 0) return '';

  const parts: string[] = [];
  for (const image of images.slice(0, MAX_IMAGES_PER_PAGE)) {
    const png = encodeRawImageAsPng(image);
    if (png === null) continue;
    try {
      const text = await opts.recognizeImage(png, { timeoutMs });
      if (text !== null && text.trim() !== '') {
        parts.push(text.trim());
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/timed out/i.test(message)) {
        throw new ExtractError('timeout', 'PDF OCR timed out.');
      }
      throw new ExtractError('unsupported_content', message);
    }
  }
  return parts.join('\n').trim();
}

export function validatePdfOcrBounds(
  fileBytes: number,
  sparsePageCount: number,
  opts: PdfOcrOptions,
): void {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_OCR_MAX_FILE_BYTES;
  if (fileBytes > maxFileBytes) {
    throw new ExtractError(
      'too_large',
      `The scanned PDF exceeds the ${String(maxFileBytes)}-byte OCR limit.`,
    );
  }
  const maxPages = opts.maxPages ?? DEFAULT_OCR_MAX_PAGES;
  if (sparsePageCount > maxPages) {
    throw new ExtractError(
      'too_large',
      `The scanned PDF exceeds the ${String(maxPages)}-page OCR limit.`,
    );
  }
}

/**
 * Encodes an extracted raw pixel buffer (grayscale, RGB, or RGBA) as a PNG for Tesseract.
 * Returns `null` for empty or unsupported image dimensions.
 */
export function encodeRawImageAsPng(image: RawPdfImage): Buffer | null {
  const { data, width, height } = image;
  if (width <= 0 || height <= 0) return null;
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new ExtractError('too_large', 'The scanned PDF image exceeds the pixel limit.');
  }
  const pixels = width * height;
  const channels =
    image.channels ??
    (data.byteLength === pixels * 4
      ? 4
      : data.byteLength === pixels * 3
        ? 3
        : data.byteLength === pixels
          ? 1
          : null);
  const colorType = channels === 1 ? 0 : channels === 3 ? 2 : channels === 4 ? 6 : null;
  if (channels === null || colorType === null) return null;

  const stride = width * channels;
  if (data.byteLength < stride * height) return null;

  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // Filter type 0 (None)
    const srcStart = y * stride;
    raw.set(data.subarray(srcStart, srcStart + stride), rowStart + 1);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.allocUnsafe(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([len, typeAndData, crc]);
}
