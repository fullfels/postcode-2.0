import type { PostalService } from '../contracts/postal-service.ts';
import type { GeneratePdfResult, PrintAttempt, WorkspaceState } from '../contracts/types.ts';
import type { PostalRead, StoredDeparture } from '../infra/postal-db.ts';
import type { DepartureContext } from './departure-operations.ts';
import { fail, fingerprint, invalid, ok, readReceipt } from './postal-commands.ts';

const notFound = (documentId: string) => fail({ code: 'document_not_found', documentId });

type DocumentOperations = Pick<PostalService, 'generatePdf' | 'getPdf' | 'startPrint' | 'recordPrintResult'>;

export function createDocumentOperations(
  { db, command, renderPdf }: DepartureContext,
  workspace: (tx: PostalRead, departure: StoredDeparture) => Promise<WorkspaceState>,
): DocumentOperations {
  return {
    async generatePdf(input) {
      if (!input.commandId.trim()) return invalid('commandId');
      const { documentId } = input;
      const prepared = await db.read(async tx => {
        const receipt = await readReceipt<GeneratePdfResult>(tx, input.commandId, fingerprint(['generatePdf', input]));
        if (receipt) return { receipt };
        const doc = await tx.get('documents', documentId);
        const stored = doc?.summary.generation === 'ready' ? await tx.get('pdfs', documentId) : undefined;
        return { doc, stored };
      });
      if ('receipt' in prepared && prepared.receipt) return prepared.receipt;
      const doc = prepared.doc;
      if (!doc) return notFound(documentId);
      if (!doc.summary.current) return invalid('documentId');

      let bytes: Uint8Array | undefined;
      if (!prepared.stored) {
        try {
          bytes = await renderPdf?.(doc.input);
          if (bytes && (bytes.length < 8 || new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-')) bytes = undefined;
        } catch {
          bytes = undefined;
        }
      }
      return command('generatePdf', input, async tx => {
        const latest = await tx.get('documents', documentId);
        if (!latest) return notFound(documentId);
        if (!latest.summary.current || latest.summary.snapshotId !== doc.summary.snapshotId) return invalid('documentId');
        const stored = await tx.get('pdfs', documentId);
        if (stored) return ok({ document: latest.summary, retryable: false });
        latest.summary.generation = bytes ? 'ready' : 'failed';
        latest.summary.failureReason = bytes ? null : 'pdf_generation_failed';
        if (bytes) await tx.add('pdfs', { documentId, bytes });
        await tx.put('documents', latest);
        return ok({ document: latest.summary, retryable: !bytes });
      });
    },
    getPdf: documentId => db.read(async tx => {
      const doc = await tx.get('documents', documentId);
      const pdf = await tx.get('pdfs', documentId);
      return doc && pdf ? ok({ document: doc.summary, bytes: pdf.bytes, mimeType: 'application/pdf' }) : notFound(documentId);
    }),
    startPrint: input => command('startPrint', input, async tx => {
      const doc = await tx.get('documents', input.documentId);
      const pdf = await tx.get('pdfs', input.documentId);
      if (!doc || !pdf) return notFound(input.documentId);
      if (!doc.summary.current) return invalid('documentId');

      const pending = (await tx.forDeparture('attempts', doc.departureId))
        .find(item => item.documentId === doc.id && item.outcome === 'pending');
      if (pending) {
        const { departureId: _id, ...attempt } = pending;
        return ok({ attempt, document: doc.summary });
      }
      const attempt: PrintAttempt = {
        id: 'print-' + input.commandId, documentId: doc.id, attemptedAt: new Date().toISOString(), outcome: 'pending',
      };
      await tx.add('attempts', { ...attempt, departureId: doc.departureId });
      return ok({ attempt, document: doc.summary });
    }),
    recordPrintResult: input => command('recordPrintResult', input, async tx => {
      const record = await tx.get('attempts', input.attemptId);
      if (!record || record.outcome !== 'pending') return invalid('attemptId');
      if (!['confirmed', 'cancelled', 'failed'].includes(input.outcome)) return invalid('outcome');
      const departure = await tx.get('departures', record.departureId);
      if (!departure) return invalid('departureId');
      record.outcome = input.outcome;
      record.failureReason = input.failureReason?.trim() || null;
      await tx.put('attempts', record);
      const { departureId: _id, ...attempt } = record;
      const state = await workspace(tx, departure);
      return ok({ attempt, departure: state.departure!, blockingReasons: state.blockingReasons });
    }),
  };
}
