/**
 * Fixed-width (1-3 char) uppercase initials from a name, e.g. "Uomo" → "U",
 * "Bimbo Ragazza" → "BR". Used as a compact badge so a label never crowds out
 * adjacent content regardless of how long the source name is.
 */
export function initials(name: string, maxWords = 3): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words.slice(0, maxWords).map(w => w[0]!.toUpperCase()).join('');
}

/**
 * The display form of a release identity: one `v` before a version number, none before anything
 * else — so the `dev` sentinel never renders as `vdev`, and a value already carrying a `v` never
 * gets a second one.
 */
export function versionLabel(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}

/**
 * The phrase marking a value no longer active that records still hold, per kind of value: the
 * grammatical gender follows the Italian noun each kind displays as (`fase`, `voce`, `funzione` are
 * feminine, `brand` masculine), and a user is deactivated rather than retired.
 */
const INACTIVE_PHRASES = {
  phase: '(non attiva)',
  catalogItem: '(non attiva)',
  companyFunction: '(non attiva)',
  brand: '(non attivo)',
  user: '(disattivato)',
} as const;

export type InactiveKind = keyof typeof INACTIVE_PHRASES;

/**
 * The label of a value no longer active (a retired phase, a deactivated catalog item, company
 * function, brand or user) that records still hold: every view, picker and export marks it the
 * same way (#251).
 */
export const inactiveLabel = (kind: InactiveKind, label: string) => `${label} ${INACTIVE_PHRASES[kind]}`;

/** A label as every view and export shows it: marked with `inactiveLabel` when no longer active (#251). */
export const markedLabel = (kind: InactiveKind, value: { label: string; isActive: boolean }) =>
  value.isActive ? value.label : inactiveLabel(kind, value.label);
