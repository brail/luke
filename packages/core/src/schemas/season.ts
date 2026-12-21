/**
 * Zod schemas for Season — create, update, list, and output shapes.
 * `Season.code` is max 10 chars, aligned to NAV nvarchar constraints.
 */

import { z } from 'zod';

import { partialWithoutDefaults } from '../utils/zod.js';

import { HardDeleteConfirmSchema } from './confirmation.js';
import { listLimit, ListCursorSchema } from './pagination.js';

/** Input schema for creating a season. Code must be alphanumeric, max 10 chars (NAV constraint). */
export const SeasonInputSchema = z.object({
  code: z
    .string()
    .min(1, 'Codice obbligatorio')
    .max(10, 'Max 10 caratteri')
    .regex(/^[A-Za-z0-9_-]+$/, 'Solo lettere, numeri, _ e -'),

  /** Year (optional, descriptive) */
  year: z
    .number()
    .int('Anno deve essere intero')
    .min(2000, 'Anno non valido')
    .max(2100, 'Anno non valido')
    .optional()
    .nullable(),

  name: z
    .string()
    .trim()
    .min(1, 'Nome obbligatorio')
    .max(128, 'Max 128 caratteri'),

  /** Linked NAV code (optional) */
  navSeasonId: z.string().max(10).optional().nullable(),

  isActive: z.boolean().default(true),
});

/** Schema for identifying a single season by UUID. */
export const SeasonIdSchema = z.object({
  id: z.uuid('ID season non valido'),
});

/** Input schema for permanently deleting a season — an id alone is not enough. */
export const SeasonHardDeleteInputSchema = SeasonIdSchema.extend(HardDeleteConfirmSchema.shape);

/** Input schema for listing seasons: optional search, `includeInactive` for administration views, cursor pagination. */
export const SeasonListInputSchema = z.object({
  /** Administration views: every row, the inactive ones too; active only without it (soft delete pattern). */
  includeInactive: z.boolean().optional(),
  search: z.string().optional(),
  cursor: ListCursorSchema.optional(),
  limit: listLimit(100, 50),
});

/** Input schema for partially updating a season. */
export const SeasonUpdateInputSchema = z.object({
  id: z.uuid('ID season non valido'),
  data: partialWithoutDefaults(SeasonInputSchema),
});

/** Full output schema for Season (server response) */
export const SeasonSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  year: z.number().nullable(),
  name: z.string(),
  navSeasonId: z.string().nullable(),
  isActive: z.boolean(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type SeasonInput = z.infer<typeof SeasonInputSchema>;
export type SeasonId = z.infer<typeof SeasonIdSchema>;
export type SeasonListInput = z.infer<typeof SeasonListInputSchema>;
export type SeasonUpdateInput = z.infer<typeof SeasonUpdateInputSchema>;
export type Season = z.infer<typeof SeasonSchema>;
