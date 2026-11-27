import { useWorkspaceFocus } from '../../hooks/useWorkspaceFocus';
import { ChevronRight, Plus, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Container, ContainerDetail, ContainerDraft, PostalViewService } from '../../../contracts/PostalService';
import { ContainerForm } from '../../components/ContainerForm';
import { grams } from '../../components/ContainerPicker';
import { containerErrors } from '../../components/containerErrors';
import { ContainerCard } from './ContainerCard';

import { ContainerStatus } from './ContainerStatus';

export function Containers({ service, page, office }: { service: PostalViewService; page?: string | undefined; office?: string | undefined }) {
  const [created, setCreated] = useState<ContainerDetail>();
  useEffect(() => {
    if (created && page !== 'new' && page !== created.container.spi) setCreated(undefined);
  }, [page, created]);
  if (page === 'new') return <CreateContainer service={service} onCreated={setCreated} />;
  if (page === 'open') return <Registry key={page} service={service} office={office} initiallyOpen />;
  if (page) return <ContainerCard key={page} service={service} spi={page} initialDetail={created?.container.spi === page ? created : undefined} />;
  return <Registry service={service} office={office} />;
}

function CreateContainer({ service, onCreated }: { service: PostalViewService; onCreated(detail: ContainerDetail): void }) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  async function create(draft: ContainerDraft, markSaved: () => void) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await service.changeContainer({ type: 'create', draft, commandId: crypto.randomUUID() });
      if (result.status === 'ok') {
        onCreated(result.detail);
        markSaved();
        window.location.hash = '#containers/' + result.detail.container.spi;
      } else if (result.status !== 'discarded') {
        setError(result.status === 'departure_transferred'
          ? 'Текущий вывоз передан. Начните новый вывоз перед созданием ёмкости.'
          : containerErrors[result.status]);
        if (result.status === 'stale_state' || result.status === 'departure_transferred') {
          setRefresh(value => value + 1);
        }
      }
    } catch {
      setError('Не удалось создать ёмкость. Повторите попытку.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return <div className="containers-page">
    <a className="back-link" href="#containers">‹ Все ёмкости</a>
    <h1>Новая ёмкость</h1>
    <section className="card container-create">
      <ContainerForm service={service} refresh={refresh} submit={create} busy={busy} error={error} cancel={() => { window.location.hash = '#containers'; }} />
    </section>
  </div>;
}

const tabs = [['all', 'Все'], ['open', 'Открытые'], ['closed', 'Закрытые']] as const;

function Registry({ service, initiallyOpen, office }: { service: PostalViewService; initiallyOpen?: boolean; office?: string | undefined }) {
  const focusRevision = useWorkspaceFocus(service);
  const [records, setRecords] = useState<Container[]>();
  const [error, setError] = useState('');
  const [tab, setTab] = useState<(typeof tabs)[number][0]>(initiallyOpen ? 'open' : 'all');
  const [search, setSearch] = useState('');
  const [tare, setTare] = useState('');
  useEffect(() => {
    let active = true;
    void service.listContainers().then(value => { if (active) setRecords(value.filter(item => item.status !== 'transferred')); }, () => { if (active) setError('Не удалось загрузить реестр ёмкостей.'); });
    return () => { active = false; };
  }, [service, focusRevision]);
  const query = search.trim();
  const matched = records?.filter(item => (!tare || item.tare === tare) &&
    [item.spi, item.route.containerDirection, item.route.manifestDirection].some(value => value.includes(query)));
  const visible = matched?.filter(item => tab === 'all' || item.status === tab);
  const reset = () => { setTab('all'); setSearch(''); setTare(''); };

  return <div className="containers-page">
    <div className="container-heading"><div><h1>Ёмкости</h1><p>Все ёмкости{office && ' ОПС ' + office}</p></div>
      <a className="primary-link" href="#containers/new"><Plus />Новая ёмкость</a>
    </div>
    <section className="registry">
      <div className="registry-tabs" aria-label="Статус ёмкости">{tabs.map(([id, label]) =>
        <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label} {matched?.filter(item => id === 'all' || item.status === id).length ?? 0}</button>
      )}</div>
      <div className="registry-filters">
        <label className="search-control"><Search /><input aria-label="Поиск по ШИ или направлению" placeholder="Поиск по ШИ или направлению" value={search} onChange={event => setSearch(event.target.value)} /></label>
        <select aria-label="Вид тары" value={tare} onChange={event => setTare(event.target.value)}>
          <option value="">Все виды тары</option>{[...new Set(records?.map(item => item.tare))].map(item => <option key={item}>{item}</option>)}
        </select>
        <button onClick={reset}>Сбросить</button>
        {visible && <small role="status">Найдено: {visible.length}</small>}
      </div>
      {error ? <p className="notice error" role="alert">{error}</p> : !records ? <p className="registry-empty" role="status">Загрузка реестра…</p> :
        visible?.length ? <div className="table-scroll"><table>
          <thead><tr>{['ШИ ёмкости', 'Направления', 'Вид вложения', 'Вид тары', 'Масса брутто', 'Статус', 'Действия'].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{visible.map(item => {
            const gross = item.measuredGrossG ?? item.grossG;
            return <tr key={item.spi}>
              <td className="mono">{item.spi}</td>
              <td>Ёмкость <span className="mono">{item.route.containerDirection}</span><br /><small>Накладная <span className="mono">{item.route.manifestDirection}</span></small></td>
              <td>{item.contents}</td><td>{item.tare}</td>
              <td className="registry-mass">{grams(gross)} / {grams(item.limitG)}<progress value={gross} max={item.limitG} aria-label="Заполнение ёмкости" /><small>Запас: {grams(item.limitG - gross)}</small></td>
              <td><ContainerStatus status={item.status} /></td>
              <td><a className="back-link detail-link" aria-label={'Подробнее о ёмкости ' + item.spi} href={'#containers/' + item.spi}>Подробнее <ChevronRight /></a></td>
            </tr>;
          })}</tbody>
        </table></div> :
        <div className="registry-empty"><h2>{records.length ? 'Ёмкости не найдены' : 'Ёмкостей пока нет'}</h2>
          <p>{records.length ? 'Измените запрос или сбросьте фильтры.' : 'Создайте первую ёмкость для исходящих отправлений.'}</p>
          {records.length ? <button onClick={reset}>Сбросить фильтры</button> : <a className="primary-link" href="#containers/new">Создать ёмкость</a>}
        </div>}
      {Boolean(visible?.length) && <footer>Показано {visible?.length} из {records?.length} ёмкостей</footer>}
    </section>
  </div>;
}
