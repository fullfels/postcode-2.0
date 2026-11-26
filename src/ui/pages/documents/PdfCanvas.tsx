import { useEffect, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

export default function PdfCanvas({ url, title }: { url: string; title: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [drawn, setDrawn] = useState(0);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    const loading = getDocument({ url, useSystemFonts: false });
    void loading.promise.then(value => { if (active) setPdf(value); }, () => { if (active) setError(true); });
    return () => {
      active = false;
      void loading.destroy().catch(() => {});
    };
  }, [url]);

  useEffect(() => {
    if (!pdf) return;
    let active = true;
    let drawing: RenderTask | undefined;
    void (async () => {
      const sheet = await pdf.getPage(page);
      if (!active || !canvas.current) return;
      const viewport = sheet.getViewport({ scale: 2 });
      canvas.current.width = Math.ceil(viewport.width);
      canvas.current.height = Math.ceil(viewport.height);
      canvas.current.style.width = (viewport.width / 1.5) + 'px';
      drawing = sheet.render({ canvas: canvas.current, viewport });
      await drawing.promise;
      if (active) setDrawn(page);
    })().catch(() => { if (active) setError(true); });
    return () => { active = false; drawing?.cancel(); };
  }, [pdf, page]);

  if (error) return <p role="alert">Предпросмотр недоступен. Используйте «Открыть отдельно» или скачайте PDF.</p>;
  return <>
    {pdf && pdf.numPages > 1 && <nav className="pdf-pagination" aria-label="Страницы PDF">
      <button onClick={() => setPage(value => value - 1)} disabled={page === 1}>Назад</button>
      <span>Страница {page} из {pdf.numPages}</span>
      <button onClick={() => setPage(value => value + 1)} disabled={page === pdf.numPages}>Далее</button>
    </nav>}
    {drawn !== page && <p role="status">Отрисовка страницы…</p>}
    <div className="pdf-sheet">
      <canvas ref={canvas} role="img" aria-label={title + ', страница ' + page} hidden={drawn !== page} />
    </div>
  </>;
}
