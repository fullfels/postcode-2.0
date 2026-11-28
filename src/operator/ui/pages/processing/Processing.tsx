import { CameraScanner } from './CameraScanner';
import type { ManualRegistration } from '../../../contracts/ManualRegistration';
import { AlertCircle, CheckCircle2, Camera, ScanBarcode, Search } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ContainerDraft, Evaluation, Lookup, Operation, PostalViewService, Route, Shipment } from '../../../contracts/PostalService';

import { Drawer } from '../../components/Drawer';
import { ContainerPicker } from '../../components/ContainerPicker';
import { ContainerForm } from '../../components/ContainerForm';
import { containerErrors } from '../../components/containerErrors';
import { useWorkspaceFocus } from '../../hooks/useWorkspaceFocus';

const origin = { return: 'Возвращаемое', forwarding: 'Досылаемое', accepted: 'Принятое' };
const formatMass = (weight: number) => new Intl.NumberFormat('ru-RU').format(weight) + ' г';
const reasons = {
  invalid_format: 'Неверный формат ШИ. Проверьте символы и повторите ввод.',
  not_found: 'Отправление не найдено. Проверьте ШИ или зарегистрируйте отправление вручную.',
  source_conflict: 'Источники расходятся в разрешении на отправку. Уточните разрешение у источника и повторите поиск.',
  source_unavailable: 'Источник временно недоступен. Повторите поиск того же ШИ.',
};

export function Processing({ service, active = true }: { service: PostalViewService; active?: boolean }) {
  const focusRevision = useWorkspaceFocus(service);
  const scanner = useRef<HTMLInputElement>(null);
  const drawerOriginRef = useRef<HTMLElement | null>(null);
  const drawerFormRef = useRef<HTMLFormElement>(null);
  const cardActionRef = useRef<HTMLButtonElement>(null);
  const inputRevision = useRef(0);
  const [raw, setRaw] = useState('');
  const [lookup, setLookup] = useState<Lookup>();
  const [shipment, setShipment] = useState<Shipment>();
  const [evaluation, setEvaluation] = useState<Evaluation>();
  const [selectedSpi, setSelectedSpi] = useState('');
  const [operations, setOperations] = useState<Operation[]>([]);
  const [placed, setPlaced] = useState<Operation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [manualCatalog, setManualCatalog] = useState<Awaited<ReturnType<PostalViewService['getManualCatalog']>>>();
  const [manualCatalogError, setManualCatalogError] = useState('');
  const [drawer, setDrawer] = useState<'containers' | 'edit' | 'manual' | 'create' | 'camera'>();
  const [createRefresh, setCreateRefresh] = useState(0);
  const [filter, setFilter] = useState('');
  const [compatibleOnly, setCompatibleOnly] = useState(true);
  const [draftSpi, setDraftSpi] = useState('');

  useEffect(() => {
    if (!active) { setDrawer(undefined); setError(''); }
    else scanner.current?.focus();
  }, [active]);

  useEffect(() => {
    if (!active) return;
    let current = true;
    void service.listOperations().then(
      value => { if (current) setOperations(value); },
      () => { if (current) setError('Не удалось загрузить историю.'); },
    );
    if (focusRevision > 0 && !drawer && !pending.current && shipment && !placed) {
      const revision = inputRevision.current;
      const stillCurrent = () => current && inputRevision.current === revision;
      void service.lookup(shipment.spi).then(async fresh => {
        if (!stillCurrent()) return;
        if (fresh.status === 'already_assigned') {
          setLookup(fresh);
          setShipment(undefined);
          setEvaluation(undefined);
          setSelectedSpi('');
          return;
        }
        if (fresh.status === 'found') {
          await evaluate(shipment, evaluation?.route, stillCurrent);
        }
      }, () => {});
    }
    return () => { current = false; };
  }, [service, active, focusRevision]);

  async function evaluate(record: Shipment, route?: Route, stillCurrent = () => true) {
    const next = await service.evaluate(record, route);
    if (!stillCurrent()) return;
    const missingFields = next.missingFields !== undefined
      ? next.missingFields
      : /^\d{6}$/.test(record.postalIndex) && record.missingFields?.length
        ? record.missingFields.filter(field => field !== 'индекс назначения')
        : record.missingFields;
    setShipment(missingFields !== undefined ? { ...record, missingFields } : record);
    setEvaluation(next);
    setSelectedSpi(next.candidates.find(candidate => candidate.compatible)?.spi ?? '');
  }

  const pending = useRef(false);

  async function run(task: () => Promise<void>, fallback = 'Операцию не удалось выполнить. Проверьте данные и повторите попытку.') {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try { await task(); }
    catch { setError(fallback); }
    finally { pending.current = false; setBusy(false); }
  }

  function search(event: FormEvent) {
    event.preventDefault();
    searchRaw(raw);
  }

  function searchRaw(value: string) {
    if (pending.current) return;
    setPlaced(undefined);
    setShipment(undefined);
    setEvaluation(undefined);
    setSelectedSpi('');
    setLookup(undefined);
    const revision = inputRevision.current;
    const stillCurrent = () => inputRevision.current === revision;
    void run(async () => {
      try {
        const result = await service.lookup(value);
        if (!stillCurrent()) return;
        setLookup(result);
        if (result.status === 'found') await evaluate(result.shipment, undefined, stillCurrent);
      } catch (error) {
        if (stillCurrent()) throw error;
      }
    });
  }

  const container = evaluation?.candidates.find(candidate => candidate.spi === selectedSpi);
  function assign(create?: ContainerDraft) {
    if (!evaluation?.previewId || !shipment || (!create && !container?.compatible)) return;
    const revision = inputRevision.current;
    const base = { commandId: crypto.randomUUID(), previewId: evaluation.previewId };
    const destination = create ? { create } : { containerSpi: container!.spi, revision: container!.revision };
    void run(async () => {
      const result = await service.assign({ ...base, ...destination });
      if (result.status !== 'assigned') {
        if (result.status === 'already_assigned') {
          const fresh = await service.lookup(shipment.spi).catch(() => undefined);
          if (fresh?.status === 'already_assigned') {
            if (drawerFormRef.current) delete drawerFormRef.current.dataset.unsaved;
            drawerOriginRef.current = scanner.current;
            setDrawer(undefined);
            setLookup(fresh);
            setShipment(undefined);
            setEvaluation(undefined);
            setSelectedSpi('');
            setError('');
            return;
          }
        }
        await evaluate(shipment, evaluation.route);
        if (create) setCreateRefresh(value => value + 1);
        setError(containerErrors[result.status]);
        return;
      }
      drawerOriginRef.current = scanner.current;
      setDrawer(undefined);
      setPlaced(result.operation);
      setShipment(undefined);
      setEvaluation(undefined);
      setLookup(undefined);
      if (inputRevision.current === revision) setRaw('');
      setOperations(previous => [result.operation, ...previous.filter(item => item.shipment.spi !== result.operation.shipment.spi)]);
      requestAnimationFrame(() => scanner.current?.focus());
    });
  }

  useEffect(() => {
    if (drawer !== 'manual') return;
    let active = true;
    setManualCatalog(undefined);
    setManualCatalogError('');
    const request = service.getManualCatalog();
    void request.then(value => { if (active) setManualCatalog(value); }, error => {
      if (active) setManualCatalogError(error instanceof Error ? error.message : 'Не удалось загрузить справочник ручного ввода.');
    });
    return () => { active = false; };
  }, [drawer, service]);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const postalIndex = String(fields.get('postalIndex')).trim();
    void run(async () => {
      if (drawer === 'edit' && shipment) {
        await evaluate({ ...shipment, postalIndex });
        delete form.dataset.unsaved;
        setDrawer(undefined);
      } else {
        if (!manualCatalog) return;
        const value = <T extends string>(options: { code: T }[], key: string, label: string): T => {
          const selected = options.find(option => option.code === fields.get(key));
          if (!selected) throw new Error(`Выберите поле «${label}».`);
          return selected.code;
        };
        if (fields.get('confirmed') !== 'on') {
          setError('Подтвердите основание допуска перед сохранением.');
          return;
        }
        const weightG = Number(fields.get('weightG'));
        if (!Number.isSafeInteger(weightG) || weightG <= 0) {
          setError('Масса должна быть целым положительным числом граммов.');
          return;
        }
        let input: ManualRegistration;
        try {
          input = {
            spi: String(fields.get('spi')).trim().toUpperCase(),
            origin: value(manualCatalog.origin, 'origin', 'Происхождение'),
            kind: value(manualCatalog.kind, 'kind', 'Вид'),
            category: value(manualCatalog.category, 'category', 'Категория'),
            weightG,
            postalIndex,
            countryCode: value(manualCatalog.countryCode, 'countryCode', 'Код страны'),
            permissionGrounds: { operatorConfirmed: true, basisCode: value(manualCatalog.basisCode, 'basisCode', 'Основание допуска') },
          };
        } catch (validationFailure) {
          setError(validationFailure instanceof Error ? validationFailure.message : 'Проверьте обязательные поля карточки.');
          return;
        }
        let result: Lookup;
        try {
          result = await service.saveManual(input);
        } catch (failure) {
          setError(failure instanceof Error && failure.message ? failure.message :
            'Ручная карточка не сохранена. Проверьте ШИ, реквизиты и подтверждение допуска.');
          return;
        }
        if (result.status !== 'found') {
          setError(
            result.status === 'already_assigned'
              ? `Отправление уже вложено в ёмкость ${result.containerSpi}.`
              : result.status === 'unsupported_record'
                ? result.reason
                : reasons[result.status],
          );
          return;
        }
        delete form.dataset.unsaved;
        setLookup(result);
        setRaw(result.shipment.spi);
        await evaluate(result.shipment);
        drawerOriginRef.current = null;
        setDrawer(undefined);
        requestAnimationFrame(() => (cardActionRef.current ?? scanner.current)?.focus());
      }
    });
  }

  function openDrawer(next: NonNullable<typeof drawer>, trigger?: HTMLElement | null) {
    drawerOriginRef.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setError('');
    setDrawer(next);
  }

  function closeDrawer() {
    if (drawer === 'manual' && drawerFormRef.current?.dataset.unsaved === 'true') {
      if (!window.confirm('В ручной карточке есть несохранённые изменения. Закрыть без сохранения?')) return;
    }
    if (drawerFormRef.current) delete drawerFormRef.current.dataset.unsaved;
    setDrawer(undefined);
    setError('');
  }

  function openContainers(trigger?: HTMLElement | null) {
    drawerOriginRef.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setError('');
    setFilter('');
    setCompatibleOnly(true);
    setDraftSpi(selectedSpi);
    setDrawer('containers');
  }

  return <div className="processing" hidden={!active}>
    <h1>Обработка отправлений</h1>
    {drawer === 'camera' && <CameraScanner close={() => {
      closeDrawer();
      scanner.current?.focus();
      requestAnimationFrame(() => scanner.current?.focus());
    }} detected={spi => {
      closeDrawer();
      inputRevision.current += 1;
      setRaw(spi);
      searchRaw(spi);
      scanner.current?.focus();
      requestAnimationFrame(() => scanner.current?.focus());
    }} />}
    <form className="scanner" onSubmit={search}>
      <label htmlFor="spi">Штриховой идентификатор</label>
      <div className="scan-row">
        <div className="scan-field"><ScanBarcode /><input id="spi" ref={scanner} value={raw} onChange={event => {
          inputRevision.current += 1;
          setRaw(event.target.value);
          setLookup(undefined);
          setShipment(undefined);
          setEvaluation(undefined);
          setPlaced(undefined);
          setError('');
        }}
          autoComplete="off" spellCheck={false} placeholder="Отсканируйте или введите ШИ" /></div>
        <button className="primary" disabled={busy}>{busy ? 'Подождите…' : 'Найти'}</button>
        <button type="button" className="camera-button" aria-label="Сканировать камерой" title="Сканировать камерой" disabled={busy}
          onClick={event => openDrawer('camera', event.currentTarget)}><Camera size={20} aria-hidden="true" /></button>
      </div>
      <small role="status">{lookup?.status === 'found'
        ? (shipment?.source === 'manual'
          ? 'Ручная регистрация · сведения сохранены'
          : shipment?.missingFields?.length
            ? 'Источник: тестовая база · требуются уточнения реквизитов'
            : 'Источник: тестовая база · сведения получены')
        : lookup?.status === 'unsupported_record'
          ? 'Источник: тестовая база · запись с неполными или неподдерживаемыми реквизитами'
          : lookup?.status === 'source_unavailable'
            ? 'Источник временно недоступен · повторите поиск'
            : lookup?.status === 'not_found'
              ? 'Отправление отсутствует в базе · доступна ручная регистрация'
              : lookup?.status === 'invalid_format'
                ? 'Неверный формат ШИ'
                : 'Готово к сканированию · Enter — найти отправление'}</small>
    </form>

    {error && !drawer && <div className="notice error" role="alert"><AlertCircle />{error}</div>}
    {shipment && evaluation ? <div className="split">
      <div className="stack">
        <section className="card">
          <h2>Сведения об отправлении</h2>
          <p className="mono record-spi">{shipment.spi}</p>
          <dl className="fields">
            {Object.entries({
              'Источник': shipment.source === 'manual' ? 'Ручная регистрация' : 'Тестовая база', 'Происхождение': origin[shipment.origin],
              'Вид': shipment.kind, 'Категория': shipment.category, 'Разряд': shipment.rankLabel ?? 'Без разряда', 'Классификация': shipment.classificationLabel ?? 'Внутреннее',
              'Способ пересылки': shipment.transportLabel ?? 'Наземный', 'Масса': formatMass(shipment.weightG), 'Индекс назначения': shipment.postalIndex || 'Не указан',
            }).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
          </dl>
          {shipment.synthetic && <small>Карточка содержит синтетические демореквизиты.</small>}
          {!!shipment.missingFields?.length && <p>Уточните поля: {shipment.missingFields.join(', ')}.</p>}
          {shipment.conflictOptions?.length ? <fieldset className="stack">
            <legend>Сверьте индекс по источникам</legend>
            {shipment.conflictOptions.map(option => <button key={option.postalIndex} type="button" disabled={busy}
              onClick={() => void run(() => evaluate({ ...shipment, postalIndex: option.postalIndex }))}>
              {option.postalIndex} · {option.sourceLabel}
            </button>)}
          </fieldset> : <button ref={cardActionRef} type="button" onClick={event => openDrawer('edit', event.currentTarget)}>Изменить реквизиты</button>}
        </section>
        <section className="card admission">
          {evaluation.status === 'blocked' ? <div className="notice error"><AlertCircle />{evaluation.reason ?? 'Отправка запрещена. Подтвердите истечение срока хранения по источнику.'}</div> :
            <><span className="status"><CheckCircle2 />Разрешено к отправке</span><p>{evaluation.reason || 'Допуск разрешён. Реквизиты проверены.'}</p></>}
        </section>
      </div>
      <section className="card recommendation">
        <h2>Куда вложить отправление</h2>
        {evaluation.status !== 'blocked' && <span className="status"><CheckCircle2 />Разрешено к отправке</span>}
        {evaluation.status === 'no_route' && <p className="notice warning">Маршрут не найден. Сверьте индекс назначения и повторите проверку.</p>}
        {evaluation.routes.length > 1 && <label className="form-field">Пара направлений
          <select value={evaluation.route ? routeKey(evaluation.route) : ''} disabled={busy} onChange={event => {
            const pair = evaluation.routes.find(item => routeKey(item) === event.target.value);
            void run(() => evaluate(shipment, pair));
          }}>
            <option value="">Выберите пару направлений</option>
            {evaluation.routes.map(pair => <option key={routeKey(pair)} value={routeKey(pair)}>{pair.containerDirection} / {pair.manifestDirection}</option>)}
          </select></label>}
        {evaluation.route && <RoutePair pair={evaluation.route} />}
        {container && <>
          <dl className="container-id"><dt>ШИ ёмкости</dt><dd className="mono">{container.spi}</dd><dt>{container.tare} · {container.model}</dt></dl>
          <div className="mass-meter">
            <dl className="mass">
              <div><dt>Сейчас</dt><dd>{formatMass(container.grossG)}</dd></div>
              <div><dt>После вложения</dt><dd><strong>{formatMass(container.grossG + shipment.weightG)}</strong></dd></div>
              <div><dt>Предел</dt><dd>{formatMass(container.limitG)}</dd></div>
            </dl>
            <progress value={container.grossG + shipment.weightG} max={container.limitG} aria-label="Брутто после вложения" />
            <small>Запас: {formatMass(container.limitG - container.grossG - shipment.weightG)}</small>
          </div>
        </>}
        {evaluation.rejections?.map(item => <p className="notice warning" key={item.spi}>
          Ёмкость {item.spi}: {formatMass(item.currentGrossG)} → {formatMass(item.expectedGrossG)} при пределе {formatMass(item.maxGrossG)}. Выберите другую ёмкость или тару.
        </p>)}
        {evaluation.route && !container && <p className="notice warning">{evaluation.canCreate
          ? 'Открытая совместимая ёмкость не найдена. Выберите новую тару.'
          : 'Подходящей тары нет. Сверьте массу и реквизиты отправления.'}</p>}
        {evaluation.route && evaluation.canCreate && <button onClick={event => openDrawer('create', event.currentTarget)}>Открыть новую ёмкость</button>}
        {evaluation.route && evaluation.candidates.length > 0 && <button onClick={event => openContainers(event.currentTarget)}>Выбрать другую ёмкость</button>}
        {container && <button className="primary" disabled={busy} onClick={() => assign()}>Подтвердить вложение</button>}
      </section>
    </div> : <div className="split">
    <section className="empty">
      <h2>Текущее отправление</h2>
      {placed ? <div className="notice success" role="status"><CheckCircle2 /><span>Отправление <b className="mono">{placed.shipment.spi}</b> вложено в ёмкость <b className="mono">{placed.container.spi}</b>. <a className="context-link" href={'#containers/' + placed.container.spi}>Просмотреть состав ёмкости</a></span></div> :
        lookup && lookup.status !== 'found' ? lookup.status === 'unsupported_record' ? <div className="stack">
          <div className="notice error" role="alert"><AlertCircle /><div>
            <strong>Запись найдена в базе, но непригодна к обработке</strong>
            <p>{lookup.reason}</p>
          </div></div>
          {lookup.record && <dl className="fields">
            <div><dt>Строка базы</dt><dd>{lookup.record.sourceRow}</dd></div>
            <div><dt>Происхождение</dt><dd>{origin[lookup.record.origin]}</dd></div>
            <div><dt>Вид</dt><dd>{lookup.record.kindLabel}</dd></div>
            <div><dt>Группа видов</dt><dd>{lookup.record.group ?? 'Не определена'}</dd></div>
            <div><dt>Категория</dt><dd>{lookup.record.categoryLabel}</dd></div>
            <div><dt>Способ пересылки</dt><dd>{lookup.record.transportLabel}</dd></div>
            <div><dt>Масса</dt><dd>{formatMass(lookup.record.weightG)}</dd></div>
          </dl>}
        </div> : <div className="notice error" role="alert"><AlertCircle />
          {lookup.status === 'already_assigned' ? <span>Отправление уже вложено в ёмкость <b className="mono">{lookup.containerSpi}</b>. <a className="context-link" href={'#containers/' + lookup.containerSpi}>Открыть ёмкость</a></span> : reasons[lookup.status]}</div> :
          <div className="empty-message"><ScanBarcode /><h3>{busy ? 'Поиск отправления' : 'Ожидание сканирования'}</h3>
            <p>Текущее отправление отсутствует. Отсканируйте ШИ для начала обработки.</p></div>}
      {(!lookup || lookup.status === 'not_found') && !placed && <button onClick={event => openDrawer('manual', event.currentTarget)}>Зарегистрировать вручную</button>}
    </section>
      {!placed && <section className="card recommendation">
        <h2>Куда вложить отправление</h2>
        <div className="empty-message">
          <Search />
          <h3>Ёмкость ещё не подобрана</h3>
          <p>Рекомендация появится после поиска отправления и проверки допуска.</p>
          <button disabled title="Создание ёмкости пока недоступно">Открыть ёмкость</button>
        </div>
        <button disabled>Подтвердить вложение</button>
      </section>}
    </div>}

    <section className="history">
      <h2>Последние операции</h2>
      <div className="table-scroll"><table><thead><tr>{['ШИ отправления', 'Происхождение', 'Направление ёмкости', 'ШИ ёмкости', 'Результат'].map(title => <th scope="col" key={title}>{title}</th>)}</tr></thead>
        <tbody>{operations.length ? operations.map((item, index) => <tr key={item.shipment.spi + index}>
          <td className="mono">{item.shipment.spi}</td><td>{origin[item.shipment.origin]}</td>
          <td className="mono">{item.container.route.containerDirection}</td><td className="mono">{item.container.spi}</td><td><span className="status">Вложено</span></td>
        </tr>) : <tr><td colSpan={5}>Операций пока нет</td></tr>}</tbody></table></div>
    </section>

    {drawer === 'containers' && evaluation && shipment && <Drawer wide title="Выбрать ёмкость" close={closeDrawer} returnFocusTo={() => drawerOriginRef.current ?? scanner.current}>
      <label className="form-field">Поиск по ШИ ёмкости<input value={filter} onChange={event => setFilter(event.target.value)} /></label>
      <label className="check"><input type="checkbox" checked={compatibleOnly} onChange={event => setCompatibleOnly(event.target.checked)} />Только совместимые ёмкости</label>
      <ContainerPicker candidates={evaluation.candidates.filter(item => item.spi.includes(filter.trim()) && (!compatibleOnly || item.compatible))}
        selected={draftSpi} select={setDraftSpi} weight={shipment.weightG} />
      {evaluation.canCreate && <button onClick={() => { setError(''); setDrawer('create'); }}>Открыть новую ёмкость</button>}
      <footer><button onClick={closeDrawer}>Отмена</button><button className="primary" disabled={!draftSpi} onClick={() => { setSelectedSpi(draftSpi); closeDrawer(); }}>Выбрать ёмкость</button></footer>
    </Drawer>}
    {drawer === 'create' && shipment && evaluation?.route &&
      <Drawer title="Новая ёмкость" busy={busy} close={closeDrawer} returnFocusTo={() => drawerOriginRef.current ?? scanner.current}>
        <p>После подтверждения создайте ёмкость и вложите отправление физически.</p>
        <ContainerForm service={service} fixedRoute={evaluation.route} refresh={createRefresh} busy={busy} error={error}
          cancel={closeDrawer} submit={assign} label="Создать и подтвердить вложение" />
      </Drawer>}
    {(drawer === 'edit' || drawer === 'manual') && <Drawer key={drawer} title={drawer === 'edit' ? 'Изменить реквизиты' : 'Ручная регистрация'} busy={busy} close={closeDrawer}
      returnFocusTo={() => drawerOriginRef.current ?? cardActionRef.current ?? scanner.current}>
      <form ref={drawerFormRef} className="stack"
        onInput={event => { event.currentTarget.dataset.unsaved = 'true'; }}
        onChange={event => { event.currentTarget.dataset.unsaved = 'true'; }}
        onInvalid={() => setError('Проверьте обязательные поля, целую массу и формат индекса.')} onSubmit={save}>
        {drawer === 'manual' && !manualCatalog && <p role={manualCatalogError ? 'alert' : 'status'}>{manualCatalogError ? manualCatalogError : 'Загрузка справочников…'}</p>}
        {drawer === 'manual' && manualCatalog && <>
          <label className="form-field">ШИ отправления<input name="spi" required defaultValue={lookup?.status === 'not_found' ? lookup.spi : raw.trim().toUpperCase()} pattern="\s*([Ii][Nn][0-9]{12}|[A-Za-z]{2}[0-9]{10}[A-Za-z]{2})\s*" /></label>
          <ManualSelect options={manualCatalog.origin} name="origin" label="Происхождение" initial="return" />
          <ManualSelect options={manualCatalog.kind} name="kind" label="Вид" />
          <ManualSelect options={manualCatalog.category} name="category" label="Категория" />
          <label className="form-field">Масса, г<input type="number" min="1" step="1" name="weightG" required /></label>
          <ManualSelect options={manualCatalog.countryCode} name="countryCode" label="Код страны" initial="643" />
          <ManualSelect options={manualCatalog.basisCode} name="basisCode" label="Основание допуска" />
          <label className="check"><input type="checkbox" name="confirmed" required />Подтверждаю основание допуска</label>
        </>}
        <label className="form-field">Индекс назначения<input name="postalIndex" inputMode="numeric" pattern="[0-9]{6}" required defaultValue={shipment?.postalIndex} /></label>
        {error && <p role="alert" className="notice error">{error}</p>}
        <footer><button type="button" onClick={closeDrawer}>Отмена</button><button className="primary" disabled={busy || (drawer === 'manual' && !manualCatalog)}>Сохранить</button></footer>
      </form>
    </Drawer>}
  </div>;
}

const routeKey = (pair: Route) => pair.containerDirection + '/' + pair.manifestDirection;

function RoutePair({ pair }: { pair: Route }) {
  return <div className="directions">
    <div><span>Направление ёмкости</span><strong>{pair.containerDirection}</strong></div>
    <div><span>Направление накладной</span><strong>{pair.manifestDirection}</strong></div>
  </div>;
}

function ManualSelect({ name, label, options, initial = '' }: {
  name: string; label: string; options: { code: string; label: string }[]; initial?: string;
}) {
  const [value, setValue] = useState(options.some(item => item.code === initial) ? initial : '');
  return <label className="form-field">{label}<select aria-label={label} required name={name} value={value} onChange={event => setValue(event.target.value)}>
    <option value="">Выберите значение</option>
    {options.map(({ code, label: title }) => <option key={code} value={code}>{title}</option>)}
  </select></label>;
}
