import { useState, type FormEvent } from 'react';
import type { SaveManualCommand, Shipment } from './contracts/types.ts';
import type { TareCatalog } from './domain/catalog.ts';

type ManualInput = Omit<SaveManualCommand, 'commandId'>;

const kinds = {
  letter: 'Письмо', letter_1class: 'Письмо 1-го класса', banderol: 'Бандероль',
  parcel: 'Посылка', courier_online: 'Курьер онлайн', ems: 'Отправление EMS',
} satisfies Record<Shipment['kind'], string>;

const categories = {
  declared_value: 'С объявленной ценностью', registered: 'Заказное', ordinary: 'Обыкновенное',
  simple: 'Простое', cash_on_delivery: 'С наложенным платежом',
} satisfies Record<Shipment['category'], string>;

function options(labels: Record<string, string>) {
  return Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>);
}

export function ManualCard({ spi, office, tare, busy, onSave }: {
  spi: string;
  office: string;
  tare: TareCatalog;
  busy: boolean;
  onSave(input: ManualInput): void;
}) {
  const [origin, setOrigin] = useState<Shipment['origin']>('return');
  const [classification, setClassification] = useState<Shipment['classification']>('domestic');

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const kind = String(fields.get('kind')) as Shipment['kind'];
    const group = tare.shipmentKinds.find(item => item.kind === kind)?.group;
    if (!group) return;
    const shipment: Shipment = {
      spi, office, origin, classification, kind, group,
      category: String(fields.get('category')) as Shipment['category'],
      rank: String(fields.get('rank')) as Shipment['rank'],
      transport: String(fields.get('transport')) as Shipment['transport'],
      weightG: Number(fields.get('weight')),
      destination: {
        postalIndex: String(fields.get('postalIndex') ?? '') || null,
        countryCode: classification === 'domestic' ? '643' : String(fields.get('country')) || null,
      },
      ...(origin === 'accepted' ? { storage: { confirmed: true, expiresAt: String(fields.get('expiresAt')) } } : {}),
      source: 'manual_entry', sourcePermission: 'unknown', sourceRevision: '', syntheticFields: [],
    };
    onSave({ spi, shipment, permissionGrounds: { operatorConfirmed: true, basisCode: 'synthetic_demo_confirmation' } });
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy}>
        <legend>Ручная карточка · {spi}</legend>
        <div className="manual-fields">
          <label>Происхождение
            <select name="origin" value={origin} onChange={event => setOrigin(event.target.value as Shipment['origin'])}>
              {options({ return: 'Возврат', redirect: 'Досылка', accepted: 'Принятое' })}
            </select>
          </label>
          <label>Классификация
            <select name="classification" value={classification} onChange={event => setClassification(event.target.value as Shipment['classification'])}>
              {options({ domestic: 'Внутренняя', international: 'Международная' })}
            </select>
          </label>
          <label>Вид отправления<select name="kind">{options(kinds)}</select></label>
          <label>Категория<select name="category">{options(categories)}</select></label>
          <label>Разряд
            <select name="rank">{options({ none: 'Без разряда', government: 'Правительственное', military: 'Воинское', service: 'Служебное', judicial: 'Судебное' })}</select>
          </label>
          <label>Способ пересылки<select name="transport">{options({ ground: 'Наземный', air: 'Авиа', combined: 'Комбинированный' })}</select></label>
          <label>Масса, г<input name="weight" type="number" min="1" step="1" required /></label>
          <label>Индекс назначения<input name="postalIndex" pattern="[0-9]{6}" inputMode="numeric" required={classification === 'domestic'} /></label>
          {classification === 'international' && <label>Код страны<input name="country" pattern="[0-9]{3}" inputMode="numeric" required /></label>}
          {origin === 'accepted' && <label>Подтверждённая дата окончания хранения<input name="expiresAt" type="date" required /></label>}
        </div>
        <label className="route"><input type="checkbox" required />Подтверждаю основание допуска для демонстрации</label>
        <button>Сохранить карточку</button>
      </fieldset>
    </form>
  );
}
