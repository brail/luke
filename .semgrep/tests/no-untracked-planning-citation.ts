// ruleid: luke-no-untracked-planning-citation
// An all-day value is stored at UTC midnight (X25 §6.3).
export const a = 1;

// ruleid: luke-no-untracked-planning-citation
// Contract merged from the review round (P8 §2).
export const b = 2;

// ok: luke-no-untracked-planning-citation
// Recorded in docs/LUKE_MONOREPO_AUDIT_2026-08-30.md, Appendix X §X.10.
export const c = 3;

// ok: luke-no-untracked-planning-citation
// Stored at UTC midnight: a calendar date read in any other form is another day somewhere.
export const d = 4;

// ruleid: luke-no-untracked-planning-citation
// A restore refused because a Google Calendar sync runs (owner D13, #110).
export const e = 5;

// ruleid: luke-no-untracked-planning-citation
// No more than five new calendars per sweep (D5).
export const f = 6;

// ok: luke-no-untracked-planning-citation
// A restore refused because a Google Calendar sync runs (ADR-054, #110).
export const g = 7;

// ok: luke-no-untracked-planning-citation
export const cell = (sheet: { getCell(ref: string): unknown }) => sheet.getCell('D3');

// ruleid: luke-no-untracked-planning-citation
// The binding is kept until the next pass (K1d plan, #322).
export const h = 8;

// ruleid: luke-no-untracked-planning-citation
// Legacy calendars are reported, never deleted (decisions D6 and D16).
export const i = 9;

// ruleid: luke-no-untracked-planning-citation
// Owner D13 chose the brake.
export const j = 10;

// ok: luke-no-untracked-planning-citation
// Uploads go through the S3 plan of ADR-031.
export const k = 11;
