/**
 * tRPC router for the Sales section
 *
 * Exposes:
 *  - sales.statistics.portafoglio.getFilters  — available filters (agents from context)
 *  - sales.statistics.portafoglio.download    — generates order portfolio xlsx
 *  - sales.statistics.kimo.getFilters         — available filters for Kimo+Basket
 *  - sales.statistics.kimo.getSyncState       — sync state of nav_kimo_* tables
 *  - sales.statistics.kimo.triggerSync        — manual trigger for KIMO sync
 *  - sales.statistics.kimo.download           — generates Sales+Basket KIMO xlsx
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { versionLabel } from '@luke/core';
import type { Role } from '@luke/core';
import type { PrismaClient } from '@luke/db';
import {
  KIMO_STATE_TABLE,
  type KimoSyncResult,
  PORTAFOGLIO_STATE_TABLE,
  type PortafoglioSyncResult,
  queryKimoFromPg,
  queryKimoSalespersonCodes,
  queryPortafoglioFromPg,
  queryPortafoglioSalespersonCodes,
} from '@luke/nav';

import { appVersion } from '../lib/appVersion';
import { logAudit, type AuditContext } from '../lib/auditLog';
import { exportTimestamp } from '../lib/export/xlsxStreaming';
import {
  triggerKimoSyncNow,
  isKimoSyncRunning,
} from '../lib/kimoSyncScheduler';
import { onNavPool, readNavConfig } from '../lib/navConfig';
import { nextRunAt, readReplicaAttempt } from '../lib/navSyncCadence';
import { requirePermission } from '../lib/permissions';
import {
  triggerPortafoglioSyncNow,
  isPortafoglioSyncRunning,
} from '../lib/portafoglioSyncScheduler';
import { withRateLimit } from '../lib/ratelimit';
import { kimoBasketAvailability, portafoglioAvailability, type ReplicaAvailability, type ReplicaState } from '../lib/replicaAvailability';
import { router, protectedProcedure } from '../lib/trpc';
import { getUserTimeZone, resolveUserTimeZone } from '../lib/userTimeZone';
import { getUserAllowedBrandIds } from '../services/context.service';
import { buildKimoXlsx } from '../services/kimo.statistics';
import { buildPortafoglioXlsx } from '../services/sales.statistics';


// ─── Input schema ─────────────────────────────────────────────────────────────

const portafoglioBaseInput = z.object({
  brandId: z.uuid('Brand ID non valido'),
  seasonId: z.uuid('Season ID non valido'),
});

const portafoglioDownloadInput = portafoglioBaseInput.extend({
  salespersonCode: z.string().min(1).optional(),
  customerCode: z.string().min(1).optional(),
});

/**
 * The filter options for a list of salesperson codes: each with its name from `nav_pf_salesperson`
 * (blank when the replica has none), sorted by name.
 */
async function salespersonOptions(prisma: PrismaClient, codes: string[]): Promise<{ code: string; name: string }[]> {
  if (!codes.length) return [];
  const rows = await prisma.navPfSalesperson.findMany({
    where: { code: { in: codes } },
    select: { code: true, name: true },
  });
  const names = new Map(rows.map(r => [r.code, r.name ?? '']));
  return codes
    .map(code => ({ code, name: names.get(code) ?? '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ─── Sub-router: portafoglio ──────────────────────────────────────────────────

/** The prefix of a replica's tables: both replicas record their tables in `navPfSyncState`. */
const REPLICA_TABLE_PREFIX = { portafoglio: 'nav_pf_', kimo: 'nav_kimo_' } as const;

/**
 * Why the replicas cannot serve a season's sales report yet, with the text the user reads. Exported only
 * because the router's emitted declarations name it.
 */
export interface ReportUnavailable {
  reason: Exclude<ReplicaState, 'ready'>;
  message: string;
}

/**
 * When one half of a served report last completed a sync, and whether a later run failed (#319, owner
 * #128 b): informative only, the report stays served. `completedAt` is null on a row covered before it was
 * recorded. Exported only because the router's emitted declarations name it.
 */
export interface ReportFreshness {
  source: 'orders' | 'basket';
  completedAt: Date | null;
  behind: boolean;
}

type ReportSeason = { code: string; name: string; isActive: boolean };

const UNAVAILABLE_TEXT = {
  inactive: (name: string) => `La stagione ${name} non è attiva: il portafoglio si sincronizza solo per le stagioni attive.`,
  pending: {
    orders: (name: string) =>
      `I dati di ${name} non sono ancora sincronizzati. Riprova al termine della sincronizzazione ` +
      'del portafoglio, oppure chiedi a un amministratore di avviarla da Sincronizzazione NAV › Aggiorna ora.',
    basket: () =>
      'I dati KIMO non sono ancora sincronizzati. Riprova al termine della sincronizzazione KIMO, ' +
      'oppure chiedi a un amministratore di avviarla da Sincronizzazione NAV › Aggiorna ora.',
  },
  failing: {
    orders: (name: string) =>
      `I dati di ${name} non sono disponibili: la sincronizzazione del portafoglio non si sta completando. ` +
      'Contatta un amministratore.',
    basket: () =>
      'I dati KIMO non sono disponibili: la sincronizzazione KIMO non si sta completando. Contatta un amministratore.',
  },
} as const satisfies Record<ReportUnavailable['reason'], unknown>;

/** The worst half decides a refused report's text: an inactive season, then a failing sync, then a pending one. */
const UNAVAILABLE_RANK: Record<ReportUnavailable['reason'], number> = { inactive: 3, failing: 2, pending: 1 };

/**
 * Whether a season's sales report can be served from the replicas (#253, #319, owner #47 a): the portfolio
 * alone, or for KIMO its orders half (the portfolio replica, L45) and its basket half (L58). Served only when
 * every half is ready, with each half's last completion; otherwise refused with the worst half's text.
 */
async function reportAvailability(
  prisma: PrismaClient,
  season: ReportSeason,
  report: keyof typeof REPLICA_TABLE_PREFIX,
): Promise<{ unavailable: ReportUnavailable | null; freshness: ReportFreshness[] }> {
  const halves: [ReportFreshness['source'], ReplicaAvailability][] = [['orders', await portafoglioAvailability(prisma, season)]];
  if (report === 'kimo') halves.push(['basket', await kimoBasketAvailability(prisma)]);
  let unavailable: ReportUnavailable | null = null;
  const freshness: ReportFreshness[] = [];
  for (const [source, half] of halves) {
    if (half.state === 'ready') {
      freshness.push({ source, completedAt: half.completedAt, behind: half.behind });
    } else if (!unavailable || UNAVAILABLE_RANK[half.state] > UNAVAILABLE_RANK[unavailable.reason]) {
      const message = half.state === 'inactive' ? UNAVAILABLE_TEXT.inactive(season.name) : UNAVAILABLE_TEXT[half.state][source](season.name);
      unavailable = { reason: half.state, message };
    }
  }
  return unavailable ? { unavailable, freshness: [] } : { unavailable: null, freshness };
}

/**
 * What every sales report and filter reads first: the brand, if the caller may read it, the season,
 * and whether the replicas serve the report yet. A download refuses an unavailable season with its text; a
 * filter returns it, or the halves' last completions.
 */
async function reportContext(
  ctx: { prisma: PrismaClient; session: { user: { id: string; role: string } } },
  input: { brandId: string; seasonId: string },
  report: keyof typeof REPLICA_TABLE_PREFIX,
) {
  const [allowedBrands, brand, season] = await Promise.all([
    getUserAllowedBrandIds(ctx.session.user.id, ctx.prisma, ctx.session.user.role as Role),
    ctx.prisma.brand.findUnique({ where: { id: input.brandId }, select: { code: true, name: true } }),
    ctx.prisma.season.findUnique({ where: { id: input.seasonId }, select: { code: true, name: true, isActive: true } }),
  ]);
  if (allowedBrands !== null && !allowedBrands.includes(input.brandId)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Accesso al brand non consentito' });
  }
  if (!brand || !season) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Brand o stagione non trovati' });
  }
  return { brand, season, ...(await reportAvailability(ctx.prisma, season, report)) };
}

const REPLICA_STATE_TABLE = { portafoglio: PORTAFOGLIO_STATE_TABLE, kimo: KIMO_STATE_TABLE } as const;

/**
 * The audit row of a manual replica sync, as `NAV_SYNC_RUN` records the master-data sync: its duration
 * and the rows it wrote, FAILURE when it failed or threw. `null` is a sync that could not run (the NAV
 * configuration refused, the scheduler lock unavailable, the scheduler not registered): FAILURE, no
 * figures. A sync turned away as busy leaves no row.
 */
function logReplicaSyncRun(
  ctx: AuditContext,
  action: 'PORTAFOGLIO_SYNC_RUN' | 'KIMO_SYNC_RUN',
  run: PortafoglioSyncResult | KimoSyncResult | null
): Promise<void> {
  return logAudit(ctx, {
    action,
    targetType: 'NavSync',
    result: !run || run.error ? 'FAILURE' : 'SUCCESS',
    metadata: {
      durationMs: run?.totalDurationMs,
      upserted: run?.stats.reduce((sum, t) => sum + t.rowsUpserted, 0),
    },
  });
}

/** What each manual replica sync is audited as, starts, and calls itself in its answers. */
const MANUAL_SYNC = {
  portafoglio: { action: 'PORTAFOGLIO_SYNC_RUN', trigger: () => triggerPortafoglioSyncNow(), label: 'portafoglio' },
  kimo: { action: 'KIMO_SYNC_RUN', trigger: () => triggerKimoSyncNow(), label: 'KIMO' },
} as const;

/**
 * A manual replica sync, each case answered for what it is (#362). The NAV configuration is read
 * first (`readNavConfig`): incomplete → PRECONDITION_FAILED, a value that does not decrypt →
 * BAD_REQUEST, before any run, so no replica failure is recorded and no admin is told. A sync running
 * → CONFLICT; a run that failed or threw → INTERNAL_SERVER_ERROR; the scheduler lock unavailable →
 * PRECONDITION_FAILED (#107). All through the NAV pool gate, the run under the scheduled sync's lock,
 * so it is busy while a sync runs here or on another instance. Audited by `logReplicaSyncRun`; the
 * configuration refusal as a FAILURE with no figures.
 */
async function runManualReplicaSync<R extends PortafoglioSyncResult | KimoSyncResult>(
  ctx: AuditContext & { prisma: PrismaClient },
  { action, trigger, label }: {
    action: (typeof MANUAL_SYNC)[keyof typeof MANUAL_SYNC]['action'];
    trigger: () => Promise<R | null | 'busy'>;
    label: string;
  }
): Promise<R> {
  const result = await onNavPool(async () => {
    await readNavConfig(ctx.prisma).catch(async (err: unknown) => {
      await logReplicaSyncRun(ctx, action, null);
      throw err;
    });
    return trigger();
  });

  if (result === 'busy') {
    throw new TRPCError({ code: 'CONFLICT', message: `Sync ${label} già in corso — attendere il completamento` });
  }
  await logReplicaSyncRun(ctx, action, result);
  // The scheduler lock could not be taken or released (logged by `runManually`), or the scheduler is
  // not registered: a handled refusal, not a bare 500, and not "not configured" (#107, #362).
  if (!result) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: `Sync ${label} non disponibile al momento: riprova tra poco` });
  }
  // A failed run has been logged by the scheduler and told to the admins; the caller only needs to know.
  if (result.error) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: `Sync ${label} non riuscito` });
  }
  return result;
}

/**
 * A replica's sync state: its tables, the two fields of its automatic sync schedule a `sales:read` page
 * shows — never the NAV sync filter itself, which takes `config:read` — and when the next automatic run is
 * due (#320), as the scheduler reckons it: one interval after the last attempt (`readReplicaAttempt`), a failed
 * one included. `null` with the automatic sync off or before any run.
 */
async function replicaSyncState(prisma: PrismaClient, entity: keyof typeof REPLICA_TABLE_PREFIX, isRunning: boolean) {
  const [rows, schedule, lastAttempt] = await Promise.all([
    prisma.navPfSyncState.findMany({
      // Only tables that synced: a failed first run creates its header row with no sync (`recordReplicaFailure`).
      where: { tableName: { startsWith: REPLICA_TABLE_PREFIX[entity] }, lastSyncedAt: { not: null } },
      orderBy: { tableName: 'asc' },
    }),
    prisma.navSyncFilter.findUnique({
      where: { entity },
      select: { autoSyncEnabled: true, intervalMinutes: true },
    }),
    readReplicaAttempt(prisma, REPLICA_STATE_TABLE[entity]),
  ]);

  return {
    isRunning,
    schedule,
    nextSyncAt: schedule?.autoSyncEnabled ? nextRunAt(lastAttempt, schedule.intervalMinutes) : null,
    tables: rows.map(r => ({
      tableName: r.tableName,
      lastSyncedAt: r.lastSyncedAt,
      rowCount: r.rowCount,
      lastDurationMs: r.lastDurationMs,
    })),
  };
}

const portafoglioRouter = router({
  /**
   * Returns available filter options (salespersons) for the order portfolio of a brand+season: exactly
   * the salespersons the report can return (`queryPortafoglioSalespersonCodes`, #240), or none with
   * `unavailable` while the replica cannot serve the season (#253), else the last completed run (#319).
   *
   * @auth {sales:read}
   * @input {{ brandId: string (UUID), seasonId: string (UUID) }}
   * @output {{ brand, season, salespersons: { code, name }[], unavailable: { reason: 'inactive' | 'pending' | 'failing', message } | null, freshness: { source: 'orders', completedAt: Date | null, behind: boolean }[] }}
   */
  getFilters: protectedProcedure
    .use(requirePermission('sales:read'))
    .input(portafoglioBaseInput)
    .query(async ({ input, ctx }) => {
      const { brand, season, unavailable, freshness } = await reportContext(ctx, input, 'portafoglio');
      // With the report's own conditions, so no salesperson is offered for an empty report (#240).
      const salespersonCodes = unavailable
        ? []
        : await queryPortafoglioSalespersonCodes(ctx.prisma, { seasonCode: season.code, trademarkCode: brand.code });
      return {
        brand: { code: brand.code, name: brand.name },
        season: { code: season.code, name: season.name },
        salespersons: await salespersonOptions(ctx.prisma, salespersonCodes),
        unavailable,
        freshness,
      };
    }),

  /**
   * Triggers an immediate NAV→PG portafoglio sync (`runManualReplicaSync`).
   *
   * @auth {sales:sync} — only admin holds it: it starts a NAV replica, not a read
   * @input {none}
   * @output {Sync result from triggerPortafoglioSyncNow()}
   */
  triggerSync: protectedProcedure
    .use(requirePermission('sales:sync'))
    .mutation(async ({ ctx }) => {
      ctx.logger.info('sales.statistics.portafoglio.triggerSync: manual request');
      return runManualReplicaSync(ctx, MANUAL_SYNC.portafoglio);
    }),

  /**
   * Returns the sync state (last sync timestamp, row count, duration) for all nav_pf_* replica tables,
   * and the replica's automatic sync schedule, which the statistics page shows to `sales:read` holders.
   *
   * @auth {sales:read}
   * @input {none}
   * @output {{ isRunning: boolean, schedule: { autoSyncEnabled, intervalMinutes } | null, nextSyncAt: Date | null, tables: { tableName, lastSyncedAt, rowCount, lastDurationMs }[] }}
   */
  getSyncState: protectedProcedure
    .use(requirePermission('sales:read'))
    .query(({ ctx }) => replicaSyncState(ctx.prisma, 'portafoglio', isPortafoglioSyncRunning())),

  /**
   * Generates and returns the order portfolio XLSX for a brand+season (base64-encoded) from the PG replica;
   * PRECONDITION_FAILED while the replica cannot serve the season (#253, #319).
   *
   * @auth {sales:read}
   * @input {{ brandId, seasonId, salespersonCode?, customerCode? }}
   * @output {{ data: string (base64), filename: string, rowCount: number, queryDurationMs: number }}
   */
  download: protectedProcedure
    .use(requirePermission('sales:read'))
    .use(withRateLimit('exportGeneration'))
    .input(portafoglioDownloadInput)
    .mutation(async ({ input, ctx }) => {
      const { brand, season, unavailable } = await reportContext(ctx, input, 'portafoglio');
      if (unavailable) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: unavailable.message });

      ctx.logger.info(
        {
          brandCode: brand.code,
          seasonCode: season.code,
          salespersonCode: input.salespersonCode,
          customerCode: input.customerCode,
        },
        'sales.statistics.portafoglio.download start',
      );

      const queryStart = Date.now();
      const rows = await queryPortafoglioFromPg(ctx.prisma, {
        seasonCode: season.code,
        trademarkCode: brand.code,
        salespersonCode: input.salespersonCode,
        customerCode: input.customerCode,
      });

      const queryDurationMs = Date.now() - queryStart;
      ctx.logger.info({ rowCount: rows.length, queryDurationMs }, 'portafoglio download query done');

      // Builds xlsx
      const sheetName = `${season.code}_${brand.code}`;
      const dbUser = await ctx.prisma.user.findUnique({
        where: { id: ctx.session.user.id },
        select: { firstName: true, lastName: true, email: true },
      });
      const authorName = [dbUser?.firstName, dbUser?.lastName].filter(Boolean).join(' ') || dbUser?.email || ctx.session.user.email;
      const buffer = await buildPortafoglioXlsx(rows, sheetName, {
        title: 'Analisi Vendite',
        subject: `${brand.name} - ${season.code}`,
        author: authorName,
        manager: `Luke - ${versionLabel(appVersion())}`,
      });
      const stamp = exportTimestamp(await getUserTimeZone(ctx.prisma, ctx.session.user.id, ctx.logger));
      const filterSuffix = input.customerCode
        ? `_${input.customerCode}`
        : input.salespersonCode
          ? `_${input.salespersonCode}`
          : '';
      const filename = `Luke-AnalisiVendite-${stamp}-(${season.code}_${brand.code}${filterSuffix}).xlsx`;

      return {
        data: buffer.toString('base64'),
        filename,
        rowCount: rows.length,
        queryDurationMs,
      };
    }),
});

// ─── Sub-router: kimo ─────────────────────────────────────────────────────────

const kimoRouter = router({
  /**
   * Returns available filter options (salespersons) for the Kimo sales+basket report: exactly the
   * salespersons the report can return for the brand and season (`queryKimoSalespersonCodes`), or none
   * with `unavailable` while either replica cannot serve the season (#253, L45, L58), else the last completed
   * run of each half (#319).
   *
   * @auth {sales:read}
   * @input {{ brandId: string (UUID), seasonId: string (UUID) }}
   * @output {{ brand, season, salespersons: { code, name }[], unavailable: { reason: 'inactive' | 'pending' | 'failing', message } | null, freshness: { source: 'orders' | 'basket', completedAt: Date | null, behind: boolean }[] }}
   */
  getFilters: protectedProcedure
    .use(requirePermission('sales:read'))
    .input(portafoglioBaseInput)
    .query(async ({ input, ctx }) => {
      const { brand, season, unavailable, freshness } = await reportContext(ctx, input, 'kimo');
      // Read with the report's own conditions, so no salesperson is offered for an empty report (#233).
      const allCodes = unavailable
        ? []
        : await queryKimoSalespersonCodes(ctx.prisma, { seasonCode: season.code, trademarkCode: brand.code });

      return {
        brand:  { code: brand.code, name: brand.name },
        season: { code: season.code, name: season.name },
        salespersons: await salespersonOptions(ctx.prisma, allCodes),
        unavailable,
        freshness,
      };
    }),

  /**
   * Returns the sync state for all nav_kimo_* replica tables, and the replica's automatic sync schedule.
   *
   * @auth {sales:read}
   * @input {none}
   * @output {{ isRunning: boolean, schedule: { autoSyncEnabled, intervalMinutes } | null, nextSyncAt: Date | null, tables: { tableName, lastSyncedAt, rowCount, lastDurationMs }[] }}
   */
  getSyncState: protectedProcedure
    .use(requirePermission('sales:read'))
    .query(({ ctx }) => replicaSyncState(ctx.prisma, 'kimo', isKimoSyncRunning())),

  /**
   * Triggers an immediate NAV→PG KIMO sync (`runManualReplicaSync`).
   *
   * @auth {sales:sync} — only admin holds it: it starts a NAV replica, not a read
   * @input {none}
   * @output {Sync result from triggerKimoSyncNow()}
   */
  triggerSync: protectedProcedure
    .use(requirePermission('sales:sync'))
    .mutation(async ({ ctx }) => {
      ctx.logger.info('sales.statistics.kimo.triggerSync: manual request');
      return runManualReplicaSync(ctx, MANUAL_SYNC.kimo);
    }),

  /**
   * Generates and returns the Kimo sales+basket XLSX (UNION of nav_pf_* orders and nav_kimo_* baskets) for a brand+season;
   * PRECONDITION_FAILED while either replica cannot serve the season (L45, L58).
   *
   * @auth {sales:read}
   * @input {{ brandId, seasonId, salespersonCode?, customerCode? }}
   * @output {{ data: string (base64), filename: string, rowCount: number, queryDurationMs: number }}
   */
  download: protectedProcedure
    .use(requirePermission('sales:read'))
    .use(withRateLimit('exportGeneration'))
    .input(portafoglioDownloadInput)
    .mutation(async ({ input, ctx }) => {
      const { brand, season, unavailable } = await reportContext(ctx, input, 'kimo');
      if (unavailable) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: unavailable.message });

      ctx.logger.info(
        {
          brandCode: brand.code,
          seasonCode: season.code,
          salespersonCode: input.salespersonCode,
          customerCode: input.customerCode,
        },
        'sales.statistics.kimo.download start',
      );

      const queryStart = Date.now();
      const rows = await queryKimoFromPg(ctx.prisma, {
        seasonCode:     season.code,
        trademarkCode:  brand.code,
        salespersonCode: input.salespersonCode,
        customerCode:   input.customerCode,
      });
      const queryDurationMs = Date.now() - queryStart;

      ctx.logger.info({ rowCount: rows.length, queryDurationMs }, 'kimo download query done');

      const sheetName = `${season.code}_${brand.code}_Kimo`;
      const dbUser = await ctx.prisma.user.findUnique({
        where: { id: ctx.session.user.id },
        select: { firstName: true, lastName: true, email: true, timezone: true },
      });
      const authorName =
        [dbUser?.firstName, dbUser?.lastName].filter(Boolean).join(' ') ||
        dbUser?.email ||
        ctx.session.user.email;

      // One zone for the cells, their headers and the file name.
      const timeZone = await resolveUserTimeZone(ctx.prisma, { id: ctx.session.user.id, timezone: dbUser?.timezone ?? '' }, ctx.logger);
      const buffer = await buildKimoXlsx(rows, timeZone, sheetName, {
        title:   'Vendite + Bidone Kimo',
        subject: `${brand.name} - ${season.code}`,
        author:  authorName,
        manager: `Luke - ${versionLabel(appVersion())}`,
      });

      const stamp = exportTimestamp(timeZone);
      const filterSuffix = input.customerCode
        ? `_${input.customerCode}`
        : input.salespersonCode
          ? `_${input.salespersonCode}`
          : '';
      const filename = `Luke-KimoBidone-${stamp}-(${season.code}_${brand.code}${filterSuffix}).xlsx`;

      return {
        data: buffer.toString('base64'),
        filename,
        rowCount: rows.length,
        queryDurationMs,
      };
    }),
});

// ─── Router principale vendite ────────────────────────────────────────────────

export const salesRouter = router({
  statistics: router({
    portafoglio: portafoglioRouter,
    kimo: kimoRouter,
  }),
});
