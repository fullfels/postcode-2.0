import type { MailCategory, ManualPermissionGrounds, Origin, ShipmentKind } from './shared/types';

export interface ManualRegistration {
  spi: string;
  origin: Origin;
  kind: ShipmentKind;
  category: MailCategory;
  weightG: number;
  postalIndex: string;
  countryCode: string;
  permissionGrounds: ManualPermissionGrounds;
}

export const manualCatalog = {
  origin: { return: 'Возвращаемое', redirect: 'Досылаемое' },
  kind: { letter: 'Письмо', banderol: 'Бандероль' },
  category: { declared_value: 'С объявленной ценностью' },
  countryCode: { '643': 'Россия · 643' },
  basisCode: { synthetic_demo_confirmation: 'Подтверждение оператора (демо)' },
} as const satisfies Record<string, Record<string, string>>;

export function validManual(input: ManualRegistration) {
  return Object.hasOwn(manualCatalog.origin, input.origin) && Object.hasOwn(manualCatalog.kind, input.kind) &&
    Object.hasOwn(manualCatalog.category, input.category) && input.countryCode === '643' &&
    input.permissionGrounds.operatorConfirmed === true &&
    Object.hasOwn(manualCatalog.basisCode, input.permissionGrounds.basisCode) &&
    /^\d{6}$/.test(input.postalIndex) && Number.isSafeInteger(input.weightG) && input.weightG > 0;
}
