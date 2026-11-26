import type { FormEvent } from 'react';
import type { PostalService } from '../contracts/postal-service.ts';
import type { CommandResult, ContainerView, TareModel } from '../contracts/types.ts';

export const tareNames = { box: 'Коробка', tray: 'Ящик', bag: 'Мешок', kps5: 'КПС-5' };
const contentsNames = { registered: 'Регистрируемые', ordinary: 'Обыкновенные', declared_value: 'С объявленной ценностью', ems: 'EMS' };
export const grams = (weight: number) => weight.toLocaleString('ru-RU') + ' г';

export type Perform = <T>(action: () => Promise<CommandResult<T>>, message: string) => Promise<T | undefined>;

export function ContainerCard({ item, containers, service, enabled, busy, model, perform }: {
  item: ContainerView;
  containers: ContainerView[];
  service: PostalService;
  enabled: boolean;
  busy: boolean;
  model: Record<TareModel, { name: string }>;
  perform: Perform;
}) {
  const current = { containerSpi: item.spi, expectedRevision: item.revision };
  const editable = enabled && item.status === 'open';
  const targets = containers.filter(other => other.spi !== item.spi && other.status === 'open' &&
    other.containerDirection === item.containerDirection && other.manifestDirection === item.manifestDirection &&
    other.contentsType === item.contentsType);

  function close(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const gross = String(fields.get('gross') ?? '');
    void perform(() => service.closeContainer({
      ...current, commandId: crypto.randomUUID(),
      details: {
        contentsType: item.contentsType, containerType: item.containerType, tareModel: item.tareModel,
        tareNumber: String(fields.get('tareNumber') ?? '') || null,
        sealNumber: String(fields.get('sealNumber') ?? '') || null,
      },
      measuredGrossG: gross ? Number(gross) : null,
    }), 'Ёмкость закрыта, версия ярлыка создана');
  }

  return (
    <article className="operation-card" aria-label={'Ёмкость ' + item.spi}>
      <h3>{tareNames[item.containerType]} <code>{item.spi}</code></h3>
      <p>{item.status === 'closed' ? 'Закрыта' : item.itemCount ? 'Открыта' : 'Пустая'} · {item.itemCount} шт. · брутто {grams(item.measuredGrossG ?? item.calculatedGrossG)} / {grams(item.maxGrossG)}</p>
      <p>{item.containerDirection} / {item.manifestDirection} · {contentsNames[item.contentsType]} · {model[item.tareModel].name}</p>
      {item.status === 'closed' && <p>Номер тары {item.tareNumber ?? '—'} · пломба {item.sealNumber ?? '—'}</p>}
      {item.itemCount > 0 && <ul className="members">{item.itemSpis.map(spi => (
        <li key={spi}>
          <code>{spi}</code>
          {editable && <div className="inline">
            <button type="button" className="secondary" disabled={busy} onClick={() =>
              void perform(() => service.remove({ ...current, commandId: crypto.randomUUID(), spi }), 'Отправление исключено')}>
              Исключить
            </button>
            {targets.length > 0 && <form className="inline compact" onSubmit={event => {
              event.preventDefault();
              const targetSpi = new FormData(event.currentTarget).get('target');
              const target = targets.find(candidate => candidate.spi === targetSpi);
              if (target) void perform(() => service.move({
                commandId: crypto.randomUUID(), spi, sourceContainerSpi: item.spi, sourceExpectedRevision: item.revision,
                targetContainerSpi: target.spi, targetExpectedRevision: target.revision,
              }), 'Отправление перенесено');
            }}>
              <label className="inline compact">В ёмкость
                <select name="target" disabled={busy}>{targets.map(target => <option key={target.spi}>{target.spi}</option>)}</select>
              </label>
              <button className="secondary" disabled={busy}>Перенести</button>
            </form>}
          </div>}
        </li>
      ))}</ul>}
      {editable && !item.itemCount && <button className="secondary" disabled={busy} onClick={() =>
        void perform(() => service.discardEmptyContainer({ ...current, commandId: crypto.randomUUID() }), 'Пустая ёмкость убрана из вывоза')}>
        Убрать пустую ёмкость
      </button>}
      {editable && item.itemCount > 0 && <details>
        <summary>Реквизиты закрытия</summary>
        <form onSubmit={close}>
          <fieldset disabled={busy}>
            <legend>Закрытие ёмкости</legend>
            <div className="manual-fields">
              <label>Номер тары<input name="tareNumber" defaultValue={item.tareNumber ?? ''} /></label>
              <label>Номер пломбы<input name="sealNumber" defaultValue={item.sealNumber ?? ''} /></label>
              <label>Измеренное брутто, г<input name="gross" type="number" min={item.calculatedGrossG} max={item.maxGrossG} step="1" /></label>
            </div>
            <button>Закрыть ёмкость</button>
          </fieldset>
        </form>
      </details>}
      {enabled && item.status === 'closed' && <button className="secondary" disabled={busy} onClick={() =>
        void perform(() => service.reopenContainer({ ...current, commandId: crypto.randomUUID() }), 'Ёмкость переоткрыта. Затронутые документы заменены')}>
        Переоткрыть ёмкость
      </button>}
    </article>
  );
}
