import type {
  CapacityOption, ContainerView, DirectionPair, EligibilityResult, RejectedCapacity, Shipment, ShipmentField, TareModel,
} from '../contracts/types.ts';
import type { TareCatalog } from './catalog.ts';

export function normalizeSpi(rawSpi: string) {
  return rawSpi.trim().toUpperCase();
}

export function validSpi(spi: string) {
  return /^(?:IN[0-9]{12}|[A-Z]{2}[0-9]{10}[A-Z]{2})$/.test(spi);
}

export function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function checkEligibility(shipment: Shipment, asOfDate: string, unresolved: ShipmentField[]): EligibilityResult {
  if (shipment.sourcePermission !== 'allowed') {
    return {
      kind: 'blocked', reasonCode: 'source_permission_denied', asOfDate, blockingFields: ['sourcePermission'],
    };
  }
  if (unresolved.length) return { kind: 'blocked', reasonCode: 'field_conflict', asOfDate, blockingFields: unresolved };

  const missing: ShipmentField[] = [];
  if (!Number.isSafeInteger(shipment.weightG) || shipment.weightG <= 0) missing.push('weightG');
  const { postalIndex, countryCode } = shipment.destination;
  if ((shipment.classification === 'domestic' && !postalIndex) ||
      (shipment.classification === 'international' && !countryCode) ||
      (postalIndex !== null && !/^[0-9]{6}$/.test(postalIndex)) ||
      (countryCode !== null && !/^[0-9]{3}$/.test(countryCode))) missing.push('destination');
  if (missing.length) return { kind: 'blocked', reasonCode: 'missing_required_fields', asOfDate, blockingFields: missing };

  if (shipment.origin === 'accepted') {
    const { confirmed, expiresAt, expired } = shipment.storage ?? {};
    if (!confirmed || (expiresAt == null && expired == null) || (expiresAt != null && !validDate(expiresAt))) {
      return { kind: 'blocked', reasonCode: 'storage_unconfirmed', asOfDate, blockingFields: ['storage'] };
    }
    const byDate = expiresAt != null ? expiresAt < asOfDate : null;
    if (byDate !== null && expired != null && byDate !== expired) {
      return { kind: 'blocked', reasonCode: 'storage_conflict', asOfDate, blockingFields: ['storage'] };
    }
    return (byDate ?? expired)
      ? { kind: 'eligible', reasonCode: 'storage_expired', asOfDate }
      : { kind: 'blocked', reasonCode: 'storage_active', asOfDate, blockingFields: ['storage'] };
  }
  return {
    kind: 'eligible', reasonCode: shipment.source === 'manual_entry' ? 'manual_confirmed' : 'permission_allowed', asOfDate,
  };
}

type Directions = Pick<DirectionPair, 'containerDirection' | 'manifestDirection'>;

export function samePair(first: Directions, second: Directions) {
  return first.containerDirection === second.containerDirection && first.manifestDirection === second.manifestDirection;
}

export function allowsGroup(tare: TareCatalog, model: TareModel, shipment: Shipment) {
  return tare.models[model]?.groups.includes(shipment.group) &&
    (model !== 'bag_standard_32kg' || shipment.group === 'EMS');
}

type Incompatibility = Extract<RejectedCapacity, { reasonCode: 'incompatible_container' }>['reasons'][number];
type Rejection = Omit<Extract<RejectedCapacity, { reasonCode: 'capacity_exceeded' }>, 'alternatives'> |
  Omit<Extract<RejectedCapacity, { reasonCode: 'incompatible_container' }>, 'alternatives'>;

export function recommendCapacity(
  shipment: Shipment, pair: DirectionPair, tare: TareCatalog, departureId: string, containers: ContainerView[],
): { capacityOptions: CapacityOption[]; rejectedCapacities: RejectedCapacity[] } {
  const contentsType = tare.demoContentsTypeByGroup[shipment.group];
  const existing: Extract<CapacityOption, { kind: 'existing' }>[] = [];
  const rejected: Rejection[] = [];
  for (const container of containers) {
    const reasons: Incompatibility[] = [];
    if (container.office !== shipment.office) reasons.push('office');
    if (container.departureId !== departureId) reasons.push('departure');
    if (!samePair(container, pair)) reasons.push('direction');
    if (container.status !== 'open') reasons.push('status');
    if (container.contentsType !== contentsType) reasons.push('contents_type');
    if (!allowsGroup(tare, container.tareModel, shipment)) reasons.push('tare_group');

    const { spi: containerSpi, tareModel, containerType, emptyTareG, maxGrossG, calculatedGrossG } = container;
    if (reasons.length) {
      rejected.push({ reasonCode: 'incompatible_container', containerSpi, tareModel, containerType, reasons });
      continue;
    }
    const projectedGrossG = calculatedGrossG + shipment.weightG;
    if (projectedGrossG > maxGrossG) {
      rejected.push({ reasonCode: 'capacity_exceeded', containerSpi, tareModel, containerType, maxGrossG,
        currentGrossG: calculatedGrossG, expectedGrossG: projectedGrossG });
      continue;
    }
    existing.push({
      kind: 'existing', containerSpi, tareModel, containerType, contentsType, emptyTareG, maxGrossG,
      expectedRevision: container.revision, currentItemsWeightG: calculatedGrossG - emptyTareG,
      projectedGrossG, remainingAfterG: maxGrossG - projectedGrossG,
    });
  }
  existing.sort((a, b) => a.remainingAfterG - b.remainingAfterG || a.containerSpi.localeCompare(b.containerSpi));

  const capacityOptions: CapacityOption[] = [...existing];
  for (const tareModel of Object.keys(tare.models) as TareModel[]) {
    const { containerType, emptyTareG, maxGrossG } = tare.models[tareModel];
    const projectedGrossG = emptyTareG + shipment.weightG;
    if (allowsGroup(tare, tareModel, shipment) && projectedGrossG <= maxGrossG) {
      capacityOptions.push({ kind: 'new_tare', containerType, tareModel, contentsType, emptyTareG, maxGrossG,
        projectedGrossG, remainingAfterG: maxGrossG - projectedGrossG });
    }
  }
  return { capacityOptions, rejectedCapacities: rejected.map(item => ({ ...item, alternatives: capacityOptions })) };
}
