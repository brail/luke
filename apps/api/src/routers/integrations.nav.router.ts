/**
 * NAV sub-router for integrations
 * Handles configuration, connection testing, and synchronization
 * for Microsoft Dynamics NAV (SQL Server)
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { INPUT_LIST_MAX, NAV_MASTER_DATA_ENTITIES, NAV_SYNC_ENTITIES, NavSyncScheduleInputSchema, boundedArray, calendarDateOf, isInstantInRange, navConfigSchema, type CalendarDate } from '@luke/core';
import { createSyncRequest, getNavDbConfig, getPool, closePool, NavConfigIncompleteError, navConnectionChanged, navDateOrNull, runNavSync, testNavConnection, sanitizeCompany } from '@luke/nav';

import { logAudit } from '../lib/auditLog';
import { ConfigDecryptionError, getConfig, getConfigForForm, saveConfigs } from '../lib/configManager';
import { externalCheckFailed } from '../lib/error';
import { navLogger } from '../lib/logger';
import { navQueryFailed, onNavPool, readNavConfig } from '../lib/navConfig';
import { navConfigChanges, pauseNavPool, resumeNavPool } from '../lib/navPoolGate';
import { requirePermission } from '../lib/permissions';
import { enforceRateLimit } from '../lib/ratelimit';
import { resolveRateLimitPolicy } from '../lib/rateLimitPolicy';
import { runManually } from '../lib/schedulerLock';
import { router, protectedProcedure } from '../lib/trpc';

/**
 * A NAV date column as a calendar day: `null` when NAV left it blank, or when it lies outside the
 * supported range, so one bad value empties its cell instead of failing the whole preview
 * (ADR-035 (superseded by ADR-036), §Bounds, §External dates).
 */
function navCalendarDate(value: Date | null): CalendarDate | null {
  const date = navDateOrNull(value);
  return date && isInstantInRange(date, { allDay: true }) ? calendarDateOf(date) : null;
}

// ── Sync sub-router ───────────────────────────────────────────────────────────

const navSyncRouter = router({
  /**
   * Queries NAV SQL Server directly (not the PG replica) for a live preview of vendor/brand/season records.
   *
   * @auth {config:read}
   * @input {{ entity: "vendor" | "brand" | "season" }}
   * @output {Array<{ navNo, name, city, countryCode, blocked, startingDate, endingDate }>} — season days as `YYYY-MM-DD`
   */
  preview: protectedProcedure
    .use(requirePermission('config:read'))
    .input(z.object({ entity: z.enum(NAV_MASTER_DATA_ENTITIES) }))
    .query(({ input, ctx }) => onNavPool(async () => {
      const config = await readNavConfig(ctx.prisma);
      const pool = await getPool(config).catch((e: unknown) => {
        throw navQueryFailed(ctx.logger, e, 'preview');
      });

      if (input.entity === 'brand') {
        const tableName = `[${sanitizeCompany(config.company)}$Brand]`;
        let result;
        try {
          const req = createSyncRequest(pool);
          result = await req.query<{ 'Code': string; 'Description': string | null }>(`
            SELECT [Code], [Description]
            FROM ${tableName}
            ORDER BY [Code]
          `);
        } catch (e: unknown) {
          throw navQueryFailed(ctx.logger, e, 'preview');
        }
        return result.recordset.map(row => ({
          navNo: row['Code'],
          name: row['Description'] ?? '',
          city: null,
          countryCode: null,
          blocked: 0,
          startingDate: null,
          endingDate: null,
        }));
      }

      if (input.entity === 'season') {
        const tableName = `[${sanitizeCompany(config.company)}$Season]`;
        let result;
        try {
          const req = createSyncRequest(pool);
          result = await req.query<{
            'Code': string;
            'Description': string | null;
            'Starting Date': Date | null;
            'Ending Date': Date | null;
          }>(`
            SELECT [Code], [Description], [Starting Date], [Ending Date]
            FROM ${tableName}
            ORDER BY [Code]
          `);
        } catch (e: unknown) {
          throw navQueryFailed(ctx.logger, e, 'preview');
        }
        return result.recordset.map(row => ({
          navNo: row['Code'],
          name: row['Description'] ?? '',
          city: null,
          countryCode: null,
          blocked: 0,
          startingDate: navCalendarDate(row['Starting Date']),
          endingDate: navCalendarDate(row['Ending Date']),
        }));
      }

      // vendor (default)
      const tableName = `[${sanitizeCompany(config.company)}$Vendor]`;

      type NavVendorRow = {
        'No_': string;
        'Name': string;
        'City': string | null;
        'Country_Region Code': string | null;
        'Blocked': number;
      };

      let result;
      try {
        const req = createSyncRequest(pool);
        result = await req.query<NavVendorRow>(`
          SELECT [No_], [Name], [City], [Country_Region Code], [Blocked]
          FROM ${tableName}
          ORDER BY [Name]
        `);
      } catch (e: unknown) {
        throw navQueryFailed(ctx.logger, e, 'preview');
      }

      return result.recordset.map(row => ({
        navNo: row['No_'],
        name: row['Name'] ?? '',
        city: row['City'] ?? null,
        countryCode: row['Country_Region Code'] ?? null,
        blocked: row['Blocked'] ?? 0,
        startingDate: null,
        endingDate: null,
      }));
    })),

  /**
   * Returns the auto-sync schedule status (enabled, intervalMinutes) and the outcome
   * of the most recent scheduled sync attempt for all NAV sync entities.
   *
   * @auth {config:read}
   * @input {none}
   * @output {Record<string, { autoSyncEnabled: boolean, intervalMinutes: number, lastSyncStatus: string | null, lastSyncError: string | null, lastSyncAt: Date | null }>}
   */
  getStatus: protectedProcedure
    .use(requirePermission('config:read'))
    .query(async ({ ctx }) => {
      const filters = await ctx.prisma.navSyncFilter.findMany({
        select: {
          entity: true,
          autoSyncEnabled: true,
          intervalMinutes: true,
          lastSyncStatus: true,
          lastSyncError: true,
          lastSyncAt: true,
        },
      });
      return Object.fromEntries(
        filters.map(f => [
          f.entity,
          {
            autoSyncEnabled: f.autoSyncEnabled,
            intervalMinutes: f.intervalMinutes,
            lastSyncStatus: f.lastSyncStatus,
            lastSyncError: f.lastSyncError,
            lastSyncAt: f.lastSyncAt,
          },
        ])
      ) as Record<
        string,
        {
          autoSyncEnabled: boolean;
          intervalMinutes: number;
          lastSyncStatus: string | null;
          lastSyncError: string | null;
          lastSyncAt: Date | null;
        }
      >;
    }),

  /**
   * Saves the auto-sync schedule for a NAV entity; creates the filter with mode='all' if absent.
   *
   * @auth {config:update}
   * @input {{ entity, autoSyncEnabled: boolean, intervalMinutes: number }}
   * @output {NavSyncFilter}
   */
  saveSyncSchedule: protectedProcedure
    .use(requirePermission('config:update'))
    .input(NavSyncScheduleInputSchema)
    .mutation(async ({ input, ctx }) => {
      const filter = await ctx.prisma.navSyncFilter.upsert({
        where: { entity: input.entity },
        create: {
          entity: input.entity,
          mode: 'all',
          navNos: [],
          autoSyncEnabled: input.autoSyncEnabled,
          intervalMinutes: input.intervalMinutes,
        },
        update: {
          autoSyncEnabled: input.autoSyncEnabled,
          intervalMinutes: input.intervalMinutes,
        },
      });

      await logAudit(ctx, {
        action: 'CONFIG_NAV_SYNC_SCHEDULE_UPDATE',
        targetType: 'NavSyncFilter',
        targetId: input.entity,
        result: 'SUCCESS',
        metadata: { entity: input.entity, autoSyncEnabled: input.autoSyncEnabled, intervalMinutes: input.intervalMinutes },
      });

      ctx.logger.info(
        { entity: input.entity, autoSyncEnabled: input.autoSyncEnabled, intervalMinutes: input.intervalMinutes },
        'NavSyncFilter schedule updated'
      );

      return filter;
    }),

  /**
   * Returns the current NavSyncFilter for the given entity.
   *
   * @auth {config:read}
   * @input {{ entity: string }}
   * @output {NavSyncFilter | null}
   */
  getFilter: protectedProcedure
    .use(requirePermission('config:read'))
    .input(z.object({ entity: z.enum(NAV_SYNC_ENTITIES) }))
    .query(async ({ input, ctx }) => {
      return ctx.prisma.navSyncFilter.findUnique({
        where: { entity: input.entity },
      });
    }),

  /**
   * Upserts the NavSyncFilter for an entity (mode, navNos whitelist/exclude, active flag).
   *
   * @auth {config:update}
   * @input {{ entity, mode: "all"|"whitelist"|"exclude", navNos: string[], active? }}
   * @output {NavSyncFilter}
   */
  saveFilter: protectedProcedure
    .use(requirePermission('config:update'))
    .input(z.object({
      entity: z.enum(NAV_SYNC_ENTITIES),
      mode: z.enum(['all', 'whitelist', 'exclude']),
      navNos: boundedArray(z.string(), INPUT_LIST_MAX.navCodes),
      active: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const navNos = input.mode === 'all' ? [] : [...new Set(input.navNos)];

      const filter = await ctx.prisma.navSyncFilter.upsert({
        where: { entity: input.entity },
        create: { entity: input.entity, mode: input.mode, navNos, active: input.active ?? true },
        update: { mode: input.mode, navNos, ...(input.active !== undefined && { active: input.active }) },
      });

      await logAudit(ctx, {
        action: 'CONFIG_NAV_FILTER_UPDATE',
        targetType: 'NavSyncFilter',
        targetId: input.entity,
        result: 'SUCCESS',
        metadata: { entity: input.entity, mode: input.mode, navNosCount: navNos.length },
      });

      ctx.logger.info(
        { entity: input.entity, mode: input.mode, navNosCount: navNos.length },
        'NavSyncFilter updated'
      );

      return filter;
    }),

  /**
   * Triggers an on-demand NAV sync for a single entity; returns per-entity results with durationMs.
   *
   * @auth {config:update}
   * @input {{ entity: "vendor" | "brand" | "season" }}
   * @output {{ results: Array<{ entity, upserted, unlinked, errors, skipped, filterMode, durationMs }> }}
   */
  run: protectedProcedure
    .use(requirePermission('config:update'))
    .input(z.object({ entity: z.enum(NAV_MASTER_DATA_ENTITIES) }))
    .mutation(async ({ input, ctx }) => {
      // Before the budget below: an answer the admin can act on must not spend the one attempt.
      await readNavConfig(ctx.prisma);

      // Through the pool gate, then under the same lock as the scheduled sync of this entity, so it
      // never overlaps that sync nor a change of the NAV settings.
      const report = await onNavPool(async () => {
        // Inside the gate, so a request it turns away spends no attempt. One manual sync per entity
        // per window, not one for all three: syncing vendors must not block brands. Keyed by user and
        // entity here, where the entity is known, whatever `keyBy` the policy carries (the AppConfig
        // override has no writer). The scheduler lock keeps two syncs of one entity apart, so at most
        // one per entity runs at a time.
        const policy = await resolveRateLimitPolicy('navSyncTrigger', ctx.prisma);
        enforceRateLimit('navSyncTrigger', `${ctx.session.user.id}:${input.entity}`, policy);
        return runManually(ctx.prisma, `nav-sync:${input.entity}`, () =>
          runNavSync(ctx.prisma, getConfig, navLogger, input.entity),
        );
      }).catch(async (err: unknown) => {
        // The gate and the rate limit answer with their own TRPCError; anything else is the sync's.
        if (err instanceof TRPCError) throw err;
        ctx.logger.error({ err, entity: input.entity }, 'NAV manual sync failed');
        await logAudit(ctx, {
          action: 'NAV_SYNC_RUN',
          targetType: 'NavSync',
          result: 'FAILURE',
          metadata: { results: [{ entity: input.entity }] },
        });
        // The cause is in the log only (#193).
        throw externalCheckFailed('Sincronizzazione NAV non riuscita: verifica connessione e company');
      });
      if (report === 'busy') {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Sincronizzazione già in corso per questa entità, riprova tra poco',
        });
      }
      // The scheduler lock could not be taken or released: a database fault, logged by `runManually`.
      if (!report) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'NAV sync lock unavailable' });

      const { result } = report;
      const durationMs = report.completedAt.getTime() - report.startedAt.getTime();

      await logAudit(ctx, {
        action: 'NAV_SYNC_RUN',
        targetType: 'NavSync',
        result: 'SUCCESS',
        metadata: {
          durationMs,
          results: [{
            entity: result.entity,
            upserted: result.upserted,
            unlinked: result.unlinked,
            errors: result.errors,
            skipped: result.skipped,
          }],
        },
      });

      return {
        results: [{
          entity: result.entity,
          upserted: result.upserted,
          unlinked: result.unlinked,
          errors: result.errors,
          skipped: result.skipped,
          filterMode: result.filterMode,
          durationMs,
        }],
      };
    }),
});

// ── Vendors sub-router ────────────────────────────────────────────────────────

const navVendorsRouter = router({
  /**
   * Lists vendors synced from NAV in the local PG replica (not a live NAV query).
   *
   * @auth {vendors:read}
   * @input {none}
   * @output {Array<{ navNo, name, searchName }>} — sorted by searchName ascending.
   */
  list: protectedProcedure
    .use(requirePermission('vendors:read'))
    .query(async ({ ctx }) => {
      return ctx.prisma.navVendor.findMany({
        select: { navNo: true, name: true, searchName: true },
        orderBy: { searchName: 'asc' },
      });
    }),
});

// ── Brands sub-router ─────────────────────────────────────────────────────────

const navBrandsRouter = router({
  /**
   * Lists NAV brands from the local replica, excluding codes already linked to a local brand (except excludeLinkedTo).
   *
   * @auth {brands:create | brands:update}
   * @input {{ excludeLinkedTo?: string }} — navCode of the brand currently being edited.
   * @output {Array<{ navCode, description }>}
   */
  list: protectedProcedure
    .use(requirePermission(['brands:create', 'brands:update']))
    // Rule 5: dialog-only read, brand create/edit dialog NAV link picker: either dialog's permission.
    .input(z.object({ excludeLinkedTo: z.string().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const linkedCodes = await ctx.prisma.brand.findMany({
        where: {
          navBrandId: { not: null },
          ...(input?.excludeLinkedTo ? { navBrandId: { not: input.excludeLinkedTo } } : {}),
        },
        select: { navBrandId: true },
      });
      const usedCodes = linkedCodes
        .filter((b): b is typeof b & { navBrandId: string } => b.navBrandId != null)
        .map(b => b.navBrandId);

      return ctx.prisma.navBrand.findMany({
        where: usedCodes.length > 0 ? { navCode: { notIn: usedCodes } } : undefined,
        select: { navCode: true, description: true },
        orderBy: { navCode: 'asc' },
      });
    }),
});

// ── Seasons sub-router ────────────────────────────────────────────────────────

const navSeasonsRouter = router({
  /**
   * Lists NAV seasons from the local replica, excluding codes already linked to a local season (except excludeLinkedTo).
   *
   * @auth {seasons:create | seasons:update}
   * @input {{ excludeLinkedTo?: string }} — navCode of the season currently being edited.
   * @output {Array<{ navCode, description, startingDate, endingDate }>}
   */
  list: protectedProcedure
    .use(requirePermission(['seasons:create', 'seasons:update']))
    // Rule 5: dialog-only read, season create/edit dialog NAV link picker: either dialog's permission.
    .input(z.object({ excludeLinkedTo: z.string().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const linkedCodes = await ctx.prisma.season.findMany({
        where: {
          navSeasonId: { not: null },
          ...(input?.excludeLinkedTo ? { navSeasonId: { not: input.excludeLinkedTo } } : {}),
        },
        select: { navSeasonId: true },
      });
      const usedCodes = linkedCodes
        .filter((s): s is typeof s & { navSeasonId: string } => s.navSeasonId != null)
        .map(s => s.navSeasonId);

      return ctx.prisma.navSeason.findMany({
        where: usedCodes.length > 0 ? { navCode: { notIn: usedCodes } } : undefined,
        select: { navCode: true, description: true, startingDate: true, endingDate: true },
        orderBy: { navCode: 'asc' },
      });
    }),
});

// ── Main router ───────────────────────────────────────────────────────────────

export const navRouter = router({
  /**
   * Whether a password is stored, and whether it does not decrypt, for the settings page to show:
   * the masked rows it reads cannot tell. An unreadable one reports as not stored.
   *
   * @auth {config:read}
   * @input {none}
   * @output {{ hasPassword: boolean, passwordUnreadable: boolean }}
   */
  getPasswordState: protectedProcedure
    .use(requirePermission('config:read'))
    .query(async ({ ctx }) => {
      const { value, unreadable } = await getConfigForForm(ctx.prisma, 'integrations.nav.password');
      return { hasPassword: !!value, passwordUnreadable: unreadable };
    }),

  /**
   * Saves the NAV SQL Server connection config to AppConfig; resets the mssql pool if the connection
   * (credentials, server, database, company or readOnly) changed.
   *
   * @auth {config:update}
   * @input {navConfigSchema} — host, port, database, user, password (optional), company, readOnly, syncEnabled.
   * @output {{ success: true, message: string, connectionChanged: boolean }}
   */
  saveConfig: protectedProcedure
    .use(requirePermission('config:update'))
    .input(navConfigSchema)
    .mutation(({ input, ctx }) =>
      // The whole change, from reading the previous values to reopening the pool gate, runs alone:
      // two overlapping saves would otherwise reopen the gate under each other.
      navConfigChanges.run(async () => {
        // Password updated only if the field isn't empty (form doesn't touch the field → empty string)
        const passwordUpdated = !!input.password && input.password.length > 0;

        // The stored connection, typed as the pool reads it. One that is incomplete or does not decrypt
        // counts as changed: the save replaces it with the submitted values.
        const prev = await getNavDbConfig(ctx.prisma, getConfig).catch((error: unknown) => {
          if (error instanceof NavConfigIncompleteError || error instanceof ConfigDecryptionError) return null;
          throw error;
        });
        const poolChanged =
          prev === null ||
          navConnectionChanged(prev, {
            host: input.host,
            port: input.port,
            database: input.database,
            user: input.user,
            password: input.password || prev.password,
            company: input.company,
            readOnly: input.readOnly,
          });
        // The company is not part of the connection, but a run started under the old one would write
        // its rows after the save: it stops the pool's users too.
        const connectionChanged = poolChanged || prev?.company !== input.company;

        // A change stops every user of the pool before the write and closes the pool only once the new
        // settings are committed: closing it first let a user in between reopen it with the old
        // settings. Users still running after the bound refuse the save, before anything is written.
        // A failed save leaves the pool as it was.
        if (connectionChanged && !(await pauseNavPool())) {
          ctx.logger.warn('NAV configuration save refused: NAV pool users still running after the drain bound');
          throw new TRPCError({ code: 'CONFLICT', message: 'Sincronizzazione NAV in corso: riprova al termine' });
        }
        try {
          await saveConfigs(ctx.prisma, [
            { key: 'integrations.nav.host', value: input.host },
            { key: 'integrations.nav.port', value: input.port.toString() },
            { key: 'integrations.nav.database', value: input.database },
            { key: 'integrations.nav.user', value: input.user },
            { key: 'integrations.nav.company', value: input.company },
            { key: 'integrations.nav.readOnly', value: input.readOnly.toString() },
            { key: 'integrations.nav.syncEnabled', value: input.syncEnabled.toString() },
            ...(passwordUpdated
              ? [{ key: 'integrations.nav.password' as const, value: input.password!, encrypt: true }]
              : []),
          ]);
          if (poolChanged) {
            try {
              await closePool();
            } catch (err) {
              // The settings are committed; the next `getPool` sees the new settings and tries the
              // close again.
              ctx.logger.error({ err }, 'NAV pool close failed after the configuration was saved');
            }
          }
        } finally {
          if (connectionChanged) resumeNavPool();
        }

        ctx.logger.info(
          { host: input.host, port: input.port, database: input.database, user: input.user, company: input.company, readOnly: input.readOnly, passwordUpdated, connectionChanged },
          'NAV configuration saved'
        );

        await logAudit(ctx, {
          action: 'CONFIG_NAV_UPDATE',
          targetType: 'Config',
          result: 'SUCCESS',
          metadata: { host: input.host, port: input.port, database: input.database, user: input.user, company: input.company, readOnly: input.readOnly, passwordUpdated, connectionChanged },
        });

        return {
          success: true,
          message: 'Configurazione NAV salvata con successo',
          connectionChanged,
        };
      })
    ),

  /**
   * Tests the NAV SQL Server connection using the stored credentials.
   *
   * @auth {config:read}
   * @input {none}
   * @output {{ success: true, message: string, steps: Step[] }}
   */
  testConnection: protectedProcedure
    .use(requirePermission('config:read'))
    .mutation(async ({ ctx }) => {
      // Reads the entire saved config (including decrypted password)
      const config = await readNavConfig(ctx.prisma);

      const result = await testNavConnection(config);

      if (!result.success) {
        const failedStep = [...result.steps].reverse().find(s => !s.ok);
        ctx.logger.warn({ step: failedStep?.name, detail: failedStep?.detail }, 'NAV connection test failed');
        throw externalCheckFailed(failedStep?.message ?? 'Test connessione fallito');
      }

      return {
        success: true,
        message: `Connessione verificata: autenticazione, database e company OK.`,
        // Named field by field: a step's `detail` is for the log, never for the client.
        steps: result.steps.map(({ name, ok, message }) => ({ name, ok, message })),
      };
    }),

  sync: navSyncRouter,
  vendors: navVendorsRouter,
  brands: navBrandsRouter,
  seasons: navSeasonsRouter,
});
