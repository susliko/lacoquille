/**
 * Theory handoff for the exercise views, from
 * src/data/knowledge/rules.json (keyed by taxonomy entry id). The
 * feed's teach screen no longer re-renders the sheet inline — it
 * hands off to the topic's real page at /theory/t/<id>, the same
 * material the Theory tab renders, with no editorial slicing. This
 * module carries what the handoff card shows (title, blurb) plus the
 * slug→entry wiring, and the taught-topics ledger. The Coach chat's
 * inline peek card still reads the full sheet from here.
 */

import rulesJson from "../../data/knowledge/rules.json";
import taxonomyJson from "../../data/knowledge/taxonomy.json";

export interface PeekRule {
  h?: string;
  /** Rule text; may carry <em> from the source sheets. */
  p: string;
  /** Worked example, <em> kept. */
  ex?: { fr: string; en: string };
}

export interface PeekContent {
  entryId: string;
  title: string;
  /** One-line topic summary from the taxonomy row. */
  blurb: string;
  /** The complete rule sheet, as authored. */
  rules: PeekRule[];
  /** The sheet's exception note, when it has one. */
  exc?: string;
}

const RULES = rulesJson as Record<
  string,
  { rules: Array<{ h?: string; p: string; ex?: { fr: string; en: string } }>; exc?: string }
>;

interface TaxRow {
  id: string;
  name: string;
  blurb: string;
  slugs: string[];
}

/** slug → taxonomy entry (one slug may map to two rows; first wins). */
const BY_SLUG = new Map<string, { id: string; name: string; blurb: string }>();
for (const e of taxonomyJson as TaxRow[])
  for (const s of e.slugs) if (!BY_SLUG.has(s)) BY_SLUG.set(s, { id: e.id, name: e.name, blurb: e.blurb });

export function peekFor(slug: string | undefined): PeekContent | null {
  if (!slug) return null;
  const entry = BY_SLUG.get(slug);
  if (!entry) return null;
  const sheet = RULES[entry.id];
  if (!sheet?.rules?.length) return null;
  return { entryId: entry.id, title: entry.name, blurb: entry.blurb, rules: sheet.rules, exc: sheet.exc };
}

/** slug → full theory page path (/theory/t/<entryId>/), or null when
 *  the slug has no taxonomy entry. The exercise views link "Why?"
 *  straight to this page — the full sheet the Theory tab renders,
 *  no intermediate sheet. */
export function theoryPathFor(slug: string | undefined): string | null {
  if (!slug) return null;
  const entry = BY_SLUG.get(slug);
  return entry ? `/theory/t/${entry.id}/` : null;
}

// ---- taught-topics ledger (teaching card shows once per topic) ----

const TAUGHT_KEY = "lacoquille.teach.v1";

export function isTaught(slug: string): boolean {
  try {
    const led = JSON.parse(localStorage.getItem(TAUGHT_KEY) ?? "{}") as Record<string, 1>;
    return !!led[slug];
  } catch {
    return false;
  }
}

export function markTaught(slug: string): void {
  try {
    const led = JSON.parse(localStorage.getItem(TAUGHT_KEY) ?? "{}") as Record<string, 1>;
    led[slug] = 1;
    localStorage.setItem(TAUGHT_KEY, JSON.stringify(led));
  } catch {
    /* private mode: teaching card just shows every session */
  }
}
