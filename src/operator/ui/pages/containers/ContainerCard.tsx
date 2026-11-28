import { useWorkspaceFocus } from '../../hooks/useWorkspaceFocus';
import { PackageOpen, MoreHorizontal, Search } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ContainerCandidate, ContainerCommand, ContainerDetail, PostalViewService, Shipment } from '../../../contracts/PostalService';
import { Drawer } from '../../components/Drawer';
import { ContainerPicker, grams } from '../../components/ContainerPicker';
import { containerErrors } from '../../components/containerErrors';
import { ContainerStatus } from './ContainerStatus';

const originLabels = { return: 'Возвращаемое', forwarding: 'Досылаемое', accepted: 'Принятое' };
type Panel =
  | { type: 'update' | 'close' | 'reopen' | 'discard' }
  | { type: 'remove' | 'move'; shipment: Shipment };

const panelLabels = {
  update: 'Реквизиты тары', close: 'Закрыть ёмкость?', reopen: 'Переоткрыть ёмкость?',
  remove: 'Исключить отправление?', move: 'Перенос отправления', discard: 'Убрать пустую ёмкость?',
};

export function ContainerCard({ service, spi, initialDetail }: { service: PostalViewService; spi: string; initialDetail?: ContainerDetail | undefined }) {
  const focusRevision = useWorkspaceFocus(service);
  const [archiveId, setArchiveId] = useState<string>();
  const [detail, setDetail] = useState<ContainerDetail | null | undefined>(initialDetail);
  const [panel, setPanel] = useState<Panel>();
  const [menu, setMenu] = useState('');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState(initialDetail ? 'Ёмкость создана' : '');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [transferRefresh, setTransferRefresh] = useState(0);
  const lock = useRef(false);
  const hasDetail = useRef(Boolean(initialDetail));
  const headingRef = useRef<HTMLHeadingElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const actionButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const menuRef = useRef<HTMLDivElement>(null);
  const panelReturnFocusRef = useRef<HTMLElement | null>(null);
  const labelLinkRef = useRef<HTMLAnchorElement>(null);
  const updateButtonRef = useRef<HTMLButtonElement>(null);
  const reopenButtonRef = useRef<HTMLButtonElement>(null);
  const formOpen = Boolean(panel);
  hasDetail.current = Boolean(detail);

  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (menuRef.current?.contains(target) || actionButtonRefs.current.get(menu)?.contains(target))) return;
      setMenu('');
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [menu]);

  useEffect(() => {
    // Keep the displayed revision and the confirmation together while the form is open.
    if (formOpen) return;
    let active = true;
    void service.getArchiveForContainer(spi).then(id => { if (active) setArchiveId(id); }, () => {});
    if (initialDetail && focusRevision === 0 && refresh === 0) return () => { active = false; };
    void service.getContainer(spi).then(value => {
      if (active) { setError(''); setDetail(value ?? null); }
    }, () => {
      if (active && !hasDetail.current) { setDetail(null); setError('Не удалось загрузить ёмкость.'); }
    });
    return () => { active = false; };
  }, [service, spi, focusRevision, refresh, initialDetail, formOpen]);

  if (!detail) return <div className="containers-page"><a className="back-link" href="#containers">‹ Все ёмкости</a>
    <p role={detail === null ? 'alert' : 'status'}>{error || (detail === null ? 'Ёмкость не найдена.' : 'Загрузка ёмкости…')}</p>
    {detail === null && error && <button type="button" onClick={() => setRefresh(value => value + 1)}>Обновить</button>}</div>;
  const { container, shipments, tareRequirements, unresolvedShipmentSpis = [] } = detail;
  const itemCount = shipments.length + unresolvedShipmentSpis.length;
  const unresolved = unresolvedShipmentSpis.filter(item => item.includes(search.trim().toUpperCase()));
  const isOpen = container.status === 'open';
  const gross = container.measuredGrossG ?? container.grossG;
  const visible = shipments.filter(item => item.spi.includes(search.trim().toUpperCase()));

  function show(next: Panel, trigger?: HTMLElement | null) {
    panelReturnFocusRef.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setMenu('');
    setError('');
    setMessage('');
    setPanel(next);
  }
  function dismiss() { setPanel(undefined); setError(''); }

  function resolvePanelFocus() {
    const saved = panelReturnFocusRef.current;
    if (saved && saved.isConnected && !saved.hasAttribute('disabled')) return saved;
    if (panel?.type === 'close') return labelLinkRef.current ?? headingRef.current;
    if (panel?.type === 'reopen') return updateButtonRef.current ?? headingRef.current;
    if (panel?.type === 'remove' || panel?.type === 'move') return searchInputRef.current ?? headingRef.current;
    return reopenButtonRef.current ?? updateButtonRef.current ?? headingRef.current;
  }

  type Change = Exclude<ContainerCommand, { type: 'create' }>;
  type Action<T = Change> = T extends Change ? Omit<T, 'commandId' | 'spi' | 'revision'> : never;
  const staleErrors = new Set(['stale_state', 'closed', 'departure_transferred', 'container_not_empty', 'empty_container', 'incompatible']);
  async function change(action: Action) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await service.changeContainer({ ...action, spi, revision: container.revision, commandId: crypto.randomUUID() });
      if (result.status === 'discarded') {
        dismiss();
        window.location.hash = '#containers';
        return;
      }
      if (result.status !== 'ok') {
        if (staleErrors.has(result.status)) {
          const fresh = await service.getContainer(spi).catch(() => undefined);
          if (fresh === undefined) {
            dismiss();
            setDetail(null);
            setError('Ёмкость удалена или недоступна.');
            return;
          }
          setDetail(fresh);
          if (action.type === 'move') setTransferRefresh(value => value + 1);
        }
        setError(containerErrors[result.status]);
        return;
      }
      setDetail(result.detail);
      setMessage(action.type === 'move' ? 'Отправление перенесено' : action.type === 'remove' ? 'Отправление исключено' :
        action.type === 'close' ? 'Ёмкость закрыта' : action.type === 'reopen' ? 'Ёмкость переоткрыта' : 'Реквизиты сохранены');
      dismiss();
    } catch {
      setError('Не удалось выполнить операцию. Повторите попытку.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!panel || panel.type === 'move') return;
    const values = new FormData(event.currentTarget);
    switch (panel.type) {
      case 'update': return change({ type: 'update', tareNumber: String(values.get('tareNumber')), sealNumber: String(values.get('sealNumber')) });
      case 'close': {
        const measured = String(values.get('measured')).trim();
        return change({ type: 'close', measuredGrossG: measured && !/^\d+$/.test(measured) ? NaN : measured ? Number(measured) : undefined,
          tareNumber: String(values.get('tareNumber')), sealNumber: String(values.get('sealNumber')) });
      }
      case 'remove': return change({ type: 'remove', shipmentSpi: panel.shipment.spi });
      case 'reopen': return change({ type: 'reopen' });
      case 'discard': return change({ type: 'discard' });
    }
  }

  const requisites = [
    ['Вид тары', container.tare], ['Модель', container.model], ['Номер тары', container.tareNumber || 'Не указан'],
    ['Номер пломбы', container.sealNumber || 'Не указан'], ['Расчётная масса', grams(container.grossG)],
    ['Измеренная масса', container.measuredGrossG === undefined ? 'Не указана' : grams(container.measuredGrossG)],
  ];
  return <div className="containers-page">
    <a className="back-link" href="#containers">‹ Все ёмкости</a>
    <div className="container-heading">
      <div className="container-title"><h1 ref={headingRef} tabIndex={-1}>Ёмкость <span className="mono">{spi}</span></h1><ContainerStatus status={container.status} /></div>
      {isOpen ? <div className="close-container-action"><button className="primary" disabled={!itemCount} onClick={event => show({ type: 'close' }, event.currentTarget)}>Закрыть ёмкость</button>
        {!itemCount && <><small>Вложите отправление или уберите пустую тару из вывоза.</small>
          <button onClick={event => show({ type: 'discard' }, event.currentTarget)}>Убрать пустую ёмкость</button></>}</div> :
        container.status === 'closed' ? <a ref={labelLinkRef} className="primary-link" href={'#documents/' + spi}>Ярлык и печать</a> :
          archiveId && <a className="primary-link" href={'#archive/' + encodeURIComponent(archiveId)}>Открыть архив</a>}
    </div>
    {message && <div className="notice success" role="status">
      {message === 'Ёмкость закрыта' ? <span><strong>Ёмкость успешно закрыта.</strong> Для формирования и печати ярлыка перейдите в раздел <a className="context-link" href={'#documents/' + spi}>Документы</a>.</span> : message}
    </div>}
    <section className="card container-summary">
      <dl className="summary-fields"><div><dt>Направление ёмкости</dt><dd className="mono">{container.route.containerDirection}</dd></div>
        <div><dt>Направление накладной</dt><dd className="mono">{container.route.manifestDirection}</dd></div>
        <div><dt>Вид вложения</dt><dd>{container.contents}</dd></div><div><dt>Вид / модель тары</dt><dd>{container.tare} / {container.model}</dd></div></dl>
      <div className="summary-mass"><div><small>{container.measuredGrossG === undefined ? 'Расчётная масса брутто' : 'Измеренная масса брутто'}</small><br /><strong>{grams(gross)} / {grams(container.limitG)}</strong></div>
        <progress value={gross} max={container.limitG} aria-label="Заполнение ёмкости" /><small>Запас {grams(container.limitG - gross)}</small><small>Пустая тара: {grams(container.emptyTareG)}</small></div>
    </section>

    <div className="container-workspace">
      <section className="card composition">
        {!itemCount ? <div className="empty-composition"><PackageOpen aria-hidden="true" />
          <strong>В ёмкости пока нет отправлений</strong>
          {isOpen && <p>Для добавления отправлений перейдите в раздел <a className="context-link" href="#processing">Обработка</a>.</p>}
        </div> : <>
        <div className="container-heading"><h2>Состав ёмкости</h2><small>Отправлений: {itemCount}</small></div>
        <label className="search-control"><Search /><input ref={searchInputRef} aria-label="Найти отправление по ШИ" placeholder="Найти отправление по ШИ" disabled={!itemCount} value={search} onChange={event => setSearch(event.target.value)} /></label>
        <div className="table-scroll composition-scroll"><table aria-label="Состав ёмкости"><thead><tr>
          {['ШИ отправления', 'Происхождение', 'Вид', 'Категория', 'Масса', ...(isOpen ? ['Действия'] : [])].map(label => <th key={label}>{label}</th>)}
        </tr></thead><tbody>{visible.map(item => <tr key={item.spi}>
          <td className="mono">{item.spi}</td><td>{originLabels[item.origin]}</td><td>{item.kind}</td><td>{item.category}</td><td>{grams(item.weightG)}</td>
          {isOpen && <td><button ref={node => { if (node) actionButtonRefs.current.set(item.spi, node); else actionButtonRefs.current.delete(item.spi); }}
            className="icon more" aria-label={'Действия с ' + item.spi} aria-expanded={menu === item.spi}
            onClick={() => setMenu(menu === item.spi ? '' : item.spi)}><MoreHorizontal /></button>
            {menu === item.spi && <div ref={menuRef} className="row-actions" onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                const trigger = actionButtonRefs.current.get(item.spi);
                setMenu('');
                trigger?.focus();
                return;
              }
              const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              if (event.key === 'ArrowDown') { event.preventDefault(); items[(index + 1) % items.length]?.focus(); }
              else if (event.key === 'ArrowUp') { event.preventDefault(); items[(index - 1 + items.length) % items.length]?.focus(); }
              else if (event.key === 'Home') { event.preventDefault(); items[0]?.focus(); }
              else if (event.key === 'End') { event.preventDefault(); items.at(-1)?.focus(); }
            }}>
              <button onClick={() => show({ type: 'remove', shipment: item }, actionButtonRefs.current.get(item.spi))}>Исключить</button>
              <button onClick={() => show({ type: 'move', shipment: item }, actionButtonRefs.current.get(item.spi))}>Перенести</button>
            </div>}</td>}
        </tr>)}{unresolved.map(item => <tr key={item}><td className="mono">{item}</td><td colSpan={isOpen ? 5 : 4}>Реквизиты отправления недоступны в общем контракте</td></tr>)}
        {!visible.length && !unresolved.length && <tr><td colSpan={isOpen ? 6 : 5}>Отправления не найдены</td></tr>}</tbody></table></div>
        <footer><small>Показано {visible.length + unresolved.length} из {itemCount}</small><small>Масса вложений: {grams(container.grossG - container.emptyTareG)}</small></footer></>}
      </section>
      <section className="card requisites"><h2>Реквизиты тары</h2>
        <dl>{requisites.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        {isOpen ? <><small>При закрытии можно указать измеренную массу.</small><button ref={updateButtonRef} onClick={event => show({ type: 'update' }, event.currentTarget)}>Изменить реквизиты</button>
          </> :
          container.status === 'closed' ? <><small>Для изменения состава переоткройте ёмкость.</small><button ref={reopenButtonRef} onClick={event => show({ type: 'reopen' }, event.currentTarget)}>Переоткрыть ёмкость</button></> :
            <p className="notice warning">Ёмкость передана. Состав и реквизиты зафиксированы.</p>}
      </section>
    </div>

    {panel?.type === 'move' && <Transfer service={service} detail={detail} shipment={panel.shipment} error={error} busy={busy}
      refreshSignal={transferRefresh} returnFocusTo={resolvePanelFocus}
      dismiss={dismiss} confirm={target => change({ type: 'move', shipmentSpi: panel.shipment.spi, target })} />}
    {panel && panel.type !== 'move' && <Drawer modal={panel.type !== 'update'} title={panelLabels[panel.type]} close={dismiss} busy={busy} returnFocusTo={resolvePanelFocus}>
      <form className="stack" onChange={event => { event.currentTarget.dataset.unsaved = 'true'; }} onSubmit={confirm}>
        <p className="mono">{spi} · {container.tare}</p>
        {panel.type === 'update' && <>
          <label className="form-field">Номер тары{!tareRequirements?.requiresTareNumber && ' — при наличии'}<input required={tareRequirements?.requiresTareNumber} name="tareNumber" defaultValue={container.tareNumber} /></label>
          <label className="form-field">Номер пломбы{!tareRequirements?.requiresSealNumber && ' — при наличии'}<input required={tareRequirements?.requiresSealNumber} name="sealNumber" defaultValue={container.sealNumber} /></label>
        </>}
        {panel.type === 'discard' && <p>Пустая ёмкость будет исключена из текущего вывоза.</p>}
        {panel.type === 'remove' && <p>Отправление <b className="mono">{panel.shipment.spi}</b> станет доступно для повторной обработки.</p>}
        {panel.type === 'close' && <>
          <p>Отправлений: {itemCount} · расчётное брутто: {grams(container.grossG)}.</p>
          <label className="form-field">Номер тары{!tareRequirements?.requiresTareNumber && ' — при наличии'}<input required={tareRequirements?.requiresTareNumber} name="tareNumber" defaultValue={container.tareNumber} /></label>
          <label className="form-field">Номер пломбы{!tareRequirements?.requiresSealNumber && ' — при наличии'}<input required={tareRequirements?.requiresSealNumber} name="sealNumber" defaultValue={container.sealNumber} /></label>
          <label className="form-field">Измеренное брутто, г — необязательно<input name="measured" inputMode="numeric" /></label>
          <small>Допустимо от {grams(container.grossG)} до {grams(container.limitG)}. Если поле пустое, используется расчётная масса.</small>
          <p>Проверьте физический состав и реквизиты тары.</p>
        </>}
        {panel.type === 'reopen' && <p className="notice warning">Измеренная масса будет сброшена. Ярлык и ф.23а потребуют обновления, а вывоз — повторной сверки с водителем.</p>}
        {error && <p className="notice error" role="alert">{error}</p>}
        <footer className="actions"><button type="button" onClick={dismiss} disabled={busy}>Отмена</button>
          <button className="primary" disabled={busy}>{panel.type === 'update' ? 'Сохранить реквизиты' : panel.type === 'close' ? 'Закрыть ёмкость' : panel.type === 'reopen' ? 'Переоткрыть ёмкость' : panel.type === 'discard' ? 'Убрать пустую ёмкость' : 'Исключить отправление'}</button></footer>
      </form>
    </Drawer>}
  </div>;
}

function Transfer({ service, detail, shipment, busy, error, refreshSignal, returnFocusTo, dismiss, confirm }: {
  service: PostalViewService; detail: ContainerDetail; shipment: Shipment; busy: boolean; error: string;
  refreshSignal: number; returnFocusTo(): HTMLElement | null;
  dismiss(): void; confirm(target: { spi: string; revision: number }): void;
}) {
  const focusRevision = useWorkspaceFocus(service);
  const [candidates, setCandidates] = useState<ContainerCandidate[]>();
  const [refresh, setRefresh] = useState(0);
  const [readError, setReadError] = useState('');
  const [query, setQuery] = useState('');
  const [only, setOnly] = useState(true);
  const [spi, setSpi] = useState('');
  const source = detail.container;
  useEffect(() => {
    let active = true;
    setReadError('');
    void service.getTransferCandidates(source.spi, shipment.spi).then(value => {
      if (!active) return;
      setCandidates(value);
      setSpi(current => (current && value.some(item => item.spi === current && item.compatible) ? current : ''));
    }, () => { if (active) setReadError('Не удалось загрузить целевые ёмкости.'); });
    return () => { active = false; };
  }, [service, source.spi, source.revision, shipment.spi, refresh, refreshSignal, focusRevision]);
  const selected = candidates?.find(item => item.spi === spi && item.compatible);

  return <Drawer wide title="Перенос отправления" close={dismiss} busy={busy} returnFocusTo={returnFocusTo}>
    <div className="stack transfer-body">
      <p>Выберите совместимую ёмкость и физически перенесите отправление.</p>
      <div className="transfer-details"><strong className="mono">{shipment.spi}</strong> · {originLabels[shipment.origin]} · {grams(shipment.weightG)}
        <br /><small>Исходная: {source.spi} · после исключения {grams(source.grossG - shipment.weightG)}</small></div>
      <p>Направления: <span className="mono">{source.route.containerDirection} / {source.route.manifestDirection}</span></p>
      <div className="registry-filters"><label className="search-control"><Search /><input aria-label="Поиск по ШИ ёмкости" placeholder="Поиск по ШИ ёмкости" value={query} onChange={event => setQuery(event.target.value)} /></label>
        <label className="check"><input type="checkbox" checked={only} onChange={event => setOnly(event.target.checked)} />Только совместимые ёмкости</label></div>
      {readError ? <p role="alert">{readError}</p> : candidates ?
        <ContainerPicker candidates={candidates.filter(item => item.spi.includes(query.trim()) && (!only || item.compatible))}
          selected={spi} select={setSpi} weight={shipment.weightG} transfer /> : <p role="status">Загрузка ёмкостей…</p>}
      {candidates && !candidates.some(item => item.compatible) && <p className="notice warning">Перенос недоступен. Среди открытых ёмкостей нет подходящей по направлениям, виду вложения и массе.</p>}
      {selected && <p className="notice warning">Физически переместите отправление перед подтверждением. Целевая масса: {grams(selected.grossG + shipment.weightG)}.</p>}
      {error && <div><p className="notice error" role="alert">{error}</p><button onClick={() => { setCandidates(undefined); setSpi(''); setRefresh(value => value + 1); }}>Обновить список</button></div>}
    </div>
    <footer><button onClick={dismiss} disabled={busy}>Отмена</button><button className="primary" disabled={!selected || busy}
      onClick={() => { if (selected) confirm({ spi: selected.spi, revision: selected.revision }); }}>Подтвердить перенос</button></footer>
  </Drawer>;
}
