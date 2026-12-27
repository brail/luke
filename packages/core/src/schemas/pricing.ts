import { z } from 'zod';

/**
 * Currencies supported by the pricing system
 */
export const PRICING_CURRENCIES = ['USD', 'EUR', 'GBP', 'CHF', 'CNY'] as const;
export type PricingCurrency = (typeof PRICING_CURRENCIES)[number];

/** One pricing currency code. */
const PricingCurrencySchema = z.enum(PRICING_CURRENCIES);

/** Display symbol of each pricing currency. */
const CURRENCY_SYMBOLS: Record<PricingCurrency, string> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  CHF: 'CHF',
  CNY: '¥',
};

/**
 * The display symbol of a currency code. Takes a `string` because stored currencies are plain
 * columns: a code outside `PRICING_CURRENCIES` is shown as itself.
 */
export function currencySymbol(code: string): string {
  const parsed = PricingCurrencySchema.safeParse(code);
  return parsed.success ? CURRENCY_SYMBOLS[parsed.data] : code;
}

/**
 * Schema for creating/updating a parameter set
 */
export const PricingParameterSetInputSchema = z.object({
  name: z
    .string()
    .min(1, 'Il nome è obbligatorio')
    .max(100, 'Il nome non può superare 100 caratteri'),
  countryCode: z
    .string({ error: 'Il codice paese è obbligatorio' })
    .regex(
      /^[A-Z]{2}$/,
      'Inserire un codice paese ISO 3166-1 alpha-2 valido (es. IT, CN, TR)'
    ),
  purchaseCurrency: z.enum(PRICING_CURRENCIES, { error: 'Valuta di acquisto non valida' }),
  sellingCurrency: z.enum(PRICING_CURRENCIES, { error: 'Valuta di vendita non valida' }),
  qualityControlPercent: z
    .number({ error: 'Campo obbligatorio' })
    .min(0, 'Il controllo qualità non può essere negativo')
    .max(100, 'Il controllo qualità non può superare il 100%'),
  transportInsuranceCost: z
    .number({ error: 'Campo obbligatorio' })
    .min(0, 'Il costo di trasporto non può essere negativo'),
  duty: z
    .number({ error: 'Campo obbligatorio' })
    .min(0, 'Il dazio non può essere negativo')
    .max(100, 'Il dazio non può superare il 100%'),
  exchangeRate: z
    .number({ error: 'Campo obbligatorio' })
    .positive('Il tasso di cambio deve essere positivo'),
  italyAccessoryCosts: z
    .number({ error: 'Campo obbligatorio' })
    .min(0, 'I costi accessori non possono essere negativi'),
  tools: z
    .number({ error: 'Campo obbligatorio' })
    .min(0, 'I costi stampi non possono essere negativi'),
  // To the cent: a value the parameter set states, which the engine uses as it is. Zod's `multipleOf`
  // compares decimals float-safely: 0.07 and 4.35 pass although 0.07 × 100 = 7.000000000000001.
  retailMultiplier: z
    .number({ error: 'Campo obbligatorio' })
    .positive('Il moltiplicatore retail deve essere positivo')
    .multipleOf(0.01, { error: 'Il moltiplicatore retail ammette al massimo due decimali' }),
  optimalMargin: z
    .number({ error: 'Campo obbligatorio' })
    .min(0, 'Il margine ottimale non può essere negativo')
    .max(99.9, 'Il margine ottimale non può raggiungere il 100%'),
});

export type PricingParameterSetInput = z.infer<
  typeof PricingParameterSetInputSchema
>;

/**
 * Schema for updating (includes the id)
 */
export const PricingParameterSetUpdateSchema =
  PricingParameterSetInputSchema.extend({
    id: z.uuid('ID non valido'),
  });

/**
 * Available calculation modes
 */
const PricingModeSchema = z.enum(['forward', 'inverse', 'margin']);
export type PricingMode = z.infer<typeof PricingModeSchema>;

const PricingCalculateScope = {
  parameterSetId: z.uuid('ID set parametri non valido'),
  brandId: z.uuid('Brand ID non valido'),
  seasonId: z.uuid('Season ID non valido'),
};
/** An optional price of a row or a quotation: empty or above zero. */
export const OptionalPriceSchema = z.number({ error: 'Inserisci un prezzo maggiore di zero' }).positive().optional().nullable();

const PurchasePriceSchema = z.number({ error: 'Inserisci il prezzo acquisto' }).positive();
const RetailPriceSchema = z.number({ error: 'Inserisci il prezzo retail' }).positive();

/**
 * Schema for calculation request: each mode carries the prices it needs, so a missing one is
 * reported on its own field.
 */
export const PricingCalculateInputSchema = z.discriminatedUnion('mode', [
  z.object({
    ...PricingCalculateScope,
    mode: PricingModeSchema.extract(['forward']),
    purchasePrice: PurchasePriceSchema,
  }),
  z.object({
    ...PricingCalculateScope,
    mode: PricingModeSchema.extract(['inverse']),
    retailPrice: RetailPriceSchema,
  }),
  z.object({
    ...PricingCalculateScope,
    mode: PricingModeSchema.extract(['margin']),
    purchasePrice: PurchasePriceSchema,
    retailPrice: RetailPriceSchema,
  }),
]);
