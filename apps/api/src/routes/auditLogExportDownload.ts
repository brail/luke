/**
 * Raw Fastify route for streaming the audit log export, as CSV or XLSX (`format` query parameter).
 *
 * Same rationale as `backupExportDownload.ts`: not a tRPC procedure, so the browser can download via
 * a native `<a href>` instead of buffering into a JS `Blob`. Authorized via a short-lived signed
 * token (`auditLog.getExportLink` mints it after checking `audit:read_all`) rather than a Bearer
 * session — the token encodes the filters applied on the audit log page and the requester's time
 * zone their days are read in, not a stored file bucket/key, since the export is generated on the
 * fly from the database rather than read from storage.
 */

import { PassThrough, Readable } from 'stream';

import {
  AuditLogExportFormatSchema,
  getAuditActionLabel,
  calendarDateIn,
  hasPermission,
  type AuditLogExportFormat,
  type AuditLogFilters,
} from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { auditActorName, auditSubjectOf, buildAuditLogWhere, maskAuditAddresses, resolveAuditSubjects } from '../lib/auditLog';
import { applyStreamingHeaderStyle, createStreamingWorkbook } from '../lib/export/xlsxStreaming';
import { verifyAuditLogExportToken } from '../utils/downloadToken';
import { streamRawResponse } from '../utils/streamResponse';

import type { FastifyInstance } from 'fastify';

const EXPORT_BATCH_SIZE = 500;
// The instant is written in UTC, as audit trails are exported elsewhere: the file is compared across
// zones and systems, and the header says so beside the day in the file name, which is the reader's.
const EXPORT_COLUMNS = ['Data/Ora (UTC)', 'Autore', 'Email', 'Attribuzione', 'Azione', 'Entità', 'ID Entità', 'Esito', 'IP'];
const CONTENT_TYPES: Record<AuditLogExportFormat, string> = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/**
 * One CSV field, always quoted. A value starting with `=`, `+`, `-`, `@`, a tab or a carriage
 * return gets a leading `'`, so a spreadsheet shows it as text instead of evaluating it
 * (CWE-1236); no column of this export is numeric, so the prefix never hides a number. The
 * quotes keep every separator and line break inside the field, `;` included: a spreadsheet
 * whose locale splits on `;` cannot cut a value into a cell that starts a formula.
 */
export function csvEscape(value: string): string {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${text.replace(/"/g, '""')}"`;
}

/** Yields one row of `EXPORT_COLUMNS` per event, read in batches rather than the whole audit trail at once. */
async function* auditLogRows(
  prisma: PrismaClient,
  filters: AuditLogFilters,
  timeZone: string,
  withAddresses: boolean
): AsyncGenerator<string[]> {
  const whereClause = buildAuditLogWhere(filters, timeZone);
  // Keyset, not offset: each batch starts after the last row read, so events written at the top or
  // rows retention deletes at the bottom while a long export runs neither repeat nor skip a row.
  // The redundant `lte` bound is what Postgres can seek on in the `(createdAt, id)` index; the `OR`
  // alone is only a filter, and every batch would rescan the rows already exported.
  let last: { createdAt: Date; id: string } | undefined;
  for (;;) {
    const after = last && {
      createdAt: { lte: last.createdAt },
      OR: [{ createdAt: { lt: last.createdAt } }, { createdAt: last.createdAt, id: { lt: last.id } }],
    };
    const batch = await prisma.auditLog.findMany({
      where: after ? { AND: [whereClause, after] } : whereClause,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: EXPORT_BATCH_SIZE,
      include: { actor: { select: { firstName: true, lastName: true, username: true, email: true } } },
    });
    if (batch.length === 0) break;

    const subjects = await resolveAuditSubjects(prisma, batch);

    for (const entry of batch) {
      // Pre-session events (login, email verification, password reset) carry no actor but do
      // identify their subject. Both land in the same columns so the export stays one shape;
      // `Attribuzione` is what tells an auditor whether the identity is a proven actor or an
      // inferred subject.
      // Masked before the subject is read from it: a username typed as an address stays masked (ADR-050 (superseded by ADR-060)).
      const subject = auditSubjectOf(withAddresses ? entry : { ...entry, metadata: maskAuditAddresses(entry.metadata) }, subjects);
      const attribution = entry.actorId ? 'utente' : subject.name ? 'soggetto' : 'sistema';
      yield [
        entry.createdAt.toISOString(),
        auditActorName(entry.actor) ?? subject.name ?? '',
        // Another user's address only for a requester who holds `users:read` (ADR-050 (superseded by ADR-060)).
        withAddresses ? (entry.actor?.email ?? subject.email ?? '') : '',
        attribution,
        getAuditActionLabel(entry.action),
        entry.targetType,
        entry.targetId ?? '',
        entry.result,
        entry.ip ?? '',
      ];
    }

    if (batch.length < EXPORT_BATCH_SIZE) break;
    last = batch.at(-1);
  }
}

/** Streams the export as CSV. */
export async function* generateAuditLogCsv(
  prisma: PrismaClient,
  filters: AuditLogFilters,
  timeZone: string,
  withAddresses: boolean
) {
  // Leading BOM (explicit escape, not a literal character, so it doesn't trip no-irregular-whitespace):
  // makes Excel recognize UTF-8, otherwise it mangles accented characters.
  const BOM = '\uFEFF';
  yield `${BOM}${EXPORT_COLUMNS.join(',')}\n`;
  for await (const row of auditLogRows(prisma, filters, timeZone, withAddresses)) yield `${row.map(csvEscape).join(',')}\n`;
}

/** Resolves once `stream` drains or closes, whichever comes first. */
function drainedOrClosed(stream: PassThrough): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      stream.off('drain', done).off('close', done);
      resolve();
    };
    stream.on('drain', done).on('close', done);
  });
}

/**
 * Writes the export as XLSX into `out` row by row, so the workbook never sits whole in memory.
 * Cells are strings, which exceljs writes as text and never as a formula: unlike the CSV, no value
 * needs a leading `'`. A row is added only once `out` has room, and none after it closes.
 */
export async function writeAuditLogXlsx(
  prisma: PrismaClient,
  filters: AuditLogFilters,
  timeZone: string,
  withAddresses: boolean,
  out: PassThrough
): Promise<void> {
  const workbook = createStreamingWorkbook(out, { title: 'Audit Log' });
  const sheet = workbook.addWorksheet('Audit Log', { views: [{ state: 'frozen', ySplit: 1 }] });
  const header = sheet.addRow(EXPORT_COLUMNS);
  applyStreamingHeaderStyle(header, 'report');
  header.commit();
  for await (const row of auditLogRows(prisma, filters, timeZone, withAddresses)) {
    if (out.writableNeedDrain) await drainedOrClosed(out);
    if (out.destroyed) return;
    sheet.addRow(row).commit();
  }
  sheet.commit();
  await workbook.commit();
}

export async function registerAuditLogExportDownloadRoute(
  fastify: FastifyInstance,
  prisma: PrismaClient
): Promise<void> {
  fastify.get<{ Querystring: { token?: string; format?: string } }>(
    '/download/audit-log',
    async (request, reply) => {
      let payload;
      try {
        payload = verifyAuditLogExportToken(request.query.token ?? '');
      } catch {
        reply.code(401).send({ error: 'Unauthorized', message: 'Link di export non valido o scaduto' });
        return;
      }

      // The requester's permissions as they are now, not as they were when the link was made (ADR-050 (superseded by ADR-060)).
      const requester = await prisma.user.findUnique({
        where: { id: payload.userId },
        select: { role: true, isActive: true, tokenVersion: true },
      });
      // A revocation since the link was made (sign-out, password change, forced logout) ends it too.
      const revoked = requester?.tokenVersion !== payload.tokenVersion;
      if (!requester?.isActive || revoked || !hasPermission(requester, 'audit:read_all')) {
        reply.code(403).send({ error: 'Forbidden', message: 'Non hai più accesso al registro attività' });
        return;
      }
      const withAddresses = hasPermission(requester, 'users:read');

      const format = AuditLogExportFormatSchema.safeParse(request.query.format ?? 'csv');
      if (!format.success) {
        reply.code(400).send({ error: 'Bad Request', message: 'Formato di export non valido' });
        return;
      }

      const xlsx = format.data === 'xlsx' ? new PassThrough() : undefined;
      streamRawResponse(
        reply,
        xlsx ?? Readable.from(generateAuditLogCsv(prisma, payload.filters, payload.timeZone, withAddresses)),
        {
          'Content-Type': CONTENT_TYPES[format.data],
          'Content-Disposition': `attachment; filename="audit-log-${calendarDateIn(new Date(), payload.timeZone)}.${format.data}"`,
          'Cache-Control': 'private, no-store',
        },
        err => fastify.log.error({ err }, 'Audit log export stream failed')
      );
      // Awaited: the request owns the writer's reads until it settles, a client leaving included (#345).
      // Its failure reaches the response through the stream's error handler.
      if (xlsx) await writeAuditLogXlsx(prisma, payload.filters, payload.timeZone, withAddresses, xlsx).catch((err: Error) => xlsx.destroy(err));
    }
  );
}
