/**
 * Zod schemas for Brand — create, update, list, logo upload, and output shapes.
 * `Brand.code` is max 20 chars, aligned to NAV nvarchar constraints.
 */

import { z } from 'zod';

import { partialWithoutDefaults } from '../utils/zod.js';

import { HardDeleteConfirmSchema } from './confirmation.js';
import { listLimit, ListCursorSchema } from './pagination.js';

/** Input schema for creating a brand. Code must be alphanumeric with `_` and `-`, max 20 chars. */
export const BrandInputSchema = z.object({
  /** Unique brand code (max 20 characters) */
  code: z
    .string()
    .min(1, 'Codice obbligatorio')
    .max(20, 'Max 20 caratteri')
    .regex(/^[A-Za-z0-9_-]+$/, 'Solo lettere, numeri, _ e -'),

  /** Brand name (max 128 characters) */
  name: z
    .string()
    .trim()
    .min(1, 'Nome obbligatorio')
    .max(128, 'Max 128 caratteri'),

  /**
   * Logo removal. `null` is the only accepted value, and means "remove".
   *
   * Was a free string without regex or length, which survived the
   * destructure and ended up in `tx.brand.create` — the same storage key selected by
   * the client that was closed for the company profile. The brand dialog only sends it
   * to delete; to *set* a logo it passes `fileObjectId`, and the
   * dedicated upload route writes the key server-side without passing through here.
   */
  logoKey: z.null().optional(),

  /** Pending FileObject ID for logo during brand creation (optional) */
  fileObjectId: z.uuid('ID file non valido').optional(),

  /** Associated NAV code (optional) */
  navBrandId: z.string().max(20).optional().nullable(),

  /** Active status of the brand (default: true) */
  isActive: z.boolean().default(true),
});

/** Schema for identifying a single brand by UUID. */
export const BrandIdSchema = z.object({
  /** UUID of the brand */
  id: z.uuid('ID brand non valido'),
});

/** Input schema for permanently deleting a brand — an id alone is not enough. */
export const BrandHardDeleteInputSchema = BrandIdSchema.extend(HardDeleteConfirmSchema.shape);

/** Full brand record as returned by the API (includes all fields). */
export const BrandSchema = z.object({
  /** UUID of the brand */
  id: z.uuid(),

  /** Unique brand code */
  code: z.string(),

  /** Brand name */
  name: z.string(),

  /** Logo URL (nullable) */
  logoUrl: z.string().nullable(),

  /** Associated NAV code (nullable) */
  navBrandId: z.string().nullable(),

  /** Active status of the brand */
  isActive: z.boolean(),

  /** Creation date */
  createdAt: z.date(),

  /** Last update date */
  updatedAt: z.date(),
});

/** Input schema for listing brands: optional search, `includeInactive` for administration views, cursor pagination. */
export const BrandListInputSchema = z.object({
  /** Administration views: every row, the inactive ones too; active only without it (soft delete pattern). */
  includeInactive: z.boolean().optional(),

  /** Search term for name or code */
  search: z.string().optional(),

  /** Cursor for the next page: the `nextCursor` of the previous one */
  cursor: ListCursorSchema.optional(),

  /** Result limit per page (1-100, default 50) */
  limit: listLimit(100, 50),
});

/** Input schema for partially updating a brand. Relaxes the code regex to allow NAV codes with spaces. */
export const BrandUpdateInputSchema = z.object({
  /** UUID of the brand to update */
  id: z.uuid('ID brand non valido'),

  /** Partial data for update — code without regex: NAV codes can contain spaces */
  data: partialWithoutDefaults(
    BrandInputSchema
      .omit({ code: true })
      .extend({
        code: z.string().min(1, 'Codice obbligatorio').max(20, 'Max 20 caratteri'),
      })
  ),
});

export type BrandInput = z.infer<typeof BrandInputSchema>;
export type BrandId = z.infer<typeof BrandIdSchema>;
export type Brand = z.infer<typeof BrandSchema>;
export type BrandListInput = z.infer<typeof BrandListInputSchema>;
export type BrandUpdateInput = z.infer<typeof BrandUpdateInputSchema>;

/**
 * Normalizes a brand code for consistency: trims whitespace, uppercases,
 * and strips any character that is not A–Z, 0–9, `_`, `-`, or space.
 *
 * @returns Normalized uppercase code
 */
export function normalizeCode(code: string): string {
  return code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_ -]/g, '');
}
