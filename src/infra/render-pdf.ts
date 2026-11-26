import type { DocumentRenderInput } from '../contracts/types.ts';
import { renderPostalPdf } from '../documents/generate-pdf.ts';
import fontUrl from '../documents/fonts/Onest.ttf?inline';

let font: Promise<ArrayBuffer> | undefined;

export function renderPdf(input: DocumentRenderInput) {
  font ??= fetch(fontUrl).then(response => {
    if (!response.ok) throw new Error('Шрифт печатных форм недоступен');
    return response.arrayBuffer();
  }).catch((error: unknown) => {
    font = undefined;
    throw error;
  });
  return font.then(bytes => renderPostalPdf(input, bytes));
}
