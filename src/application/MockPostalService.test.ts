import { describe, expect, test } from 'vitest';
import { MockPostalService } from './MockPostalService';

async function found(service: MockPostalService, spi: string) {
  const result = await service.lookup(spi);
  if (result.status !== 'found') throw new Error(result.status);
  return result.shipment;
}

describe('Демонстрационная обработка', () => {
  test('маршруты возврата, досылки и исправленного индекса', async () => {
    const service = new MockPostalService();
    const a = await found(service, ' in261116000001 ');
    expect(a.weightG).toBe(19);
    expect((await service.evaluate(a)).route).toEqual({ containerDirection: '101761', manifestDirection: '108970' });
    expect((await service.evaluate({ ...a, postalIndex: '140000' })).route?.containerDirection).toBe('108980');
    const b = await found(service, 'IN261116000004');
    expect(b.weightG).toBe(135);
    expect((await service.evaluate(b)).route?.containerDirection).toBe('140984');
  });

  test('срок хранения и явный выбор неоднозначной пары', async () => {
    const service = new MockPostalService();
    const shipment = await found(service, 'IN261116000219');
    const initial = await service.evaluate(shipment);
    expect(initial.routes.map(pair => pair.containerDirection)).toEqual(['130211', '108979']);
    expect(initial.candidates).toHaveLength(0);
    expect((await service.evaluate(shipment, initial.routes[1])).candidates.some(item => item.compatible)).toBe(true);
    expect((await service.evaluate({ ...shipment, storageExpired: false })).status).toBe('blocked');
  });

  test('разные причины отказа и ручная карточка', async () => {
    const service = new MockPostalService();
    for (const [spi, status] of [['foo', 'invalid_format'], ['IN261116999999', 'not_found'], ['IN261116000222', 'source_conflict'], ['IN261116000223', 'source_unavailable']]) {
      expect((await service.lookup(spi)).status).toBe(status);
    }
    const draft = { spi: 'IN261116999999', origin: 'return', kind: 'letter', category: 'declared_value',
      weightG: 19, postalIndex: '101760', countryCode: '643',
      permissionGrounds: { operatorConfirmed: true, basisCode: 'synthetic_demo_confirmation' } } as const;
    await expect(service.saveManual({ ...draft, weightG: 19.5 })).rejects.toThrow();
    expect(await service.saveManual(draft)).toMatchObject({ status: 'found', shipment: { spi: draft.spi, source: 'manual' } });
    expect((await service.evaluate(await found(service, 'IN261116000221'))).status).toBe('no_route');
  });

  test('переполнение, повтор команды и дубликат', async () => {
    const service = new MockPostalService();
    const evaluation = await service.evaluate(await found(service, 'IN261116000225'));
    const [alternative, , full] = evaluation.candidates;
    const command = { commandId: 'attempt-1', previewId: evaluation.previewId!, containerSpi: full.spi, revision: full.revision };
    expect(full.grossG).toBe(9950);
    expect((await service.assign(command)).status).toBe('capacity_exceeded');
    const next = { ...command, commandId: 'attempt-2', containerSpi: alternative.spi, revision: alternative.revision };
    const result = await service.assign(next);
    expect(result).toMatchObject({ status: 'assigned', operation: { container: { grossG: 3300 } } });
    expect(await service.assign(next)).toEqual(result);
    expect((await service.assign({ ...next, revision: 2 })).status).toBe('command_id_conflict');
    expect(await service.lookup('IN261116000225')).toEqual({ status: 'already_assigned', containerSpi: alternative.spi });
    expect(await service.listOperations()).toHaveLength(1);
  });

  test('устаревшая ревизия не меняет состав', async () => {
    const service = new MockPostalService();
    const result = await service.evaluate(await found(service, 'IN261116000001'));
    const target = result.candidates[0];
    expect((await service.assign({ commandId: 'stale', previewId: result.previewId!, containerSpi: target.spi, revision: 0 })).status).toBe('stale_state');
    expect(await service.listOperations()).toEqual([]);
  });
});
