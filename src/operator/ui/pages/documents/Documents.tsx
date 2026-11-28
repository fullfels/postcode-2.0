import { useWorkspaceFocus } from '../../hooks/useWorkspaceFocus';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocumentError, DocumentSet, DocumentVersion, PrintAttempt } from '../../../contracts/Documents';
import type { Container, PostalViewService } from '../../../contracts/PostalService';
import { Drawer } from '../../components/Drawer';
import { DocumentPreview, pdfUrl, printLabels, titleOf } from './DocumentPreview';

const errors: Record<DocumentError, string> = {
  stale_state: 'Состав или версии изменились. Проверьте актуальный комплект и повторите действие.',
  not_found: 'Документ не найден. Обновите комплект.',
  not_ready: 'Документ ещё недоступен. Проверьте, закрыты ли ёмкости и сформирован ли PDF.',
  superseded: 'Документ заменён. Откройте актуальную версию.',
  generation_failed: 'PDF сформировать не удалось. Повторите формирование этой же версии.',
  print_finalized: 'Результат этой попытки уже сохранён. Откройте актуальное состояние печати.',
};

const generationLabels = { pending: 'PDF не сформирован', generating: 'Формируется PDF…', generated: 'PDF сформирован', generation_failed: 'Ошибка PDF' };
const current = (version: DocumentVersion) => version.actuality === 'current';
const latest = (version?: DocumentVersion) => version?.attempts.at(-1);
const pending = (version?: DocumentVersion) => latest(version)?.status === 'pending';
const confirmed = (version?: DocumentVersion) => version?.attempts.some(item => item.status === 'confirmed');

function keepPopupPdf(popup: Window, bytes: Uint8Array) {
  const url = pdfUrl(bytes);
  try {
    popup.location.replace(url);
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  const timer = window.setInterval(() => {
    if (popup.closed) {
      window.clearInterval(timer);
      URL.revokeObjectURL(url);
    }
  }, 1000);
}

export function Documents({ service, scope, archiveId, archiveVersion, archiveParams, office }: {
  service: PostalViewService; scope?: string | undefined; archiveId?: string | undefined; archiveVersion?: string | undefined; archiveParams?: string | undefined; office?: string | undefined;
}) {
  const focusRevision = useWorkspaceFocus(service);
  const [documentOffice, setDocumentOffice] = useState<string>();
  const [archivedVersion, setArchivedVersion] = useState<DocumentVersion>();
  const [data, setData] = useState<DocumentSet>();
  const [extra, setExtra] = useState<Container>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ id: string; fromHistory: boolean }>();
  const [print, setPrint] = useState<{ version: DocumentVersion; attemptId: string; blocked?: boolean; resume?: boolean }>();
  const locked = useRef(false);
  const mounted = useRef(true);
  const foundScope = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const previewTriggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const previewSourceIdRef = useRef<string | undefined>(undefined);
  const returnFocusTargetRef = useRef<'trigger' | 'heading' | undefined>(undefined);

  const refresh = useCallback(async () => {
    if (archiveId) {
      const detail = await service.getArchiveDetail(archiveId);
      if (mounted.current) {
        const selected = [...detail?.documents ?? [], ...detail?.history ?? []].find(item => item.id === archiveVersion);
        setArchivedVersion(selected);
        setDocumentOffice(detail?.snapshot.office);
        if (!selected) setError('Архивный PDF не найден.');
      }
      return;
    }

    const [value, detail] = await Promise.all([service.getDocuments(scope), scope ? service.getContainer(scope) : undefined]);
    if (mounted.current) {
      setData(value);
      setExtra(detail?.container);
      setDocumentOffice(detail?.snapshot?.office);
      if (scope && !foundScope.current) {
        foundScope.current = true;
        const label = value.versions.find(version => version.ownerId === scope && current(version))
          ?? value.extraVersions?.find(version => version.ownerId === scope && current(version));
        if (label?.generation === 'generated') setPreview({ id: label.id, fromHistory: false });
      }
    }
  }, [scope, service, archiveId, archiveVersion]);

  useEffect(() => {
    mounted.current = true;
    void refresh().catch(() => { if (mounted.current) setError('Не удалось загрузить комплект документов.'); });
    return () => { mounted.current = false; };
  }, [refresh, focusRevision]);

  const view = data?.versions.find(item => item.id === preview?.id) ?? data?.extraVersions?.find(item => item.id === preview?.id);
  useEffect(() => {
    if (preview && data && !preview.fromHistory && (!view || !current(view))) {
      returnFocusTargetRef.current = 'heading';
      setPreview(undefined);
      setError(view ? errors.superseded : errors.not_found);
    }
  }, [data, view, preview]);

  useEffect(() => {
    if (preview || !returnFocusTargetRef.current) return;
    const target = returnFocusTargetRef.current;
    returnFocusTargetRef.current = undefined;
    if (target === 'trigger') {
      const returnId = previewSourceIdRef.current;
      const button = returnId ? previewTriggerRefs.current.get(returnId) : undefined;
      if (button?.isConnected && !button.hasAttribute('disabled')) {
        button.focus();
        return;
      }
    }
    headingRef.current?.focus();
  }, [preview]);

  async function run(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    catch { if (mounted.current) setError('Не удалось выполнить действие. Проверьте комплект и повторите попытку.'); }
    finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function generate(version?: DocumentVersion) {
    void run(async () => {
      let id = version?.id;
      if (!id) {
        const result = await service.ensureManifest();
        if (result.status !== 'ok') { await refresh(); setError(errors[result.status]); return; }
        id = result.value.id;
      }
      const generation = service.generatePdf(id);
      await refresh();
      const result = await generation;
      await refresh();
      if (mounted.current && result.status !== 'ok') setError(errors[result.status]);
    });
  }

  function startPrint(version: DocumentVersion) {
    if (locked.current || !current(version)) return;
    const previous = latest(version);
    if (previous?.status === 'pending') {
      setPrint({ version, attemptId: previous.id, resume: true });
      return;
    }
    // Open synchronously from the user's click to preserve popup permission.
    let popup: Window | null = null;
    try {
      popup = window.open('about:blank', '_blank');
      if (popup) popup.opener = null;
    } catch {
      popup?.close();
      popup = null;
    }
    const windowForPdf = popup;
    void run(async () => {
      let shown = false;
      try {
        const pdf = await service.getPdf(version.id);
        if (pdf.status !== 'ok') { await refresh(); setError(errors[pdf.status]); return; }
        const attempt = await service.startPrint(version.id);
        if (attempt.status !== 'ok') { await refresh(); setError(errors[attempt.status]); return; }
        if (windowForPdf && !windowForPdf.closed) {
          try { keepPopupPdf(windowForPdf, pdf.value); shown = true; } catch { /* A download remains available. */ }
        }
        if (mounted.current) setPrint({ version, attemptId: attempt.value.id, blocked: !shown });
        await refresh();
      } finally {
        if (!shown) windowForPdf?.close();
      }
    });
  }

  function finishPrint(status: Exclude<PrintAttempt['status'], 'pending'>, reason?: string) {
    if (!print) return;
    void run(async () => {
      const result = await service.recordPrintResult(print.attemptId, status, reason);
      await refresh();
      if (!mounted.current) return;
      if (result.status === 'ok') setPrint(undefined);
      else setError(errors[result.status]);
    });
  }

  const active = data?.versions.filter(current) ?? [];
  const history = data?.versions.filter(version => !current(version)).reverse() ?? [];
  const manifest = active.find(version => version.kind === 'manifest');
  const places = data?.containers ?? [];
  const expected = places.length + 1;
  const relevant = active.filter(version => version.kind === 'manifest' || places.some(place => place.spi === version.ownerId));
  const labels = relevant.filter(version => version.kind === 'label' && version.generation === 'generated').length;
  const complete = manifest?.generation === 'generated' && labels === places.length;
  const replaced = data && data.reconciliationRevision > 0 && history.length > 0;
  const showPdf = (version: DocumentVersion) => {
    previewSourceIdRef.current = version.id;
    setPreview({ id: version.id, fromHistory: !current(version) });
  };
  const closePreview = () => {
    returnFocusTargetRef.current = 'trigger';
    setPreview(undefined);
  };

  function documentRow(title: string, subtitle: string, version?: DocumentVersion, container?: Container) {
    const state = latest(version);
    return <tr key={container?.spi ?? 'manifest'} data-scoped={!!scope && container?.spi === scope}>
      <td>{version?.generation === 'generated' ? <button ref={node => {
        if (node) previewTriggerRefs.current.set(version.id, node);
        else previewTriggerRefs.current.delete(version.id);
      }} className="text-button" onClick={() => showPdf(version)}>{title}</button> : <strong>{title}</strong>}
        <small>{subtitle}</small></td>
      <td><span className="mono">{version?.number ?? '—'}</span>
        <small>{version ? 'Версия ' + version.version : 'Версия не создана'}</small></td>
      <td><span className={version ? 'status' : 'status doc-neutral'}>{version ? 'Актуальный' : '—'}</span></td>
      <td><span className={'status ' + (version?.generation === 'generation_failed' ? 'doc-error' : 'doc-neutral')}>{version ? generationLabels[version.generation] : 'Не сформирован'}</span></td>
      <td><span className={'status ' + (confirmed(version) ? '' : state?.status === 'failed' ? 'doc-error' : state ? 'doc-warning' : 'doc-neutral')}>
        {confirmed(version) ? 'Напечатано' : state ? printLabels[state.status] : version?.generation === 'generated' ? 'Ожидает печати' : 'Недоступна'}
      </span>
      {state?.reason && <small>{state.reason}</small>}
      {confirmed(version) && state && state.status !== 'confirmed' && <small>Последняя попытка: {printLabels[state.status]}</small>}</td>
      <td>
        {version?.generation === 'generated' ? <>
          <button className="primary" disabled={busy} onClick={() => startPrint(version)}>
            {pending(version) ? 'Подтвердить печать' : version.attempts.length ? 'Повторить печать' : 'Печать'}
          </button>
        </> : container?.status === 'open' ? <a className="control-link" href={'#containers/' + container.spi}>Закрыть ёмкость</a> :
          <button className="primary" disabled={busy || (container ? container.status !== 'closed' : !data?.manifestEligible)}
            onClick={() => generate(version)}>{version?.generation === 'generation_failed' ? 'Повторить формирование' : 'Сформировать PDF'}</button>}
      </td>
    </tr>;
  }

  const archiveQuery = new URLSearchParams(archiveParams);
  const returnQuery = archiveQuery.get('returnQuery');
  const closeArchive = () => {
    window.location.hash = returnQuery !== null ? '#archive?' + new URLSearchParams(returnQuery) :
      '#archive/' + encodeURIComponent(archiveId ?? '') + (archiveParams ? '?' + archiveParams : '');
  };
  return <div className="containers-page documents-page">
    {error && !print && <p className="notice error" role="alert">{error}</p>}
    {archiveId ? archivedVersion ?
      <DocumentPreview service={service} document={archivedVersion} office={documentOffice} close={closeArchive} print={() => startPrint(archivedVersion)} busy={busy}
        printLabel="Повторить печать" backLabel={returnQuery !== null ? '‹ К поиску в архиве' : '‹ К архивной карточке'} /> : <button className="text-button" onClick={closeArchive}>‹ К архивной карточке</button> :
    view && preview && (current(view) || preview.fromHistory) ?
      <DocumentPreview key={view.id} service={service} document={view} office={view.ownerId === scope ? documentOffice ?? office : office} close={closePreview} print={() => startPrint(view)} busy={busy} /> :
      <>
        <div><h1 ref={headingRef} tabIndex={-1}>Документы</h1><p>Формирование ярлыков и общей накладной текущего вывоза</p></div>
        {!data ? <p role="status">Загрузка документов…</p> : <>
          <section className="registry documents-register">
            <header><h2>Комплект текущего вывоза</h2><small>Вывоз {data.departureId} · {places.length} физических места</small></header>
            <div className="document-summary">
              <span>Ёмкости закрыты: <b>{places.filter(item => item.status !== 'open').length}/{places.length}</b></span>
              <span>Ярлыки сформированы: <b>{labels}/{places.length}</b></span>
              <span>Печать подтверждена: <b>{relevant.filter(confirmed).length}/{expected}</b></span>
            </div>
            <div className="table-scroll"><table aria-label="Комплект текущего вывоза">
              <thead><tr>{['Документ', 'Номер / версия', 'Актуальность', 'Генерация', 'Печать', 'Действия'].map(label => <th key={label}>{label}</th>)}</tr></thead>
              <tbody>{places.map((container, index) => documentRow(
                'Ярлык ёмкости №' + (index + 1), container.tare + ' · ' + container.route.containerDirection,
                active.find(version => version.ownerId === container.spi), container,
              ))}{documentRow('Накладная ф.23а', (office ? 'ОПС ' + office + ' · ' : '') + 'мест: ' + places.length, manifest)}</tbody>
            </table></div>
          </section>
          {extra && !places.some(item => item.spi === extra.spi) && <section className="registry documents-register">
            <header><h2>Ярлык выбранной ёмкости</h2></header>
            <div className="table-scroll"><table aria-label="Ярлык выбранной ёмкости"><tbody>{documentRow(
              'Ярлык ёмкости',
              extra.spi,
              data.extraVersions?.find(item => current(item) && item.ownerId === extra.spi) ?? active.find(item => item.ownerId === extra.spi),
              extra,
            )}</tbody></table></div>
          </section>}
          {history.length > 0 && <section className="registry documents-register">
            <header><h2>История заменённых версий</h2><small>Хранятся для просмотра</small></header>
            <div className="table-scroll"><table aria-label="История заменённых версий"><thead><tr><th>Документ</th><th>Номер / версия</th><th>Актуальность</th><th>Действия</th></tr></thead>
              <tbody>{history.map(version => <tr key={version.id}>
                <td>{titleOf(version)}</td><td><span className="mono">{version.number}</span><small>Версия {version.version}</small></td>
                <td><span className="status doc-neutral">Заменён</span></td>
                <td>{version.generation === 'generated' ? <button ref={node => {
                  if (node) previewTriggerRefs.current.set(version.id, node);
                  else previewTriggerRefs.current.delete(version.id);
                }} onClick={() => showPdf(version)}>Просмотреть PDF</button> : generationLabels[version.generation]}</td>
              </tr>)}</tbody></table></div>
          </section>}
          {relevant.some(version => version.generation === 'generation_failed') && <p className="notice error">Ошибка формирования PDF. Повторите формирование в строке документа.</p>}
          {replaced && !data.readyForReconciliation && <p className="notice warning">Готовность к передаче сброшена. Сформируйте и подтвердите печать актуальных версий.</p>}
          {data.transferred ? <p className="notice success">Вывоз передан. Комплект доступен в <a className="context-link" href={'#archive/' + encodeURIComponent(data.departureId)}>архиве</a>.</p> : !data.manifestEligible ? <div className="notice warning document-alert">
            <div><strong>Общая накладная пока недоступна</strong><p>{places.length ? 'Заполните или уберите пустые ёмкости. Закройте остальные, чтобы сформировать ф.23а.' : 'В текущем вывозе пока нет физических мест.'}</p></div>
            <a className="control-link" href="#containers/open">Открытые ёмкости</a>
          </div> : !manifest ? <p className="notice doc-info">Состав вывоза готов к формированию ф.23а. Будет создан один документ на закрытые ёмкости.</p> :
            complete && <p className={'notice ' + (data.readyForReconciliation ? 'success' : 'warning')}>{data.readyForReconciliation ? <span>Печать комплекта подтверждена. Для сверки физических мест перейдите в раздел <a className="context-link" href="#dispatch">Вывоз</a>.</span> : 'Комплект сформирован. Для сверки подтвердите печать актуальных документов.'}</p>}
        </>}
      </>}
    {print && <Drawer modal title="Результат печати" busy={busy} close={() => { setPrint(undefined); setError(''); }}>
      <div className="stack print-result">
        <p><strong>{titleOf(print.version)}</strong><br /><span className="mono">{print.version.number}</span> · Версия {print.version.version}</p>
        {print.blocked ? <div className="notice warning">Окно PDF не открылось. Откройте сохранённый PDF через предпросмотр и используйте печать в браузере. Можно зафиксировать сбой открытия.</div> :
          <p>{print.resume ? 'В этой попытке результат ещё не указан. Подтвердите печать после проверки распечатки.' :
            'В открытом PDF выберите печать в браузере. Укажите результат только после проверки распечатки.'}</p>}
        <p><strong>Документ действительно напечатан?</strong></p>
        {error && <p className="notice error" role="alert">{error}</p>}
        <button className="primary" disabled={busy} onClick={() => finishPrint('confirmed')}>Подтвердить успешную печать</button>
        <div className="print-outcomes">
          <button disabled={busy} onClick={() => finishPrint('failed', print.blocked ? 'Окно PDF не открылось' : 'Оператор сообщил об ошибке')}>Сообщить об ошибке</button>
          <button disabled={busy} onClick={() => finishPrint('cancelled')}>Печать отменена</button>
        </div>
        <button className="text-button" disabled={busy} onClick={() => finishPrint('failed', 'Демонстрационный сбой печати')}>Имитировать сбой печати</button>
        <button className="text-button" disabled={busy} onClick={() => setPrint(undefined)}>Закрыть без подтверждения</button>
      </div>
    </Drawer>}
  </div>;
}
