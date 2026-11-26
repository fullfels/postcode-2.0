import type { MailCategory, ManualPermissionGrounds, Origin, ShipmentKind } from '../../contracts/types.ts';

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
