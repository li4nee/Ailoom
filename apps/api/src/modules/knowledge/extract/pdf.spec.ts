// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { extractPdf, PAGE_BREAK } from './pdf';
import { encodeRawImageAsPng } from './pdf-ocr';

const FIXTURES = join(__dirname, '..', '..', '..', '..', 'test', 'fixtures', 'files');

function fixture(name: string): Buffer {
  return readFileSync(join(FIXTURES, name));
}

describe('extractPdf', () => {
  it('extracts every page separated by a page break', async () => {
    const result = await extractPdf(fixture('sample.pdf'));

    expect(result.markdown).toContain('Our refund policy applies to every subscription.');
    expect(result.markdown).toContain('A full refund is available within 30 days');
    expect(result.markdown).toContain(`\n${PAGE_BREAK}\n`);
    expect(result.markdown.indexOf('Our refund policy')).toBeLessThan(
      result.markdown.indexOf('A full refund'),
    );
  });

  it('takes the title from the first line when the PDF has no metadata title', async () => {
    const result = await extractPdf(fixture('sample.pdf'));

    expect(result.title).toBe('Refund policy');
  });

  it('rejects a page with no text layer', async () => {
    await expect(extractPdf(fixture('scanned.pdf'))).rejects.toMatchObject({
      code: 'pdf_no_text_layer',
    });
  });

  it('rejects an encrypted PDF instead of returning nonsense', async () => {
    await expect(extractPdf(fixture('encrypted.pdf'))).rejects.toMatchObject({
      code: 'pdf_encrypted',
    });
  });

  it('stops at maxPages and warns', async () => {
    const result = await extractPdf(fixture('three-pages.pdf'), { maxPages: 2 });

    expect(result.markdown).toContain('Page two');
    expect(result.markdown).not.toContain('Page three');
    expect(result.warnings).toContain('truncated');
  });

  it('can reject an over-limit document before extracting its pages', async () => {
    await expect(
      extractPdf(fixture('three-pages.pdf'), { maxPages: 2, rejectPageOverflow: true }),
    ).rejects.toMatchObject({ code: 'unsupported_content' });
  });

  it('keeps text-layer PDFs on the fast path without invoking OCR', async () => {
    const recognizeImage = vi.fn().mockResolvedValue('unused');
    const result = await extractPdf(fixture('sample.pdf'), {
      ocr: { recognizeImage },
    });

    expect(result.markdown).toContain('Our refund policy applies to every subscription.');
    expect(recognizeImage).not.toHaveBeenCalled();
  });

  it('extracts page-aware text from a scanned PDF when OCR is enabled', async () => {
    const pdf = buildPdf([{ kind: 'image' }, { kind: 'image' }]);
    const recognizeImage = vi
      .fn()
      .mockResolvedValueOnce('Scanned page one invoice')
      .mockResolvedValueOnce('Scanned page two total');

    const result = await extractPdf(pdf, {
      ocr: { recognizeImage, maxPages: 5, maxFileBytes: 1024 * 1024, timeoutMs: 5000 },
    });

    expect(recognizeImage).toHaveBeenCalledTimes(2);
    expect(result.markdown).toBe(`Scanned page one invoice\n${PAGE_BREAK}\nScanned page two total`);
  });

  it('extracts mixed text and scanned pages in page order', async () => {
    const pdf = buildPdf([
      { kind: 'text', text: 'Native text layer on page one with enough characters.' },
      { kind: 'image' },
    ]);
    const recognizeImage = vi.fn().mockResolvedValue('OCR text from scanned page two');

    const result = await extractPdf(pdf, {
      ocr: { recognizeImage },
    });

    expect(recognizeImage).toHaveBeenCalledTimes(1);
    expect(result.markdown).toBe(
      `Native text layer on page one with enough characters.\n${PAGE_BREAK}\nOCR text from scanned page two`,
    );
  });

  it('rejects scanned PDFs that exceed OCR file size or page limits', async () => {
    const pdf = buildPdf([{ kind: 'image' }, { kind: 'image' }]);
    const recognizeImage = vi.fn().mockResolvedValue('text');

    await expect(
      extractPdf(pdf, { ocr: { recognizeImage, maxFileBytes: 10 } }),
    ).rejects.toMatchObject({ code: 'too_large' });

    await expect(extractPdf(pdf, { ocr: { recognizeImage, maxPages: 1 } })).rejects.toMatchObject({
      code: 'too_large',
    });

    expect(recognizeImage).not.toHaveBeenCalled();
  });

  it('fails with timeout or pdf_no_text_layer when OCR times out or extracts nothing', async () => {
    const pdf = buildPdf([{ kind: 'image' }]);

    await expect(
      extractPdf(pdf, {
        ocr: { recognizeImage: vi.fn().mockRejectedValue(new Error('Image OCR timed out.')) },
      }),
    ).rejects.toMatchObject({ code: 'timeout' });

    await expect(
      extractPdf(pdf, {
        ocr: { recognizeImage: vi.fn().mockResolvedValue(null) },
      }),
    ).rejects.toMatchObject({ code: 'pdf_no_text_layer' });

    await expect(
      extractPdf(pdf, {
        ocr: { recognizeImage: vi.fn().mockRejectedValue(new Error('Image OCR failed.')) },
      }),
    ).rejects.toMatchObject({ code: 'unsupported_content' });
  });
});

describe('encodeRawImageAsPng', () => {
  it('encodes raw RGB pixels into a valid PNG buffer', () => {
    const png = encodeRawImageAsPng({
      data: new Uint8ClampedArray([255, 0, 0, 0, 255, 0]),
      width: 2,
      height: 1,
      channels: 3,
    });
    expect(png?.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  });
});

type TestPage = { kind: 'text'; text: string } | { kind: 'image' };

function buildPdf(pages: TestPage[]): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj(''); // placeholder 1
  const pagesId = addObj(''); // placeholder 2
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const imageBytes = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
  const imageId = addObj(
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${String(imageBytes.length)} >>\nstream\n${imageBytes.toString('latin1')}\nendstream`,
  );

  const pageIds: number[] = [];
  for (const page of pages) {
    const content =
      page.kind === 'text'
        ? `BT /F1 12 Tf 72 720 Td (${page.text}) Tj ET`
        : 'q 100 0 0 100 72 600 cm /Im1 Do Q';
    const contentId = addObj(
      `<< /Length ${String(Buffer.byteLength(content, 'latin1'))} >>\nstream\n${content}\nendstream`,
    );
    const resources =
      page.kind === 'text'
        ? `<< /Font << /F1 ${String(fontId)} 0 R >> >>`
        : `<< /XObject << /Im1 ${String(imageId)} 0 R >> >>`;
    const pageId = addObj(
      `<< /Type /Page /Parent ${String(pagesId)} 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents ${String(contentId)} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${String(pagesId)} 0 R >>`;
  objects[pagesId - 1] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${String(id)} 0 R`).join(' ')}] /Count ${String(pageIds.length)} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${String(i + 1)} 0 obj\n${objects[i] ?? ''}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${String(objects.length + 1)} /Root ${String(catalogId)} 0 R >>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
