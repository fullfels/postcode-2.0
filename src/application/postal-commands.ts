import type { CommandResult, DepartureSummary, PostalServiceError } from '../contracts/types.ts';
import type { PostalRead, PostalWrite, StoredDeparture } from '../infra/postal-db.ts';

export const ok = <T>(data: T): CommandResult<T> => ({ ok: true, data });
export const fail = (error: PostalServiceError): CommandResult<never> => ({ ok: false, error });
export const invalid = (...fields: string[]) => fail({ code: 'validation_error', fields });

export function fingerprint(value: unknown) {
  return JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
      : item);
}

export function stale(entity: 'departure' | 'shipment' | 'preview' | 'container', expected: string | number, actual: string | number) {
  return fail({ code: 'stale_state', entity, expectedVersionOrRevision: expected, actualVersionOrRevision: actual });
}

export function transferred(departure: StoredDeparture) {
  return fail({
    code: 'departure_transferred', departureId: departure.id, transferredAt: departure.transferredAt ?? departure.date ?? '',
  });
}

export function summary({ catalogVersion: _version, sequence: _sequence, run: _run, reconciliation: _reconciliation,
  ...departure }: StoredDeparture): DepartureSummary {
  return departure;
}

export type Command<T> = (tx: PostalWrite) => Promise<CommandResult<T>>;
export type CommandRunner = <T>(name: string, input: { commandId: string }, operation: Command<T>) => Promise<CommandResult<T>>;

export async function readReceipt<T>(tx: PostalRead, commandId: string, key: string): Promise<CommandResult<T> | undefined> {
  const receipt = await tx.get('receipts', commandId);
  if (!receipt) return;
  return receipt.fingerprint === key ? ok(receipt.result as T) : fail({ code: 'command_id_conflict', commandId });
}
