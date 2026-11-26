import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { PostalService } from '../contracts/postal-service.ts';
import type {
  ArchiveEntry, ArchiveQuery, DocumentSummary, PostalServiceError, TareModel, TransferBlockingReason, WorkspaceState,
} from '../contracts/types.ts';
import { ContainerCard, tareNames, type Perform } from './containers.tsx';
import { DocumentCard, titleFor } from './document-card.tsx';

const blockerLabels: Record<TransferBlockingReason['code'], string> = {
  empty_departure: 'В вывозе нет ёмкостей',
  empty_containers: 'Уберите или заполните пустые ёмкости',
  open_containers: 'Закройте открытые ёмкости',
  missing_manifest: 'Выпустите ф.23а',
  pdf_not_ready: 'Сформируйте PDF актуальных документов',
  print_not_confirmed: 'Подтвердите печать актуальных документов',
  reconciliation_required: 'Подтвердите сверку с водителем',
};

function commandError(error: PostalServiceError) {
  switch (error.code) {
    case 'stale_state': return 'Состав изменился. Проверьте обновлённое состояние.';
    case 'capacity_exceeded': return 'Превышен предел брутто ' + error.maxGrossG + ' г';
    case 'departure_transferred': return 'Вывоз уже передан';
    case 'incompatible_container': return 'Целевая ёмкость несовместима';
    case 'container_empty': return 'В ёмкости ' + error.containerSpi + ' нет отправлений';
    case 'container_not_closed': return 'Ёмкость ' + error.containerSpi + ' открыта';
    case 'container_not_empty': return 'Ёмкость содержит отправления';
    case 'measurement_out_of_range': return 'Измеренное брутто должно быть от ' + error.minGrossG + ' до ' + error.maxGrossG + ' г';
    case 'document_not_found': return 'PDF документа пока недоступен';
    case 'not_ready_to_transfer': return error.reasons.map(reason => blockerLabels[reason.code]).join('. ');
    default: return 'Операция отклонена (' + error.code + ')';
  }
}

const archiveFields: { field: keyof ArchiveQuery; label: string; type?: 'date' }[] = [
  { field: 'containerSpi', label: 'ШИ ёмкости' },
  { field: 'documentNumber', label: 'Номер документа' },
  { field: 'itemSpi', label: 'ШИ вложения' },
  { field: 'direction', label: 'Направление' },
  { field: 'tareNumber', label: 'Номер тары' },
  { field: 'sealNumber', label: 'Номер пломбы' },
  { field: 'dateFrom', label: 'Дата с', type: 'date' },
  { field: 'dateTo', label: 'Дата по', type: 'date' },
];

type Preview = { doc: DocumentSummary; url: string; archive: boolean };

export function Dispatch({ service, workspace, model, onWorkspace }: {
  service: PostalService;
  workspace: WorkspaceState;
  model: Record<TareModel, { name: string }>;
  onWorkspace(next: WorkspaceState): void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [archive, setArchive] = useState<ArchiveEntry[]>();
  const archiveQuery = useRef<ArchiveQuery | undefined>(undefined);

  const departure = workspace.departure;
  const active = departure?.status === 'active';
  const documents = workspace.documents;
  const current = documents.filter(doc => doc.current);
  const canBuildManifest = active && workspace.containers.length > 0 && workspace.containers.every(item => item.status === 'closed');
  const canReconcile = active && !departure.reconciled && workspace.blockingReasons.every(reason => reason.code === 'reconciliation_required');
  const showPreview = preview && (preview.archive || !preview.doc.current ||
    documents.some(doc => doc.id === preview.doc.id && doc.current)) ? preview : undefined;
  const previewUrl = showPreview?.url;

  useEffect(() => {
    if (previewUrl) return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const execute = async <T,>(action: () => Promise<T>) => {
    setBusy(true);
    setNotice('');
    setError('');
    try {
      return await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Ошибка операции');
    } finally {
      setBusy(false);
    }
  };

  const perform: Perform = (action, message) => execute(async () => {
    const result = await action();
    const next = await service.getWorkspaceState();
    onWorkspace(next);
    if (!result.ok) {
      setError(commandError(result.error));
      return;
    }
    const query = archiveQuery.current;
    if (query) setArchive((await service.searchArchive(query)).entries);
    setNotice(message);
    return result.data;
  });

  async function openPreview(doc: DocumentSummary, fromArchive: boolean) {
    await execute(async () => {
      const pdf = await service.getPdf(doc.id);
      if (!pdf.ok) {
        setError(commandError(pdf.error));
        return;
      }
      const bytes = Uint8Array.from(pdf.data.bytes);
      const url = URL.createObjectURL(new Blob([bytes], { type: pdf.data.mimeType }));
      setPreview({ doc: pdf.data.document, url, archive: fromArchive });
    });
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const query: ArchiveQuery = {};
    for (const { field } of archiveFields) {
      const value = String(fields.get(field) ?? '').trim();
      if (value) query[field] = value;
    }
    if (query.dateFrom && query.dateTo && query.dateFrom > query.dateTo) {
      setError('Начальная дата должна быть не позже конечной');
      return;
    }
    archiveQuery.current = query;
    void execute(async () => setArchive((await service.searchArchive(query)).entries));
  }

  function reconciliation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!departure) return;
    const counted = Number(new FormData(event.currentTarget).get('places'));
    if (counted !== workspace.containers.length) {
      setNotice('');
      setError('Сверка отклонена: по ф.23а мест ' + workspace.containers.length + ', указано ' + counted);
      return;
    }
    void perform(() => service.confirmReconciliation({
      commandId: crypto.randomUUID(), departureId: departure.id, expectedRevision: departure.revision, countedPlaces: counted,
      documentVersionIds: current.map(doc => doc.id),
    }), 'Сверка с водителем подтверждена');
  }

  return <>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="success" role="status">{notice}</p>}
    <section aria-labelledby="workspace-heading">
      <h2 id="workspace-heading">Ёмкости текущего вывоза</h2>
      {workspace.containers.length === 0 && <p>Ёмкостей пока нет.</p>}
      {workspace.containers.map(item => <ContainerCard key={item.spi} item={item} containers={workspace.containers}
        service={service} enabled={active} busy={busy} model={model} perform={perform} />)}
    </section>

    <section aria-labelledby="documents-heading">
      <h2 id="documents-heading">Документы вывоза</h2>
      {departure && active && <button disabled={busy || !canBuildManifest || !!departure.currentManifestId} onClick={() =>
        void perform(() => service.ensureManifest({
          commandId: crypto.randomUUID(), departureId: departure.id, expectedRevision: departure.revision,
        }), 'Версия ф.23а создана')}>
        Выпустить ф.23а
      </button>}
      {documents.length === 0 && <p>Документы появятся после закрытия ёмкости.</p>}
      {documents.map(doc => <DocumentCard key={doc.id} doc={doc} attempts={workspace.printAttempts}
        service={service} busy={busy} perform={perform} preview={openPreview} />)}
    </section>

    {showPreview && <section aria-labelledby="pdf-heading">
      <h2 id="pdf-heading">Предпросмотр PDF</h2>
      <p>{titleFor(showPreview.doc)} {showPreview.doc.number} · версия {showPreview.doc.version}</p>
      <div className="inline">
        <a href={showPreview.url} download={showPreview.doc.id + '.pdf'}>Скачать PDF</a>
        <a href={showPreview.url} target="_blank" rel="noreferrer">Открыть для системной печати</a>
        <button className="secondary" onClick={() => setPreview(undefined)}>Закрыть предпросмотр</button>
      </div>
      <iframe title={'PDF ' + showPreview.doc.number} src={showPreview.url} className="pdf-preview" />
    </section>}

    {departure && <section aria-labelledby="dispatch-heading">
      <h2 id="dispatch-heading">Сверка и передача</h2>
      <p>Физических мест по вывозу: <strong>{workspace.containers.length}</strong></p>
      {active && <>
        {workspace.blockingReasons.length > 0 && <ul>{workspace.blockingReasons.map(reason =>
          <li key={reason.code}>{blockerLabels[reason.code]}</li>)}</ul>}
        {departure.reconciled && <p>Сверка с водителем подтверждена.</p>}
        <form className="inline" onSubmit={reconciliation}>
          <label>Фактически сверено мест
            <input name="places" type="number" min="1" step="1" required disabled={busy || !canReconcile} />
          </label>
          <button className="secondary" disabled={busy || !canReconcile}>Подтвердить сверку</button>
        </form>
        <button disabled={busy || !departure.readyToTransfer} onClick={() =>
          void perform(() => service.transfer({
            commandId: crypto.randomUUID(), departureId: departure.id, expectedRevision: departure.revision,
            documentVersionIds: current.map(doc => doc.id),
          }), 'Вывоз передан водителю')}>
          Передать вывоз
        </button>
      </>}
      {!active && <>
        <p>Вывоз передан. Состав доступен в архиве.</p>
        <button disabled={busy} onClick={() => void perform(() => service.startDeparture({ commandId: crypto.randomUUID() }), 'Новый вывоз открыт')}>
          Начать новый вывоз
        </button>
      </>}
    </section>}

    <section aria-labelledby="archive-heading">
      <h2 id="archive-heading">Архив</h2>
      <form onSubmit={search}>
        <fieldset disabled={busy}>
          <legend>Поиск по переданным вывозам</legend>
          <div className="manual-fields">{archiveFields.map(({ field, label, type }) => (
            <label key={field}>{label}<input name={field} type={type ?? 'text'} /></label>
          ))}</div>
          <button>Найти в архиве</button>
        </fieldset>
      </form>
      {archive?.length === 0 && <p>По запросу ничего не найдено.</p>}
      {archive?.map(entry => <article className="archive-entry" key={entry.departure.id}>
        <h3>Вывоз {entry.departure.date} · ОПС {entry.departure.office}</h3>
        <p>{entry.departure.id} · мест {entry.containers.length}</p>
        <ul>{entry.containers.map(container => <li key={container.spi}>
          {tareNames[container.containerType]} <code>{container.spi}</code> · {container.containerDirection} / {container.manifestDirection}
          <ul>{container.itemSpis.map(spi => <li key={spi}>{spi}</li>)}</ul>
        </li>)}</ul>
        {entry.documents.map(doc => <DocumentCard key={doc.id} doc={doc} attempts={entry.printAttempts}
          service={service} busy={busy} perform={perform} preview={openPreview} archive />)}
      </article>)}
    </section>
  </>;
}
