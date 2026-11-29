import { useWorkspaceFocus } from '../../hooks/useWorkspaceFocus';
import { useEffect, useState } from 'react';
import type { ArchiveDetail, ArchiveField, ArchiveQuery, ArchiveResults } from '../../../contracts/Dispatch';
import type { DocumentVersion } from '../../../contracts/Documents';
import type { PostalViewService } from '../../../contracts/PostalService';
import { grams } from '../../components/ContainerPicker';
import { Documents } from '../documents/Documents';
import { printLabels, titleOf } from '../documents/DocumentPreview';
import { moscowTime } from '../dispatch/Dispatch';

const fields: [ArchiveField, string][] = [
  ['all', 'Все поля'], ['departure', 'Вывоз или дата'], ['container', 'ШИ ёмкости'], ['document', 'Номер документа'],
  ['shipment', 'ШИ отправления'], ['tare', 'Номер тары'], ['seal', 'Номер пломбы'], ['direction', 'Направление'],
];
const tabs = [['departures', 'Вывозы'], ['containers', 'Ёмкости'], ['documents', 'Документы']] as const;
type Tab = typeof tabs[number][0];
const path = (id: string, version?: string) => '#archive/' + encodeURIComponent(id) + (version ? '/' + encodeURIComponent(version) : '');
const archiveLink = (id: string, back: string) => path(id) + (back ? '?back=' + encodeURIComponent(back) : '');
const printable = (version: DocumentVersion) => version.generation === 'generated';

export function Archive({ service, id, versionId, params }: { service: PostalViewService; id?: string | undefined; versionId?: string | undefined; params: string }) {
  if (id && versionId) return <Documents key={id + versionId} service={service} archiveId={id} archiveVersion={versionId} archiveParams={params} />;
  if (id) return <ArchiveCard key={id} service={service} id={id} back={new URLSearchParams(params).get('back') ?? ''} />;
  return <ArchiveSearch service={service} params={params} />;
}

function ArchiveSearch({ service, params }: { service: PostalViewService; params: string }) {
  const options = new URLSearchParams(params);
  const tab: Tab = options.get('tab') === 'containers' ? 'containers' : options.get('tab') === 'documents' ? 'documents' : 'departures';
  const [formRoute, setFormRoute] = useState({ params, submittedParams: params, revision: 0 });
  if (formRoute.params !== params) {
    // Keep edits made while the form's own navigation was pending.
    // Links and browser history load the filters from their destination.
    setFormRoute({
      params,
      submittedParams: params,
      revision: formRoute.revision + Number(params !== formRoute.submittedParams),
    });
  }

  function tabLink(next: Tab) {
    const updated = new URLSearchParams(params);
    updated.set('tab', next);
    return '#archive?' + updated;
  }

  return <div className="containers-page archive-page">
    <div><h1>Архив</h1><p>Поиск завершённых вывозов, ёмкостей и документов</p></div>
    <nav className="archive-tabs" aria-label="Раздел архива">{tabs.map(([id, title]) =>
      <a className="context-link" href={tabLink(id)} aria-current={tab === id ? 'page' : undefined} key={id}>{title}</a>)}</nav>
    <form key={formRoute.revision} className="card archive-filters" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const filtered = new URLSearchParams({ tab });
      for (const [name, value] of data) if (String(value).trim()) filtered.set(name, String(value).trim());
      const submittedParams = filtered.toString();
      setFormRoute({ ...formRoute, submittedParams });
      window.location.hash = '#archive?' + submittedParams;
    }}>
      <label className="form-field">Ключ поиска<select name="field" defaultValue={options.get('field') ?? 'all'}>{fields.map(([id, label]) => <option value={id} key={id}>{label}</option>)}</select></label>
      <label className="form-field archive-query">Поиск<input name="q" placeholder="ШИ, номер документа или вывоза" defaultValue={options.get('q') ?? ''} /></label>
      <label className="form-field">Плановая дата от<input type="date" name="from" defaultValue={options.get('from') ?? ''} /></label>
      <label className="form-field">Плановая дата до<input type="date" name="to" defaultValue={options.get('to') ?? ''} /></label>
      <label className="form-field">Направление<input name="direction" inputMode="numeric" placeholder="Все направления" defaultValue={options.get('direction') ?? ''} /></label>
      <div className="actions"><a className="control-link" href={'#archive?tab=' + tab}>Сбросить</a><button className="primary">Найти</button></div>
    </form>
    <ArchiveResultList key={params} service={service} params={params} tab={tab} />
    <p className="notice doc-info">Поиск работает по ШИ, номерам документов, направлению, отправлениям, таре и пломбе. Диапазон относится к плановой дате вывоза. Время передачи показано по Москве.</p>
  </div>;
}

function ArchiveResultList({ service, params, tab }: { service: PostalViewService; params: string; tab: Tab }) {
  const focusRevision = useWorkspaceFocus(service);
  const options = new URLSearchParams(params);
  const [data, setData] = useState<ArchiveResults>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const p = new URLSearchParams(params);
    const field = fields.find(([id]) => id === p.get('field'))?.[0];
    const { q: text, from, to, direction } = Object.fromEntries(p);
    const query: ArchiveQuery = { field, text, from, to, direction };
    void service.searchArchive(query).then(value => { if (active) setData(value); }, () => { if (active) setError('Не удалось выполнить поиск в архиве.'); });
    return () => { active = false; };
  }, [params, service, focusRevision]);

  const headings = tab === 'departures' ? ['Вывоз', 'Плановая дата', 'Дата передачи', 'ОПС', 'Мест', 'Накладная', 'Статус', 'Действия'] :
    tab === 'containers' ? ['ШИ ёмкости', 'Направления', 'Вид тары', 'Брутто', 'Вывоз', 'Действия'] :
      ['Документ', 'Номер / версия', 'Дата передачи', 'Актуальность', 'Печать', 'Действия'];
  const count = data?.[tab].length;
  return <section className="registry documents-register">
      <header><h2>{tab === 'departures' ? 'Найденные вывозы' : tab === 'containers' ? 'Найденные ёмкости' : 'Найденные документы'}</h2>
        {count !== undefined && <small role="status">Показано: {count}</small>}</header>
      {error ? <p className="notice error" role="alert">{error}</p> : !data ? <p className="registry-empty" role="status">Поиск в архиве…</p> :
        !count ? <p className="registry-empty">{params && (options.get('q') || options.get('from') || options.get('to') || options.get('direction')) ?
          'Совпадений нет. Измените условия поиска.' : 'Архивных записей пока нет.'}</p> : <div className="table-scroll"><table>
          <thead><tr>{headings.map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{tab === 'departures' ? data.departures.map(item => <tr key={item.id}>
            <td className="mono">{item.id}</td><td>{item.date}</td><td>{moscowTime(item.transferredAt)}</td><td>{item.office}</td><td>{item.totalPlaces}</td>
            <td>{item.manifest ? <><span className="mono">{item.manifest.number}</span><small>Версия {item.manifest.version}</small></> : '—'}</td>
            <td><span className="status">Передано</span></td><td><a className="context-link" href={archiveLink(item.id, params)}>Подробнее</a></td>
          </tr>) : tab === 'containers' ? data.containers.map(({ departureId, snapshot: { container, grossG } }) => <tr key={departureId + ':' + container.spi}>
            <td className="mono">{container.spi}</td><td>{container.route.containerDirection} / {container.route.manifestDirection}</td><td>{container.tare}</td><td>{grams(grossG)}</td>
            <td><a className="context-link mono" href={archiveLink(departureId, params)}>{departureId}</a></td>
            <td><a className="context-link" href={'#containers/' + container.spi}>Открыть состав</a></td>
          </tr>) : data.documents.map(({ departureId, version, transferredAt }) =>
            <DocumentRow key={version.id} id={departureId} version={version} transferredAt={transferredAt} returnQuery={params} />)}</tbody>
        </table></div>}
  </section>;
}

function DocumentRow({ id, version, transferredAt, returnQuery, back }: { id: string; version: DocumentVersion; transferredAt?: string | undefined; returnQuery?: string | undefined; back?: string | undefined }) {
  const last = version.attempts.at(-1);
  const state = version.attempts.some(item => item.status === 'confirmed') ? 'confirmed' : last?.status;
  const query = new URLSearchParams();
  if (returnQuery !== undefined) query.set('returnQuery', returnQuery);
  if (back) query.set('back', back);
  const href = path(id, version.id) + (query.size ? '?' + query : '');
  return <tr><td>{titleOf(version)}<small>{id}</small></td>
    <td><span className="mono">{version.number}</span><small>Версия {version.version}</small></td>
    {transferredAt && <td>{moscowTime(transferredAt)}</td>}
    <td><span className={'status ' + (version.actuality === 'current' ? '' : 'doc-neutral')}>{version.actuality === 'current' ? 'При передаче' : 'Заменён'}</span></td>
    <td>{state ? printLabels[state] : '—'}{version.attempts.length > 0 && <small>Попыток: {version.attempts.length}</small>}</td>
    <td>{printable(version) ? <a className="context-link" href={href}>Просмотреть PDF</a> : 'PDF не сформирован'}</td></tr>;
}

function ArchiveCard({ service, id, back }: { service: PostalViewService; id: string; back: string }) {
  const focusRevision = useWorkspaceFocus(service);
  const [detail, setDetail] = useState<ArchiveDetail | null>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void service.getArchiveDetail(id).then(value => { if (active) setDetail(value ?? null); }, () => { if (active) setError('Не удалось загрузить архивную карточку.'); });
    return () => { active = false; };
  }, [id, service, focusRevision]);
  const snapshot = detail?.snapshot;
  const byTare = new Map<string, number>();
  for (const place of snapshot?.containers ?? []) byTare.set(place.container.tare, (byTare.get(place.container.tare) ?? 0) + 1);
  const versions = [...detail?.documents ?? [], ...detail?.history ?? []];
  return <div className="containers-page archive-page">
    <a className="context-link" href={'#archive' + (back ? '?' + new URLSearchParams(back) : '')}>‹ Все вывозы</a>
    <div><h1>Вывоз <span className="mono">{id}</span></h1>{snapshot && <p>{moscowTime(snapshot.transferredAt)} · ОПС {snapshot.office} · <span className="status">Передано</span></p>}</div>
    {error ? <p className="notice error" role="alert">{error}</p> : !snapshot ? <p role="status">{detail === null ? 'Вывоз не найден' : 'Загрузка архивной карточки…'}</p> : <>
      <section className="card"><dl className="summary-fields"><div><dt>Физических мест</dt><dd>{snapshot.containers.length}</dd></div>
        <div><dt>Состав по видам</dt><dd>{[...byTare].map(([name, count]) => name + ' — ' + count).join(' · ')}</dd></div>
        <div><dt>Документов при передаче</dt><dd>{snapshot.versionIds.length}</dd></div><div><dt>Статус</dt><dd>Передано</dd></div></dl></section>
      <section className="registry documents-register"><header><h2>Состав завершённого вывоза</h2></header>
        <div className="table-scroll"><table><thead><tr>{['ШИ ёмкости', 'Направления', 'Реквизиты тары', 'Брутто', 'Действия'].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{snapshot.containers.map(({ container, grossG }) => <tr key={container.spi}>
            <td className="mono">{container.spi}</td><td>{container.route.containerDirection} / {container.route.manifestDirection}</td>
            <td>{container.tare} / {container.model}<small>Тара: {container.tareNumber || '—'} · Пломба: {container.sealNumber || '—'}</small></td>
            <td>{grams(grossG)}</td><td><a className="context-link" href={'#containers/' + container.spi}>Открыть состав</a></td>
          </tr>)}</tbody></table></div>
      </section>
      <section className="registry documents-register"><header><h2>Документы и история версий</h2></header>
        {versions.length ? <div className="table-scroll"><table aria-label="Архивные документы">
          <thead><tr>{['Документ', 'Номер / версия', 'Актуальность', 'Печать', 'Действия'].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{versions.map(version => <DocumentRow key={version.id} id={id} version={version} back={back} />)}</tbody>
        </table></div> : <p className="registry-empty">Для этого вывоза нет сохранённых PDF.</p>}
      </section>
      <p className="notice doc-info">Состав и версии зафиксированы. Просмотр и повторная печать не меняют завершённый вывоз.</p>
    </>}
  </div>;
}
