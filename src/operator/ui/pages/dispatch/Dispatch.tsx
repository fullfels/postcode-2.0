import { useWorkspaceFocus } from '../../hooks/useWorkspaceFocus';
import { Check, AlertCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Departure, DepartureResult } from '../../../contracts/Dispatch';
import type { PostalViewService } from '../../../contracts/PostalService';
import { Drawer } from '../../components/Drawer';
import { grams } from '../../components/ContainerPicker';

export const moscowTime = (value: string) => new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));

const stages = ['Ёмкости закрыты', 'Документы сформированы', 'Печать подтверждена', 'Готово к вывозу', 'Передано'];
const failure = {
  not_ready: 'Операция недоступна. Проверьте комплект и выполните сверку.',
  stale_state: 'Состав или документы изменились. Сверьте актуальные данные повторно.',
  count_mismatch: 'Фактическое количество мест не совпадает с составом вывоза.',
  already_transferred: 'Этот вывоз уже передан.',
  command_id_conflict: 'Команда конфликтует с предыдущей. Повторите действие.',
};

export function Dispatch({ service }: { service: PostalViewService }) {
  const focusRevision = useWorkspaceFocus(service);
  const [view, setView] = useState<Departure>();
  const [count, setCount] = useState('');
  const [checked, setChecked] = useState(false);
  const [confirmation, setConfirmation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const transferButtonRef = useRef<HTMLButtonElement>(null);
  const newDepartureButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let active = true;
    void service.getDeparture().then(result => { if (active) setView(result); }, () => { if (active) setError('Не удалось загрузить вывоз.'); });
    return () => { active = false; };
  }, [service, focusRevision]);

  async function run(action: () => Promise<DepartureResult>) {
    if (lock.current) return;
    lock.current = true;
    setError('');
    setBusy(true);
    try {
      const result = await action();
      if (result.status !== 'ok') {
        setError(result.status === 'count_mismatch' && result.expectedPlaces !== undefined
          ? `Фактическое количество мест не совпадает. Ожидалось: ${result.expectedPlaces}. Указано: ${result.countedPlaces}.`
          : failure[result.status]);
        setView(await service.getDeparture());
      } else {
        setView(result.departure);
        setChecked(false);
        setCount('');
        setConfirmation(false);
      }
    } catch {
      setError('Не удалось выполнить действие. Повторите попытку.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  if (!view) return <div className="containers-page"><h1>Вывоз</h1><p role={error ? 'alert' : 'status'}>{error || 'Загрузка вывоза…'}</p></div>;
  const manifest = view.documents.find(version => version.kind === 'manifest');
  const sent = view.status === 'transferred';
  const hasClosed = view.totalPlaces > 0 && view.containers.every(item => item.status !== 'open');
  const hasPdfs = hasClosed && !view.blockers.some(item => item.kind === 'pdf');
  const completed = sent ? 5 : view.readyForTransfer ? 4 : view.readyForReconciliation ? 3 : hasPdfs ? 2 : hasClosed ? 1 : 0;

  return <div className="containers-page dispatch-page">
    <div className="container-heading"><div><h1 ref={headingRef} tabIndex={-1}>Вывоз</h1><p>Сверка физических мест и передача исходящей почты водителю</p></div>
      <span className={'status ' + (sent || view.readyForTransfer ? '' : 'doc-warning')}>{sent ? 'Передано' : view.readyForTransfer ? 'Готов к вывозу' : 'Не готов к вывозу'}</span></div>
    <section className="card"><dl className="summary-fields">
      <div><dt>{sent ? 'Завершённый вывоз' : 'Текущий вывоз'}</dt><dd className="mono">{view.id}</dd></div>
      <div><dt>ОПС</dt><dd>{view.office}</dd></div><div><dt>Плановая дата</dt><dd>{view.date}</dd></div>
      <div><dt>Накладная ф.23а</dt><dd className="mono">{manifest ? manifest.number + ' · версия ' + manifest.version : 'Не сформирована'}</dd></div>
    </dl></section>
    <ol className="card departure-steps" aria-label="Этапы вывоза">{stages.map((stage, index) =>
      <li key={stage} data-done={index < completed} aria-current={index === completed ? 'step' : undefined}>
        <span>{index < completed ? <Check /> : index + 1}</span>{stage}</li>)}</ol>
    {error && !confirmation && <p className="notice error" role="alert">{error}</p>}
    <div className="dispatch-grid">
      <section className="registry dispatch-table">
        <h2>Состав вывоза</h2>
        <div className="table-scroll"><table><thead><tr>{['ШИ ёмкости', 'Направления', 'Вид тары', 'Брутто', 'Статус'].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{view.containers.length ? view.containers.map(item => <tr key={item.spi}>
            <td><a className="context-link mono" href={'#containers/' + item.spi}>{item.spi}</a></td>
            <td className="mono">{item.route.containerDirection}<br /><small>Накладная {item.route.manifestDirection}</small></td>
            <td>{item.tare}</td><td>{grams(item.measuredGrossG ?? item.grossG)}</td>
            <td><span className={'status ' + (item.status === 'open' ? 'doc-neutral' : '')}>{item.status === 'open' ? 'Открыта' : sent ? 'Передана' : 'Закрыта'}</span></td>
          </tr>) : <tr><td colSpan={5}>Физических мест пока нет</td></tr>}</tbody>
        </table></div>
        <footer className="split-line"><span>{view.places.map(item => item.tare + ' — ' + item.count).join(' · ')}</span><strong>Итого: {view.totalPlaces} места</strong></footer>
      </section>
      <section className="card dispatch-documents">
        <h2>{view.blockers.length ? 'До передачи осталось' : 'Документы вывоза'}</h2>
        {view.blockers.length ? <ul className="dispatch-blockers">{view.blockers.map((item, index) => <li key={item.kind + index}><AlertCircle /><div>
          {item.kind === 'empty' ? <>Вложите отправление и создайте ёмкость в разделе <a className="context-link" href="#processing">Обработка</a>.</> :
            item.kind === 'empty_container' ? <>Уберите или заполните <a className="context-link mono" href={'#containers/' + item.ownerId}>{item.ownerId}</a>.</> :
            item.kind === 'open' ? <>Закройте <a className="context-link mono" href={'#containers/' + item.ownerId}>{item.ownerId}</a>.</> :
            <>{item.kind === 'pdf' ? 'Сформируйте PDF' : 'Подтвердите печать'} в разделе <a className="context-link" href={item.ownerId === view.id ? '#documents' : '#documents/' + item.ownerId}>Документы</a>
              <br /><small>{item.ownerId === view.id ? 'Общая накладная ф.23а' : item.ownerId}</small></>}
        </div></li>)}</ul> :
          <ul className="dispatch-blockers">{view.documents.map(doc => <li key={doc.id}><Check /><div>
            {doc.kind === 'label' ? 'Ярлык ёмкости' : 'Общая накладная ф.23а'}<br />
            <small className="mono">{doc.number} · версия {doc.version}</small>
          </div></li>)}</ul>}
      </section>
    </div>
    {sent ? <section className="card dispatch-actions">
      <div><h2>Вывоз передан водителю</h2><p>{view.transferredAt && moscowTime(view.transferredAt)} · ОПС {view.office}</p>
        <p>Для просмотра ёмкостей и документов перейдите в <a className="context-link" href={'#archive/' + encodeURIComponent(view.id)}>Архив</a>.</p></div>
      <button ref={newDepartureButtonRef} className="primary" disabled={busy} onClick={() => void run(() => service.createDeparture({ commandId: crypto.randomUUID(), departureId: view.id }))}>Начать новый вывоз</button>
    </section> : <section className="card dispatch-actions">
      <form className="stack" onSubmit={event => {
        event.preventDefault();
        if (!checked || !view.readyForReconciliation || !count.trim()) return;
        void run(() => service.confirmReconciliation({ commandId: crypto.randomUUID(), token: view.token, countedPlaces: Number(count) }));
      }}>
        <h2>{view.reconciled ? 'Сверка завершена' : 'Сверка физических мест'}</h2>
        {view.reconciled ? <p>Подтверждена сверка: {view.totalPlaces} места.</p> : <>
          <label className="form-field">Фактическое количество мест<input required min="0" step="1" type="number" disabled={!view.readyForReconciliation} value={count} onChange={event => setCount(event.target.value)} /></label>
          <label className="check"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} disabled={!view.readyForReconciliation} />Подтверждаю сверку мест и актуальных документов</label>
          <button disabled={busy || !checked || !view.readyForReconciliation || !count.trim()}>Подтвердить сверку</button>
        </>}
      </form>
      <button ref={transferButtonRef} className="primary" disabled={busy || !view.readyForTransfer} onClick={() => { setError(''); setConfirmation(true); }}>Подтвердить передачу</button>
    </section>}
    {confirmation && <Drawer modal title="Подтвердить передачу" close={() => { setConfirmation(false); setError(''); }} busy={busy}
      returnFocusTo={() => transferButtonRef.current?.isConnected ? transferButtonRef.current : newDepartureButtonRef.current ?? headingRef.current}>
      <div className="stack"><p>Физических мест: <b>{view.totalPlaces}</b> · сверка {view.reconciled ? 'подтверждена' : 'не подтверждена'}.</p>
        <ul>{view.documents.map(doc => <li key={doc.id} className="mono">{doc.number} · версия {doc.version}</li>)}</ul>
        <p className="notice warning">После передачи состав и версии документов будут зафиксированы. Отменить передачу нельзя.</p>
        {error && <p className="notice error" role="alert">{error}</p>}
        <div className="actions"><button onClick={() => { setConfirmation(false); setError(''); }} disabled={busy}>Отмена</button>
          <button className="primary" disabled={busy || !view.readyForTransfer} onClick={() => void run(() => service.transfer({ commandId: crypto.randomUUID(), token: view.token }))}>Передать водителю</button></div>
      </div>
    </Drawer>}
  </div>;
}
