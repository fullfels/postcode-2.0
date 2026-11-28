import type * as Shared from '../../contracts/types.ts';
import type * as UI from '../contracts/PostalService.ts';
import type { DocumentVersion, PrintAttempt } from '../contracts/Documents.ts';

export const kinds = { letter: 'Письмо', letter_1class: 'Письмо 1 класса', banderol: 'Бандероль', parcel: 'Посылка', ems: 'EMS', courier_online: 'Курьер онлайн' };
export const categories = { simple: 'Простое', registered: 'Заказное', declared_value: 'С объявленной ценностью', ordinary: 'Обыкновенное', cash_on_delivery: 'С наложенным платежом' };
export const tares = { box: 'Коробка', tray: 'Ящик', bag: 'Мешок', kps5: 'Контейнер КПС-5' };
export const models = { box_standard: 'Стандартная', tray_standard: 'Стандартный', bag_standard_10kg: 'Стандартный, 10 кг', bag_standard_32kg: 'Стандартный, 32 кг', kps5_large: 'КПС-5' };
export const contents = { registered: 'Заказные', ordinary: 'Обыкновенные', declared_value: 'С объявленной ценностью', ems: 'EMS' };
export const ranks = { none: 'Без разряда', government: 'Правительственное', military: 'Воинское', service: 'Служебное', judicial: 'Судебное' };
export const transport = { ground: 'Наземный', air: 'Воздушный', combined: 'Комбинированный' };
export const groups = { PC: 'ПК', PO: 'ПО', EMS: 'EMS' };

export function shipment(item: Shared.Shipment): UI.Shipment {
  return {
    spi: item.spi, source: item.source === 'manual_entry' ? 'manual' : 'test_registry',
    origin: item.origin === 'redirect' ? 'forwarding' : item.origin, kind: kinds[item.kind], category: categories[item.category],
    group: groups[item.group], weightG: item.weightG, postalIndex: item.destination.postalIndex ?? '',
    admission: item.sourcePermission === 'allowed' ? 'allowed' : 'blocked',
    storageExpired: item.storage?.expired ?? undefined, synthetic: item.syntheticFields.length > 0,
    classificationLabel: item.classification === 'international' ? 'Международное' : 'Внутреннее',
    rankLabel: ranks[item.rank], transportLabel: transport[item.transport],
  };
}

export function container(item: Shared.ContainerView | Shared.ClosedContainerSnapshot, transferred = false): UI.Container {
  return {
    spi: item.spi, route: { containerDirection: item.containerDirection, manifestDirection: item.manifestDirection },
    tare: tares[item.containerType], model: models[item.tareModel], grossG: item.calculatedGrossG, limitG: item.maxGrossG,
    revision: item.revision, status: transferred ? 'transferred' : 'status' in item ? item.status : 'closed',
    contents: contents[item.contentsType], emptyTareG: item.emptyTareG, tareNumber: item.tareNumber ?? undefined,
    sealNumber: item.sealNumber ?? undefined, measuredGrossG: item.measuredGrossG ?? undefined, snapshotId: item.snapshotId ?? undefined,
  };
}

export function snapshot(item: Shared.ClosedContainerSnapshot): UI.ContainerSnapshot {
  return {
    id: item.snapshotId, container: container(item), shipments: [], shipmentCount: item.itemCount,
    grossG: item.documentGrossG, catalogVersion: item.catalogVersion, office: item.office, closedAt: item.closedAt,
  };
}

export const attempt = (item: Shared.PrintAttempt): PrintAttempt => ({
  id: item.id, status: item.outcome, startedAt: item.attemptedAt, reason: item.failureReason ?? undefined,
});

export function documents(all: Shared.DocumentSummary[], attempts: Shared.PrintAttempt[]): DocumentVersion[] {
  return all.flatMap(item => !item.kind || !item.ownerId || !item.snapshotId ? [] : [{
    id: item.id, number: item.number, version: item.version, ownerId: item.ownerId, sourceId: item.snapshotId,
    kind: item.kind === 'label' ? 'label' as const : 'manifest' as const,
    generation: item.generation === 'ready' ? 'generated' as const : item.generation === 'failed' ? 'generation_failed' as const : 'pending' as const,
    actuality: item.current ? 'current' as const : 'superseded' as const, date: item.date ?? '',
    attempts: attempts.filter(a => a.documentId === item.id).sort((a, b) =>
      a.attemptedAt.localeCompare(b.attemptedAt) || Number(a.outcome === 'pending') - Number(b.outcome === 'pending')).map(attempt),
  }]);
}

