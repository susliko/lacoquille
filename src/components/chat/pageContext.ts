/**
 * Page context — what the Coach knows about the screen it was invoked
 * from. Three tiers, cheapest first:
 *
 *   T1  descriptor  — path · title · one-line summary, refreshed every
 *                     turn, ~80 tokens; always on.
 *   T2  read()      — a structured snapshot the model pulls with the
 *                     read_page tool only when the question needs it.
 *   T3  attachments — pointing at a thing (drill card button, grid
 *                     long-press) — v1.5, not here yet.
 *
 * Screens are NOT wired individually: every route gets a descriptor
 * from the table below, and unwired screens fall back to capped
 * main-region text extraction. That makes "ask about this page" work
 * everywhere on day one; the structured readers only add precision
 * where it pays (drill card, theory sheet, article).
 *
 * Astro's router fires astro:page-load on every swap; the Coach
 * island (which persists across swaps) listens and refreshes.
 */

export interface PageDetails {
  kind: string;
  [k: string]: unknown;
}

export interface PageInfo {
  path: string;
  title: string;
  summary: string;
  /** T2 snapshot, pulled only via the read_page tool. */
  read: () => PageDetails | null;
}

function cleanTitle(): string {
  return document.title.replace(/ · La Coquille$/, "").replace(/ ·$/, "").trim();
}

/** Capped readable text of the page's main region — the universal
 *  fallback that makes every screen answerable with zero wiring. */
function mainText(cap: number): string {
  const main = document.getElementById("main-content");
  if (!main) return "";
  const t = (main.innerText || main.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
  return t.length > cap ? t.slice(0, cap) + "… [truncated]" : t;
}

interface RouteDef {
  prefix: string;
  summary: string;
  read?: () => PageDetails | null;
}

const ROUTES: RouteDef[] = [
  {
    prefix: "/vocab/drill/",
    summary: "Vocabulary review — the Anki-style flip drill (card front, flip, rate).",
    read: () => {
      const front = document.querySelector(".vfront")?.textContent?.trim() ?? "";
      const back = document.querySelector(".vback")?.textContent?.trim() ?? "";
      if (!front && !back) return { kind: "vocab-drill", note: "no card on screen" };
      return { kind: "vocab-drill", cardOnScreen: { front, back } };
    },
  },
  {
    prefix: "/theory/t/",
    summary: "A Theory rule page — the complete rule sheet for one topic, with worked examples.",
    read: () => ({ kind: "theory-sheet", sheetText: mainText(2500) }),
  },
  {
    prefix: "/theory/verbs/",
    summary: "Verb conjugation pages — the tense map and per-tense conjugation tables.",
    read: () => ({ kind: "verbs", text: mainText(2200) }),
  },
  {
    prefix: "/theory/",
    summary: "The Theory grid — 121 grammar topics in four families across CEFR levels A1–C2.",
    read: () => ({ kind: "theory-grid", text: mainText(1500) }),
  },
  {
    prefix: "/stories/",
    summary: "Article of the Day — one Maupassant story, with a tap-to-translate vocabulary layer.",
    read: () => ({ kind: "article", text: mainText(3000) }),
  },
  {
    prefix: "/practice/feed/",
    summary: "The grammar practice feed — one exercise at a time, mixed topics.",
    read: () => ({ kind: "practice-feed", text: mainText(1500) }),
  },
  {
    prefix: "/vocab/deck/",
    summary: "Deck manager — decks, their cards, renames and deletions.",
  },
  {
    prefix: "/vocab/import/",
    summary: "Anki import — .apkg packages come in with their schedules.",
  },
  {
    prefix: "/vocab/",
    summary: "Vocabulary screens — decks, mining, review.",
  },
  {
    prefix: "/practice/",
    summary: "The Practice tab — grammar drills and the vocabulary section (review, mining, decks).",
    read: () => ({ kind: "practice", text: mainText(1500) }),
  },
  {
    prefix: "/settings/",
    summary: "Settings — typing, accent leniency, sound.",
  },
  {
    prefix: "/",
    summary: "Progress — the CEFR grid: 121 topics by level and family, four progress states (Not started · Learning · Solid · Mastered).",
    read: () => ({ kind: "progress-grid", text: mainText(1800) }),
  },
];

let current: PageInfo | null = null;

function compute(): PageInfo {
  const path = location.pathname;
  const title = cleanTitle() || "La Coquille";
  const def = ROUTES.find((r) => path === r.prefix || path.startsWith(r.prefix)) ?? ROUTES[ROUTES.length - 1];
  return {
    path,
    title,
    summary: def.summary,
    read: def.read ?? (() => ({ kind: "screen", text: mainText(1500) })),
  };
}

/** Refreshed on every astro:page-load by the Coach island. */
export function refreshPage(): PageInfo {
  current = compute();
  return current;
}

export function currentPage(): PageInfo | null {
  return current;
}
