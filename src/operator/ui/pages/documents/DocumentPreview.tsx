import { lazy, Suspense, useEffect, useState } from 'react';
import type { DocumentVersion } from '../../../contracts/Documents';
import type { PostalViewService } from '../../../contracts/PostalService';

const PdfCanvas = lazy(() => import('./PdfCanvas'));

export const printLabels = { pending: 'Ожидает подтверждения', confirmed: 'Напечатано', cancelled: 'Отмена', failed: 'Сбой печати' };

export const titleOf = (document: DocumentVersion) => document.kind === 'label' ? 'Ярлык ёмкости' : 'Накладная ф.23а';
export const pdfUrl = (bytes: Uint8Array) => URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'application/pdf' }));

export function DocumentPreview({ service, document, office, close, print, busy, backLabel = '‹ К комплекту документов', printLabel = 'Печать' }: {
  service: PostalViewService; document: DocumentVersion; office?: string | undefined; close(): void; print(): void; busy: boolean; backLabel?: string | undefined; printLabel?: string | undefined;
}) {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let resource = '';
    void service.getPdf(document.id).then(result => {
      if (!active) return;
      if (result.status !== 'ok') setFailed(true);
      else { resource = pdfUrl(result.value); setUrl(resource); }
    }, () => { if (active) setFailed(true); });
    return () => { active = false; if (resource) URL.revokeObjectURL(resource); };
  }, [service, document.id]);

  const title = titleOf(document);
  const obsolete = document.actuality === 'superseded';
  return <>
    <h1>Документы</h1>
    <p>Просмотр сохранённого PDF и сведений о документе</p>
    <button className="text-button" onClick={close}>{backLabel}</button>
    {obsolete && <p className="notice warning">Заменённая версия. Хранится для истории и недоступна для печати текущего вывоза.</p>}
    <section className="card pdf-toolbar">
      <strong>{title} · Версия {document.version}</strong>
      <div className="actions">
        {url && <><a className="control-link" href={url} download={document.number + '-v' + document.version + '.pdf'}>Скачать PDF</a>
          <a className="control-link" href={url} target="_blank" rel="noopener noreferrer">Открыть отдельно</a></>}
        <button className="primary" onClick={print} disabled={!url || busy || obsolete}>{printLabel}</button>
        <button onClick={close}>Закрыть предпросмотр</button>
      </div>
    </section>
    <div className="pdf-layout">
      <div className="pdf-viewer">
        {failed ? <p role="alert">Сохранённый PDF недоступен. Вернитесь к комплекту и проверьте состояние документа.</p> :
          url ? <Suspense fallback={<p role="status">Подготовка предпросмотра…</p>}>
            <PdfCanvas key={url} url={url} title={'PDF: ' + title} />
          </Suspense> : <p role="status">Загрузка PDF…</p>}
      </div>
      <aside className="card pdf-requisites">
        <h2>Сведения о документе</h2>
        <span className={obsolete ? 'status doc-neutral' : 'status'}>{obsolete ? 'Заменён' : 'Актуальный'}</span>
        <dl>
          <dt>Номер</dt><dd className="mono">{document.number}</dd>
          <dt>Версия</dt><dd>{document.version}</dd>
          {office && <><dt>ОПС</dt><dd className="mono">{office}</dd></>}
          {document.kind === 'label' && <><dt>Связанная ёмкость</dt><dd><a className="back-link mono" href={'#containers/' + document.ownerId}>{document.ownerId}</a></dd></>}
        </dl>
        {document.attempts.length > 0 && <details>
          <summary>Попытки печати ({document.attempts.length})</summary>
          <ol className="attempt-history">{document.attempts.map(attempt => <li key={attempt.id}>
            <strong>{printLabels[attempt.status]}</strong> · {new Date(attempt.finishedAt ?? attempt.startedAt).toLocaleString('ru-RU')}
            {attempt.reason && <small>{attempt.reason}</small>}
          </li>)}</ol>
        </details>}
      </aside>
    </div>
  </>;
}
