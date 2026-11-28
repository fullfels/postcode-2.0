import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { type SearchResult } from './application/postal.ts';
import type { AssignTarget, CapacityOption, DirectionPair, EvaluateResult, PostalServiceError, SaveManualCommand, Shipment, WorkspaceState } from './contracts/types.ts';
import { loadPostalWorkspace } from './infra/load-data.ts';
import { ManualCard } from './manual-card.tsx';
import { grams, tareNames } from './ui/containers.tsx';
import { Dispatch } from './ui/dispatch.tsx';
import './style.css';

type PostalWorkspace = Awaited<ReturnType<typeof loadPostalWorkspace>>;
type Review = { shipment: Shipment; preview: EvaluateResult; pair?: DirectionPair };

const decisions: Record<string, string> = {
  permission_allowed: 'Допуск подтверждён',
  storage_expired: 'Срок хранения истёк',
  storage_active: 'Срок хранения действует',
  storage_unconfirmed: 'Срок хранения требует подтверждения',
  storage_conflict: 'Дата и признак истечения срока расходятся',
  manual_confirmed: 'Ручное основание допуска подтверждено',
  catalog_unavailable: 'Правила активного вывоза недоступны. Восстановите каталог этой версии.',
  source_permission_denied: 'Источник не подтвердил разрешение',
  field_conflict: 'Выберите значение спорного поля',
  missing_required_fields: 'Заполните обязательные поля',
  source_permission_conflict: 'Конфликт разрешения источника',
  no_plan_match: 'В плане нет подходящего маршрута',
  unclear_international_rule: 'Международный маршрут требует подтверждения правил плана',
};
const pairLabel = (pair: DirectionPair) => pair.containerDirection + ' / ' + pair.manifestDirection;

function App() {
  const [app, setApp] = useState<PostalWorkspace>();
  const [workspace, setWorkspace] = useState<WorkspaceState>();
  const [spi, setSpi] = useState('');
  const [lookup, setLookup] = useState<SearchResult>();
  const [review, setReview] = useState<Review>();
  const [index, setIndex] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const spiInput = useRef<HTMLInputElement>(null);
  const pendingCommand = useRef<{ key: string; id: string } | null>(null);

  useEffect(() => {
    let active = true;
    let loadedWorkspace: PostalWorkspace | undefined;
    void loadPostalWorkspace().then(async loaded => {
      if (!active) {
        loaded.close();
        return;
      }
      loadedWorkspace = loaded;
      const state = await loaded.postal.getWorkspaceState();
      if (active) {
        setApp(loaded);
        setWorkspace(state);
      }
    }).catch((failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message : 'Ошибка загрузки каталогов');
    });
    return () => { active = false; loadedWorkspace?.close(); };
  }, []);

  useEffect(() => {
    if (!app) return;
    let active = true;
    const refresh = () => {
      void app.postal.getWorkspaceState().then(state => {
        if (active) setWorkspace(state);
      }).catch(() => { if (active) setError('Не удалось перечитать состав вывоза'); });
    };
    window.addEventListener('focus', refresh);
    return () => { active = false; window.removeEventListener('focus', refresh); };
  }, [app]);

  function commandId(operation: string, payload: unknown) {
    const key = JSON.stringify([operation, payload]);
    if (pendingCommand.current?.key !== key) pendingCommand.current = { key, id: crypto.randomUUID() };
    return pendingCommand.current.id;
  }

  function errorMessage(error: PostalServiceError) {
    return error.code === 'not_eligible' ? decisions[error.eligibility.reasonCode] ?? error.eligibility.reasonCode : decisions[error.code] ?? error.code;
  }

  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await operation();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Ошибка операции');
    } finally {
      setBusy(false);
    }
  }

  async function evaluate(shipment: Shipment, selected?: DirectionPair) {
    if (!app) return;
    const preview = await app.postal.evaluate(selected ? { shipment, selectedPair: selected } : { shipment });
    const pair = preview.routing.kind === 'single' ? preview.routing.pair : selected;
    setReview({ shipment, preview, ...(pair ? { pair } : {}) });
  }

  async function search(event: FormEvent) {
    event.preventDefault();
    if (!app || busy) return;
    await run(async () => {
      setLookup(undefined);
      setReview(undefined);
      setIndex('');
      const result = await app.search(spi);
      setLookup(result);
      if (result.kind !== 'postal') return;
      const entry = result.result;
      if (entry.kind === 'found' || (entry.kind === 'source_conflict' && entry.allowedAction === 'resolve_conflict')) {
        setIndex(entry.shipment.destination.postalIndex ?? '');
        await evaluate(entry.shipment);
      }
    });
  }

  async function assign(option: CapacityOption) {
    if (!app || !review?.pair || busy) return;
    const { shipment, preview, pair } = review;
    const target: AssignTarget = option.kind === 'existing'
      ? { kind: 'existing', containerSpi: option.containerSpi, expectedRevision: option.expectedRevision }
      : { kind: 'new', containerType: option.containerType, tareModel: option.tareModel, contentsType: option.contentsType };
    await run(async () => {
      const payload = { shipment, previewId: preview.previewId, pair, target };
      const result = await app.postal.assign({ commandId: commandId('assign', payload), ...payload });
      pendingCommand.current = null;
      if (!result.ok) {
        setError('Вложение отклонено (' + errorMessage(result.error) + ')');
        setWorkspace(await app.postal.getWorkspaceState());
        await evaluate(shipment, pair);
        return;
      }
      setWorkspace(await app.postal.getWorkspaceState());
      setNotice('Отправление ' + shipment.spi + ' вложено в ёмкость ' + result.data.container.spi);
      setLookup(undefined);
      setReview(undefined);
      setSpi('');
      requestAnimationFrame(() => spiInput.current?.focus());
    });
  }

  async function saveManual(input: Omit<SaveManualCommand, 'commandId'>) {
    if (!app || busy) return;
    await run(async () => {
      const saved = await app.postal.saveManual({ ...input, commandId: commandId('saveManual', input) });
      pendingCommand.current = null;
      if (!saved.ok) {
        setError('Карточка не сохранена (' + errorMessage(saved.error) + ')');
        return;
      }
      const { shipment } = saved.data;
      setLookup({ kind: 'postal', result: { kind: 'found', shipment, issues: [] } });
      setIndex(shipment.destination.postalIndex ?? '');
      setNotice('Ручная карточка сохранена');
      await evaluate(shipment);
    });
  }

  const result = lookup?.kind === 'postal' ? lookup.result : undefined;
  const source = lookup?.kind === 'registry_incomplete' ? lookup.record : lookup?.sourceRecord;
  const preview = review?.preview;
  const conflict = result?.kind === 'source_conflict' && result.allowedAction === 'resolve_conflict' ? result : undefined;
  const indexChanged = review && index !== (review.shipment.destination.postalIndex ?? '');

  return (
    <main>
      <header>
        <p>ОПС 114000</p>
        <h1>Исходящая почта</h1>
        {app && <p>Демонстрационный вывоз · {app.demo.asOfDate}</p>}
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="success" role="status">{notice}</p>}
      {!app && !error && <p role="status">Загружаем каталоги</p>}
      <section aria-labelledby="scan-heading">
        <h2 id="scan-heading">Сканирование</h2>
        <form onSubmit={search}>
          <label htmlFor="spi">Штриховой идентификатор (ШИ)</label>
          <div className="inline">
            <input id="spi" ref={spiInput} value={spi} disabled={!app || busy} onChange={event => {
              setSpi(event.target.value);
              setLookup(undefined);
              setReview(undefined);
            }} autoComplete="off" />
            <button disabled={!app || busy}>Найти</button>
          </div>
        </form>
        {app && <p className="demo">Контрольные ШИ <code>{app.demoSpi.returned}</code>, <code>{app.demoSpi.redirected}</code>, <code>{app.demoSpi.twoRoutes}</code></p>}
      </section>

      {lookup && <section aria-labelledby="review-heading">
        <h2 id="review-heading">Сверка отправления</h2>
        {source && <p>{source.spi} · {source.kindLabel} · {grams(source.weightG)} · строка базы {source.sourceRow}</p>}
        {lookup.kind === 'registry_incomplete' && <p>Карточка найдена в тестовой базе. Для допуска нужны реквизиты назначения и подтверждение источника.</p>}
        {result?.kind === 'invalid_format' && <p>Проверьте формат ШИ.</p>}
        {result?.kind === 'not_found' && app && <>
          <p>Отправление отсутствует в тестовой базе.</p>
          <ManualCard key={result.spi} spi={result.spi} office={app.demo.office} tare={app.tare} busy={busy}
            onSave={input => void saveManual(input)} />
        </>}
        {result?.kind === 'source_unavailable' && <p>Источник временно недоступен. Повторите поиск.</p>}
        {result?.kind === 'unsupported_record' && <p>Запись найдена в тестовой базе (строка {result.sourceRow}), но содержит неполные или неподдерживаемые реквизиты ({result.issues.map(issue => issue.messageCode).join(', ')}).</p>}
        {result?.kind === 'source_conflict' && result.allowedAction === 'retry_lookup' && <p>Конфликт разрешения источника. Вложение заблокировано до повторной сверки с источником.</p>}
        {result?.kind === 'already_assigned' && <p>Отправление уже вложено в ёмкость {result.containerSpi}.</p>}
        {review && preview && <>
          {review.shipment.source === 'manual_entry' && <p>{review.shipment.spi} · Ручной ввод · {grams(review.shipment.weightG)}</p>}
          {review.shipment.syntheticFields.length > 0 && <p className="demo">Карточка содержит синтетические реквизиты для демонстрации.</p>}
          <p role="status">{decisions[preview.eligibility.reasonCode] ?? preview.eligibility.reasonCode}</p>
          {conflict?.conflicts.map(field => field.field === 'destination' && (
            <div key={field.field} className="inline">
              {field.options.map(option => (
                <button type="button" className="secondary" key={option.sourceLabel} disabled={busy}
                  onClick={() => { setIndex(option.value.postalIndex ?? ''); void run(() => evaluate({ ...review.shipment, destination: option.value })); }}>
                  {option.value.postalIndex} · {option.sourceLabel}
                </button>
              ))}
            </div>
          ))}
          {!conflict && <form onSubmit={event => {
            event.preventDefault();
            void run(() => evaluate({ ...review.shipment, destination: { ...review.shipment.destination, postalIndex: index } }));
          }}>
            <label htmlFor="destination">Индекс назначения</label>
            <div className="inline">
              <input id="destination" value={index} pattern="[0-9]{6}" required inputMode="numeric" disabled={busy} onChange={event => setIndex(event.target.value)} />
              <button className="secondary" disabled={busy}>Сверить</button>
            </div>
          </form>}
          {preview.eligibility.kind === 'eligible' && preview.routing.kind === 'none' && <p>{decisions[preview.routing.reasonCode ?? 'no_plan_match']}</p>}
          {preview.routing.kind === 'choose' && <fieldset>
            <legend>Выберите пару направлений</legend>
            {preview.routing.pairs.map(pair => (
              <label className="route" key={pairLabel(pair)}>
                <input type="radio" name="pair" checked={review.pair ? pairLabel(review.pair) === pairLabel(pair) : false} disabled={busy}
                  onChange={() => void run(() => evaluate(review.shipment, pair))} />
                {pairLabel(pair)} · строки плана {pair.sourceRows.join(', ')}
              </label>
            ))}
          </fieldset>}
          {preview.routing.kind === 'single' && <p>Маршрут <strong>{pairLabel(preview.routing.pair)}</strong> · строки плана {preview.routing.pair.sourceRows.join(', ')}</p>}
          {preview.rejectedCapacities.map(rejection => rejection.reasonCode === 'capacity_exceeded' &&
            <p className="error" key={rejection.containerSpi}>Ёмкость {rejection.containerSpi}: {grams(rejection.currentGrossG)} → {grams(rejection.expectedGrossG)} при пределе {grams(rejection.maxGrossG)}.</p>)}
          {preview.capacityOptions.length > 0 && <ul className="options">
            {preview.capacityOptions.map(option => (
              <li key={option.kind === 'existing' ? option.containerSpi : option.tareModel}>
                <span>{tareNames[option.containerType]} {option.kind === 'existing' ? option.containerSpi : app?.tare.models[option.tareModel].name} · {grams(option.projectedGrossG)} / {grams(option.maxGrossG)}</span>
                <button disabled={busy || indexChanged} onClick={() => void assign(option)}>Вложить</button>
              </li>
            ))}
          </ul>}
          {review.pair && preview.capacityOptions.length === 0 && <p>Для этой массы нет подходящей тары.</p>}
        </>}
      </section>}

      {app && workspace && <Dispatch service={app.postal} workspace={workspace}
        model={app.tare.models} onWorkspace={setWorkspace} />}

      {app && <details>
        <summary>Загруженные каталоги</summary>
        <dl>
          <dt>База отправлений</dt><dd>{app.registry.records.length.toLocaleString('ru-RU')} записей · {app.registry.source.version}</dd>
          <dt>План ОПС 114000</dt><dd>{app.plan.rules.length.toLocaleString('ru-RU')} правил · {app.plan.source.version}</dd>
          <dt>Справочник тары</dt><dd>{Object.keys(app.tare.models).length} моделей и профилей массы · {app.tare.source.version}</dd>
          <dt>Демодополнения</dt><dd>{app.demo.version}</dd>
        </dl>
      </details>}
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing application root');
createRoot(root).render(<App />);
