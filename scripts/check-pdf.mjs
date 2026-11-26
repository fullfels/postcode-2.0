import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { BinaryBitmap, Code128Reader, HybridBinarizer, RGBLuminanceSource } from '@zxing/library';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

export async function verifyPdf(name, bytes, expected, barcode) {
  const task = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    assert.equal(pdf.numPages, 1);
    const page = await pdf.getPage(1);
    const items = (await page.getTextContent()).items;
    const text = items.map(item => 'str' in item ? item.str : '').join(' ').replace(/\s+/g, ' ');
    for (const field of expected) assert(text.includes(field), 'Missing PDF text: ' + field);
    const viewport = page.getViewport({ scale: 3 });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvas: canvas, viewport }).promise;
    if (barcode) {
      const height = 48 * 3;
      const pixels = canvas.getContext('2d').getImageData(0, 118 * 3, canvas.width, height).data;
      const grayscale = Uint8ClampedArray.from({ length: canvas.width * height }, (_, index) => pixels[index * 4]);
      const bitmap = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(grayscale, canvas.width, height)));
      assert.equal(new Code128Reader().decode(bitmap).getText(), barcode);
      const row = grayscale.slice(canvas.width * 40, canvas.width * 41);
      assert(row.findIndex(pixel => pixel < 80) >= 36);
      assert(row.reverse().findIndex(pixel => pixel < 80) >= 36);
    }
    const output = process.env.POSTCODE_PDF_OUTPUT;
    if (output) {
      await mkdir(output, { recursive: true });
      await writeFile(join(output, name + '.pdf'), bytes);
      await writeFile(join(output, name + '.png'), canvas.toBuffer('image/png'));
    }
  } finally {
    await task.destroy();
  }
}

