/**
 * tRPC router for configuration management
 * Implements CRUD for AppConfig with support for encrypted values
 */

import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { z } from 'zod';

import {
  boundedArray,
  INPUT_LIST_MAX,
  AppConfigRegistry,
  CONFIG_ROUTER_PREFIXES,
  CONFIG_SECRET_PLACEHOLDER,
  ConfigImportItemSchema,
  ConfigSetInputSchema,
  ConfigSetMultipleInputSchema,
  isAppConfigKey,
  isConfigRouterKey,
  isUndeletableConfigKey,
  type ConfigRouterKey,
} from '@luke/core';

import { logAudit } from '../lib/auditLog';
import {
  hasDedicatedWriter,
  saveConfig,
  saveSectionsDisabled,
  getConfigsMasked,
  listConfigsPaged,
  deleteConfig,
  decryptValue,
} from '../lib/configManager';
import { withIdempotency } from '../lib/idempotencyTrpc';
import { can, logAccessDenied, requirePermission } from '../lib/permissions';
import { withRateLimit } from '../lib/ratelimit';
import {
  router,
  protectedProcedure,
  type Context,
} from '../lib/trpc';

/**
 * Refuses a key outside `CONFIG_ROUTER_PREFIXES`: the first gate of every write, `config.delete`
 * included. Deletion stops here and does not ask for registry membership, so a row the registry no
 * longer declares can still be removed under these prefixes.
 */
function assertRouterPrefix(key: string): void {
  if (!isConfigRouterKey(key)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Prefisso non ammesso: ${key.split('.')[0]}. Prefissi consentiti: ${CONFIG_ROUTER_PREFIXES.join(', ')}`,
    });
  }
}

/**
 * Validates the prefix of a key, then narrows it to a registered key under those prefixes
 * (`ConfigRouterKey`): what the two gates below prove together.
 *
 * Two independent gates, and the second does not subsume the first. Registry membership says the
 * key exists and names a schema; `CONFIG_ROUTER_PREFIXES` says the *generic* endpoint may reach it
 * at all. Registered keys outside those prefixes (`backup.*`, `rbac.*`, `auditLog.*`, `rateLimit`,
 * …) are written through the routers that own them, and dropping the prefix check to lean on the
 * registry alone would quietly open every one of them to `config.set` (and to `config.delete`,
 * which runs only the first gate).
 *
 * There is no format check here: `CONFIG_ROUTER_KEY_REGEX` is built from the same prefixes, so
 * anything it would have caught is caught by one of the two gates below — a malformed key cannot
 * equal one of the registry's literals. The regex still guards the `config.set` input schema, where
 * it reports a bad format before the mutation runs.
 */
function validateKey(key: string): asserts key is ConfigRouterKey {
  assertRouterPrefix(key);

  if (!isAppConfigKey(key)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Chiave non dichiarata in AppConfigRegistry: ${key}`,
    });
  }
}

/**
 * Redacts a value for the audit log
 */
function redact(value: string | null, max: number = 32): string | null {
  if (value == null) return null;
  const v = String(value);
  return v.length > max ? v.slice(0, max) + '…' : v;
}

/**
 * Schema for deleting a configuration
 */
const DeleteConfigSchema = z.object({
  key: z.string().min(1, 'Chiave configurazione non può essere vuota'),
});

/**
 * Schema for listing configurations with pagination and filters
 *
 * @example
 * // Basic paginated list
 * { page: 1, pageSize: 20 }
 *
 * @example
 * // Search by key with filters
 * { q: "ldap", category: "auth", isEncrypted: true, sortBy: "updatedAt", sortDir: "desc" }
 */
const ListConfigsSchema = z.object({
  /** Search by key (case-insensitive) */
  q: z.string().trim().optional(),
  /** Filter by category derived from the key prefix */
  category: z.string().trim().optional(),
  /** Filter by encryption type (true=encrypted, false=plaintext) */
  isEncrypted: z.boolean().optional(),
  /** Sort field */
  sortBy: z.enum(['key', 'updatedAt']).default('key'),
  /** Sort direction */
  sortDir: z.enum(['asc', 'desc']).default('asc'),
  /** Page number (1-based) */
  page: z.number().int().min(1).default(1),
  /** Page size (5-100) */
  pageSize: z.number().int().min(5).max(100).default(20),
});

/**
 * Schema for viewing a configuration value in a safe mode
 *
 * @example
 * // Masked mode (requires config:read — admin only today)
 * { key: "auth.ldap.password", mode: "masked" }
 *
 * @example
 * // Raw mode (requires config:update, generates an audit log)
 * { key: "auth.ldap.password", mode: "raw" }
 */
const ViewValueSchema = z.object({
  /** Key of the configuration to view */
  key: z.string().min(1),
  /**
   * Display mode:
   * - 'masked': encrypted values show [ENCRYPTED]; requires config:read (admin only today)
   * - 'raw': decrypts encrypted values, requires config:update and generates a mandatory audit log
   */
  mode: z.enum(['masked', 'raw']).default('masked'),
});

/**
 * Schema for safe JSON export
 *
 * @example
 * // Metadata-only export (no values)
 * { includeValues: false }
 *
 * @example
 * // Export with values (encrypted secrets show [ENCRYPTED])
 * { includeValues: true }
 */
const ExportJsonSchema = z.object({
  /**
   * Whether to include values in the configurations:
   * - false: metadata only (key, category, isEncrypted, updatedAt)
   * - true: includes values, but encrypted secrets always show [ENCRYPTED] for security
   */
  includeValues: z.boolean().optional().default(false),
});

/**
 * Schema for JSON import: the rows of the file the config page exports (`ConfigImportItemSchema`).
 *
 * @example
 * {
 *   "items": [
 *     {"key": "app.name", "value": "Luke", "encrypt": false},
 *     {"key": "auth.ldap.bindPassword", "value": "secret", "encrypt": true},
 *     {"key": "auth.ldap.url", "value": null, "encrypt": true} // value: null is skipped
 *   ]
 * }
 */
const ImportJsonSchema = z.object({
  items: boundedArray(ConfigImportItemSchema, INPUT_LIST_MAX.configItems),
});

/**
 * The per-key error of a batch save or import (#255): a refusal the app wrote for the caller (a
 * tRPC error below 500, such as a value the registry rejects) keeps its text; any other failure, a
 * database or encryption one, gets a fixed text and goes to the log with its key.
 */
function configItemError(ctx: Context, key: string, error: unknown): string {
  if (error instanceof TRPCError && getHTTPStatusCodeFromError(error) < 500) {
    return error.message;
  }
  ctx.logger.error({ err: error, key }, 'Configuration item not saved');
  return 'Salvataggio non riuscito: errore del server';
}

/**
 * Helper for upserting a configuration
 * Handles validation, saving, and audit logging
 */
async function upsertConfig(
  ctx: Context,
  key: string,
  value: string,
  encrypt: boolean | undefined,
  options: { strictUpdate?: boolean; source?: string } = {}
) {
  // Validates the key and narrows it to a ConfigRouterKey. The value is validated by `saveConfig`
  // against the registry schema — there is no per-key special case here any more.
  validateKey(key);

  // The registry cannot catch the placeholder: it passes every free-text schema, a password's
  // included. `importJson` reports it as a per-item error and goes on with the other items.
  if (value === CONFIG_SECRET_PLACEHOLDER) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Valore non valido per '${key}': ${CONFIG_SECRET_PLACEHOLDER} è il segnaposto dell'export, non un valore`,
    });
  }

  // The audit row and the response follow what was stored, not what the client asked: neither carries
  // the value of a secret sent as plaintext nor claims an encryption that did not happen.
  let encrypted: boolean;
  if (key === 'app.sections.disabled') {
    // Its audit row, with the whole list, is written in the save's own transaction.
    encrypted = await saveSectionsDisabled(ctx, value, { source: options.source, mustExist: options.strictUpdate });
  } else if (hasDedicatedWriter(key)) {
    // A key with a guard of its own (`DEDICATED_WRITERS`) — the strategy and the LDAP switch check
    // `ldap-only` against the break-glass administrators (#246); an import reports this per item.
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `La chiave '${key}' ha un salvataggio dedicato: modificala dalla sua pagina delle impostazioni`,
    });
  } else {
    // `mustExist` is checked under the write lock: a concurrent delete cannot turn `update` into a create.
    encrypted = await saveConfig(ctx.prisma, key, value, encrypt, { mustExist: options.strictUpdate });
    await logAudit(ctx, {
      action: 'CONFIG_UPSERT',
      targetType: 'Config',
      targetId: key,
      result: 'SUCCESS',
      metadata: {
        key,
        isEncrypted: encrypted,
        valueRedacted: encrypted ? CONFIG_SECRET_PLACEHOLDER : redact(value),
        source: options.source,
      },
    });
  }

  return {
    key,
    value: encrypted ? CONFIG_SECRET_PLACEHOLDER : value,
    isEncrypted: encrypted,
    message: `Configurazione '${key}' ${
      options.strictUpdate ? 'aggiornata' : 'salvata'
    } con successo`,
  };
}

export const configRouter = router({
  /**
   * Lists AppConfig entries with pagination: search by key substring, filter by category (key prefix)
   * and encryption status.
   *
   * @auth {config:read}
   * @input {ListConfigsSchema} — q, category, isEncrypted, sortBy, sortDir, page, pageSize.
   * @output {Paginated AppConfig list with metadata.}
   */
  list: protectedProcedure
    .use(requirePermission('config:read'))
    .input(ListConfigsSchema)
    .query(async ({ input, ctx }) => {
      return await listConfigsPaged(ctx.prisma, {
        q: input.q,
        category: input.category,
        isEncrypted: input.isEncrypted,
        sortBy: input.sortBy,
        sortDir: input.sortDir,
        page: input.page,
        pageSize: input.pageSize,
      });
    }),

  /**
   * Views a config value in masked or raw mode; raw mode requires config:update and generates an audit log.
   *
   * @auth {config:read; config:update for mode=raw}
   * @input {ViewValueSchema} — key, mode ("masked" | "raw").
   * @output {{ key, value, isEncrypted, mode }} — value is [ENCRYPTED] in masked mode for secrets.
   */
  viewValue: protectedProcedure
    .use(requirePermission('config:read'))
    .input(ViewValueSchema)
    .query(async ({ input, ctx }) => {
      // A raw value is shown in the clear: it takes at least what writing it takes.
      if (input.mode === 'raw' && !can(ctx, 'config:update')) {
        logAccessDenied(ctx, { deniedPermissions: ['config:update'] });
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            'Accesso negato: serve il permesso di modificare la configurazione per visualizzare valori raw',
        });
      }

      const config = await ctx.prisma.appConfig.findUnique({
        where: { key: input.key },
      });

      if (!config) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: `Configurazione '${input.key}' non trovata`,
        });
      }

      let value: string;

      if (input.mode === 'masked') {
        // Masked mode: shows a placeholder if encrypted, otherwise the full value
        value = config.isEncrypted ? CONFIG_SECRET_PLACEHOLDER : config.value;
      } else {
        // Raw mode: decrypts if encrypted, otherwise the normal value
        if (config.isEncrypted) {
          try {
            value = decryptValue(config.value);
          } catch (error) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: `Impossibile decifrare configurazione: ${input.key}`,
              cause: error,
            });
          }
        } else {
          value = config.value;
        }

        // Audit log for raw viewing
        await logAudit(ctx, {
          action: 'CONFIG_VIEW_VALUE',
          targetType: 'Config',
          targetId: input.key,
          result: 'SUCCESS',
          metadata: { key: input.key, mode: 'raw' },
        });
      }

      return {
        key: input.key,
        value,
        isEncrypted: config.isEncrypted,
        mode: input.mode,
      };
    }),

  /**
   * Creates or updates a single AppConfig entry (upsert).
   *
   * @auth {config:update}
   * @input {ConfigSetInputSchema} — key (allowed prefix), value, optional encrypt flag (omitted keeps the stored choice), optional category override.
   * @output {{ key, value (redacted if encrypted), isEncrypted, message }}
   */
  set: protectedProcedure
    .use(requirePermission('config:update'))
    .use(withRateLimit('configMutations'))
    .input(ConfigSetInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      return await upsertConfig(ctx, input.key, input.value, input.encrypt);
    }),

  /**
   * Deletes a single AppConfig entry under `CONFIG_ROUTER_PREFIXES`; blocked for the keys
   * `isUndeletableConfigKey` names.
   *
   * @auth {config:update}
   * @input {DeleteConfigSchema} — key to delete.
   * @output {{ key, message }}
   */
  delete: protectedProcedure
    .use(requirePermission('config:update'))
    .use(withRateLimit('configMutations'))
    .input(DeleteConfigSchema)
    .mutation(async ({ input, ctx }) => {
      assertRouterPrefix(input.key);

      // Verifies that the configuration exists
      const existingConfig = await ctx.prisma.appConfig.findUnique({
        where: { key: input.key },
      });

      if (!existingConfig) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: `Configurazione '${input.key}' non trovata`,
        });
      }

      // Undeletable key protection
      if (isUndeletableConfigKey(input.key)) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: `La chiave '${input.key}' è critica e non può essere eliminata`,
        });
      }

      // Its audit row is written in the delete's transaction. Removed meanwhile by another
      // request: that one deleted it, and recorded it.
      if (!(await deleteConfig(ctx, input.key))) {
        throw new TRPCError({ code: 'NOT_FOUND', message: `Configurazione '${input.key}' non trovata` });
      }

      return {
        key: input.key,
        message: `Configurazione '${input.key}' eliminata con successo`,
      };
    }),

  /**
   * Updates an existing AppConfig entry; fails with NOT_FOUND if the key doesn't exist.
   *
   * @auth {config:update}
   * @input {ConfigSetInputSchema} — key (must already exist), value, optional encrypt flag (omitted keeps the stored choice).
   * @output {{ key, value (redacted if encrypted), isEncrypted, message }}
   */
  update: protectedProcedure
    .use(requirePermission('config:update'))
    .use(withRateLimit('configMutations'))
    .input(ConfigSetInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      return await upsertConfig(ctx, input.key, input.value, input.encrypt, {
        strictUpdate: true,
      });
    }),

  /**
   * Fetches multiple AppConfig values in a single request, one result per requested key, in order.
   * `found` says whether the key is stored; an encrypted value comes back as `null`, as in `list`
   * (`viewValue` is the audited way to read one), and `isEncrypted` says the `null` is masked.
   *
   * @auth {config:read}
   * @input {{ keys: string[] }} — list of config keys.
   * @output {Array<{ key, value, found, isEncrypted }>}
   */
  getMultiple: protectedProcedure
    .use(requirePermission('config:read'))
    .input(
      z.object({
        // No caller needs more keys than the registry declares: the import dialog sends only those.
        keys: z
          .array(z.string().min(1, 'Chiave configurazione non può essere vuota'))
          .max(Object.keys(AppConfigRegistry).length),
      })
    )
    .query(({ input, ctx }) => getConfigsMasked(ctx.prisma, input.keys)),

  /**
   * Upserts multiple AppConfig entries in one call; returns per-key success/error results.
   *
   * @auth {config:update}
   * @input {{ configs: Array<{ key, value, encrypt? }> }} — list of key/value pairs to upsert.
   * @output {Array<{ key, success, message?, error? }>}
   */
  setMultiple: protectedProcedure
    .use(requirePermission('config:update'))
    .use(withRateLimit('configMutations'))
    .input(ConfigSetMultipleInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      // One at a time: each save takes the AppConfig write lock, so in parallel they would only hold
      // pool connections while they queue.
      const results: Array<
        { key: string; success: true; message: string } | { key: string; success: false; error: string }
      > = [];
      for (const config of input.configs) {
        try {
          await upsertConfig(ctx, config.key, config.value, config.encrypt);
          results.push({ key: config.key, success: true, message: `Configurazione '${config.key}' salvata con successo` });
        } catch (error) {
          results.push({ key: config.key, success: false, error: configItemError(ctx, config.key, error) });
        }
      }

      return results;
    }),

  /**
   * Exports all AppConfig entries as JSON; encrypted values are always shown as [ENCRYPTED].
   *
   * @auth {config:update}
   * @input {ExportJsonSchema} — includeValues flag.
   * @output {{ configs: ExportItem[], exportedAt, includeValues, count }}
   */
  exportJson: protectedProcedure
    .use(requirePermission('config:update'))
    .input(ExportJsonSchema)
    .mutation(async ({ input, ctx }) => {
      const configs = await ctx.prisma.appConfig.findMany({
        orderBy: { key: 'asc' },
        select: {
          key: true,
          value: true,
          isEncrypted: true,
          updatedAt: true,
        },
      });

      const exportData = configs.map(config => ({
        key: config.key,
        category: config.key.split('.')[0] || 'misc',
        isEncrypted: config.isEncrypted,
        value: input.includeValues
          ? config.isEncrypted
            ? CONFIG_SECRET_PLACEHOLDER // Never decrypt secrets in the export
            : config.value
          : null,
        updatedAt: config.updatedAt.toISOString(),
      }));

      // Aggregated audit log
      await logAudit(ctx, {
        action: 'CONFIG_EXPORT',
        targetType: 'Config',
        result: 'SUCCESS',
        metadata: {
          includeValues: input.includeValues,
          count: configs.length,
        },
      });

      return {
        configs: exportData,
        exportedAt: new Date().toISOString(),
        includeValues: input.includeValues,
        count: configs.length,
      };
    }),

  /**
   * Imports a batch of AppConfig entries from JSON; skips items with null values. An item carrying
   * `CONFIG_SECRET_PLACEHOLDER` is refused and reported in `errors`, so re-importing an export leaves
   * every secret as it was.
   *
   * @auth {config:update}
   * @input {ImportJsonSchema} — array of { key, value, encrypt? } items.
   * @output {{ successCount, errorCount, errors: Array<{ key, error }> }}
   */
  importJson: protectedProcedure
    .use(requirePermission('config:update'))
    .use(withRateLimit('configMutations'))
    .input(ImportJsonSchema)
    .mutation(async ({ input, ctx }) => {
      const results = {
        successCount: 0,
        errorCount: 0,
        errors: [] as Array<{ key: string; error: string }>,
      };

      for (const item of input.items) {
        try {
          // If value is null, skip this item
          if (item.value === null) {
            continue;
          }

          // Determines whether to encrypt (default false if unspecified)
          const shouldEncrypt = item.encrypt === true;

          await upsertConfig(ctx, item.key, item.value, shouldEncrypt, {
            source: 'import',
          });

          results.successCount++;
        } catch (error) {
          results.errorCount++;
          results.errors.push({
            key: item.key,
            error: configItemError(ctx, item.key, error),
          });
        }
      }

      return results;
    }),
});
