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
import { portafoglioSeasonState, queryPortafoglioFromPg, queryPortafoglioSalespersonCodes, queryKimoFromPg, queryKimoSalespersonCodes, type PortafoglioSeasonState } from '@luke/nav';

import { appVersion } from '../lib/appVersion';
import { exportTimestamp } from '../lib/export/xlsxStreaming';
import {
  triggerKimoSyncNow,
  isKimoSyncRunning,
} from '../lib/kimoSyncScheduler';
import { onNavPool } from '../lib/navConfig';
import { requirePermission } from '../lib/permissions';
import {
  triggerPortafoglioSyncNow,
  isPortafoglioSyncRunning,
} from '../lib/portafoglioSyncScheduler';
import { withRateLimit } from '../lib/ratelimit';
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
 * Why the replica cannot serve a season's sales reports yet, with the text the user reads. Exported
 * only because the router's emitted declarations name it.
 */
export interface ReportUnavailable {
  reason: Exclude<PortafoglioSeasonState, 'ready'>;
  message: string;
}

type ReportSeason = { code: string; name: string; isActive: boolean };

const UNAVAILABLE_TEXT: Record<ReportUnavailable['reason'], (seasonName: string) => string> = {
  inactive: name => `La stagione ${name} non è attiva: il portafoglio si sincronizza solo per le stagioni attive.`,
  pending: name =>
    `I dati di ${name} non sono ancora sincronizzati. Riprova al termine della sincronizzazione ` +
    'del portafoglio, oppure chiedi a un amministratore di avviarla da Sincronizzazione NAV › Aggiorna ora.',
};

/** Whether the sales reports can be served for a season, from the replica only (#253, owner #47 a). */
async function reportUnavailable(prisma: PrismaClient, season: ReportSeason): Promise<ReportUnavailable | null> {
  const state = await portafoglioSeasonState(prisma, season);
  return state === 'ready' ? null : { reason: state, message: UNAVAILABLE_TEXT[state](season.name) };
}

/**
 * What every sales report and filter reads first: the brand, if the caller may read it, the season,
 * and whether the replica serves it yet. A download refuses an unavailable season with its text; a
 * filter returns it.
 */
async function reportContext(
  ctx: { prisma: PrismaClient; session: { user: { id: string; role: string } } },
  input: { brandId: string; seasonId: string },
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
  return { brand, season, unavailable: await reportUnavailable(ctx.prisma, season) };
}

/**
 * A replica's sync state: its tables, and the two fields of its automatic sync schedule a
 * `sales:read` page shows — never the NAV sync filter itself, which takes `config:read`.
 */
async function replicaSyncState(prisma: PrismaClient, entity: keyof typeof REPLICA_TABLE_PREFIX, isRunning: boolean) {
  const [rows, schedule] = await Promise.all([
    prisma.navPfSyncState.findMany({
      where: { tableName: { startsWith: REPLICA_TABLE_PREFIX[entity] } },
      orderBy: { tableName: 'asc' },
    }),
    prisma.navSyncFilter.findUnique({
      where: { entity },
      select: { autoSyncEnabled: true, intervalMinutes: true },
    }),
  ]);

  return {
    isRunning,
    schedule,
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
   * `unavailable` while the replica cannot serve the season (#253).
   *
   * @auth {sales:read}
   * @input {{ brandId: string (UUID), seasonId: string (UUID) }}
   * @output {{ brand, season, salespersons: { code, name }[], unavailable: { reason: 'inactive' | 'pending', message } | null }}
   */
  getFilters: protectedProcedure
    .use(requirePermission('sales:read'))
    .input(portafoglioBaseInput)
    .query(async ({ input, ctx }) => {
      const { brand, season, unavailable } = await reportContext(ctx, input);
      // With the report's own conditions, so no salesperson is offered for an empty report (#240).
      const salespersonCodes = unavailable
        ? []
        : await queryPortafoglioSalespersonCodes(ctx.prisma, { seasonCode: season.code, trademarkCode: brand.code });
      return {
        brand: { code: brand.code, name: brand.name },
        season: { code: season.code, name: season.name },
        salespersons: await salespersonOptions(ctx.prisma, salespersonCodes),
        unavailable,
      };
    }),

  /**
   * Triggers an immediate NAV→PG portafoglio sync; returns conflict error if a sync is already running.
   *
   * @auth {sales:sync} — only admin holds it: it starts a NAV replica, not a read
   * @input {none}
   * @output {Sync result from triggerPortafoglioSyncNow()}
   */
  triggerSync: protectedProcedure
    .use(requirePermission('sales:sync'))
    .mutation(async ({ ctx }) => {
      ctx.logger.info('sales.statistics.portafoglio.triggerSync: manual request');
      // Through the NAV pool gate, then under the scheduled sync's lock: busy while a sync runs here or
      // on another instance.
      const result = await onNavPool(triggerPortafoglioSyncNow);

      if (result === 'busy') {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Sync già in corso — attendere il completamento',
        });
      }
      if (!result) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'NAV non configurato o sync non disponibile',
        });
      }
      // The scheduler has logged it and told the admins; the caller only needs to know it failed.
      if (result.error) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Sync portafoglio non riuscito' });
      }

      return result;
    }),

  /**
   * Returns the sync state (last sync timestamp, row count, duration) for all nav_pf_* replica tables,
   * and the replica's automatic sync schedule, which the statistics page shows to `sales:read` holders.
   *
   * @auth {sales:read}
   * @input {none}
   * @output {{ isRunning: boolean, schedule: { autoSyncEnabled, intervalMinutes } | null, tables: { tableName, lastSyncedAt, rowCount, lastDurationMs }[] }}
   */
  getSyncState: protectedProcedure
    .use(requirePermission('sales:read'))
    .query(({ ctx }) => replicaSyncState(ctx.prisma, 'portafoglio', isPortafoglioSyncRunning())),

  /**
   * Generates and returns the order portfolio XLSX for a brand+season (base64-encoded) from the PG replica;
   * PRECONDITION_FAILED while the replica cannot serve the season (#253).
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
      const { brand, season, unavailable } = await reportContext(ctx, input);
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
   * with `unavailable` while the portfolio replica cannot serve the season (#253, L45).
   *
   * @auth {sales:read}
   * @input {{ brandId: string (UUID), seasonId: string (UUID) }}
   * @output {{ brand, season, salespersons: { code, name }[], unavailable: { reason: 'inactive' | 'pending', message } | null }}
   */
  getFilters: protectedProcedure
    .use(requirePermission('sales:read'))
    .input(portafoglioBaseInput)
    .query(async ({ input, ctx }) => {
      const { brand, season, unavailable } = await reportContext(ctx, input);
      // Read with the report's own conditions, so no salesperson is offered for an empty report (#233).
      const allCodes = unavailable
        ? []
        : await queryKimoSalespersonCodes(ctx.prisma, { seasonCode: season.code, trademarkCode: brand.code });

      return {
        brand:  { code: brand.code, name: brand.name },
        season: { code: season.code, name: season.name },
        salespersons: await salespersonOptions(ctx.prisma, allCodes),
        unavailable,
      };
    }),

  /**
   * Returns the sync state for all nav_kimo_* replica tables, and the replica's automatic sync schedule.
   *
   * @auth {sales:read}
   * @input {none}
   * @output {{ isRunning: boolean, schedule: { autoSyncEnabled, intervalMinutes } | null, tables: { tableName, lastSyncedAt, rowCount, lastDurationMs }[] }}
   */
  getSyncState: protectedProcedure
    .use(requirePermission('sales:read'))
    .query(({ ctx }) => replicaSyncState(ctx.prisma, 'kimo', isKimoSyncRunning())),

  /**
   * Triggers an immediate NAV→PG KIMO sync; returns conflict error if already running.
   *
   * @auth {sales:sync} — only admin holds it: it starts a NAV replica, not a read
   * @input {none}
   * @output {Sync result from triggerKimoSyncNow()}
   */
  triggerSync: protectedProcedure
    .use(requirePermission('sales:sync'))
    .mutation(async ({ ctx }) => {
      ctx.logger.info('sales.statistics.kimo.triggerSync: manual request');
      // Through the NAV pool gate, then under the scheduled sync's lock: busy while a sync runs here or
      // on another instance.
      const result = await onNavPool(triggerKimoSyncNow);

      if (result === 'busy') {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Sync KIMO già in corso — attendere il completamento',
        });
      }
      if (!result) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'NAV non configurato o sync non disponibile',
        });
      }
      // The scheduler has logged it and told the admins; the caller only needs to know it failed.
      if (result.error) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Sync KIMO non riuscito' });
      }

      return result;
    }),

  /**
   * Generates and returns the Kimo sales+basket XLSX (UNION of nav_pf_* orders and nav_kimo_* baskets) for a brand+season.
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
      const { brand, season, unavailable } = await reportContext(ctx, input);
      // KIMO's orders half reads the portfolio replica: served on the portfolio's completion (L45).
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
