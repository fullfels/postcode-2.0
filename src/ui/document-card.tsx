import type { PostalService } from '../contracts/postal-service.ts';
import type { DocumentSummary, PrintAttempt } from '../contracts/types.ts';
import type { Perform } from './containers.tsx';

export const titleFor = (doc: DocumentSummary) => doc.kind === 'f23a' ? 'Общая накладная ф.23а' : 'Ярлык ёмкости';
const attemptLabel = { pending: 'Ожидает подтверждения', confirmed: 'Напечатано', cancelled: 'Отменено', failed: 'Сбой печати' };
const generationLabel = { pending: 'PDF ожидает генерации', ready: 'PDF готов', failed: 'Сбой генерации PDF' };

export function DocumentCard({ doc, attempts, busy, service, perform, preview, archive = false }: {
  doc: DocumentSummary;
  attempts: PrintAttempt[];
  busy: boolean;
  service: PostalService;
  perform: Perform;
  preview(doc: DocumentSummary, archive: boolean): Promise<void>;
  archive?: boolean;
}) {
  const ordered = attempts.filter(attempt => attempt.documentId === doc.id).sort((a, b) => b.attemptedAt.localeCompare(a.attemptedAt));
  const pending = ordered.find(attempt => attempt.outcome === 'pending');
  const printed = ordered.some(attempt => attempt.outcome === 'confirmed');
  const retry = ordered.length > 0;
  return (
    <article className="operation-card" aria-label={titleFor(doc) + ' ' + doc.number + ', версия ' + doc.version}>
      <h3>{titleFor(doc)} <code>{doc.number}</code></h3>
      <p>Версия {doc.version} · {doc.current ? 'Актуальная' : 'Заменён'} · {generationLabel[doc.generation]}{printed ? ' · Печать подтверждена' : ''}</p>
      <div className="inline">
        {!archive && doc.current && doc.generation !== 'ready' && <button disabled={busy} onClick={() =>
          void perform(() => service.generatePdf({ commandId: crypto.randomUUID(), documentId: doc.id }), '')}>
          {doc.generation === 'failed' ? 'Повторить генерацию PDF' : 'Сформировать PDF'}
        </button>}
        {doc.generation === 'ready' && <button className="secondary" disabled={busy} onClick={() => void preview(doc, archive)}>Открыть PDF</button>}
        {doc.current && doc.generation === 'ready' && !pending && <button disabled={busy} onClick={async () => {
          const started = await perform(() => service.startPrint({ commandId: crypto.randomUUID(), documentId: doc.id }), '');
          if (started) await preview(doc, archive);
        }}>
          {retry ? 'Повторить печать' : 'Начать печать'}
        </button>}
      </div>
      {pending && <fieldset disabled={busy}>
        <legend>Результат печати подтверждает оператор</legend>
        <p>Откройте PDF для системной печати и укажите результат попытки.</p>
        <div className="inline">
          {(['confirmed', 'cancelled', 'failed'] as const).map(outcome => (
            <button type="button" key={outcome} className={outcome === 'confirmed' ? undefined : 'secondary'} onClick={() =>
              void perform(() => service.recordPrintResult({
                commandId: crypto.randomUUID(), attemptId: pending.id, outcome,
                ...(outcome === 'failed' ? { failureReason: 'operator_reported_failure' } : {}),
              }), attemptLabel[outcome])}>
              {outcome === 'cancelled' ? 'Отмена' : outcome === 'failed' ? 'Сбой' : 'Напечатано'}
            </button>
          ))}
        </div>
      </fieldset>}
      {ordered.length > 0 && <details>
        <summary>Попытки печати ({ordered.length})</summary>
        <ul>{ordered.map(attempt => <li key={attempt.id}>{attemptLabel[attempt.outcome]}</li>)}</ul>
      </details>}
    </article>
  );
}
