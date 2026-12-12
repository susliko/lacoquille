/**
 * Coach tools — the model's hands on the learner's on-device state.
 *
 * All execution is client-side, over the same stores the UI uses
 * (vocabStore, feedStore, the knowledge JSON) — the backend stays
 * out of it entirely. Read-only tools auto-continue the agent loop;
 * proposal tools park it until the learner resolves the chips
 * (propose → confirm, never direct writes), then the outcome feeds
 * back as the tool result.
 */

import rulesJson from "../../data/knowledge/rules.json";
import taxonomyJson from "../../data/knowledge/taxonomy.json";
import { currentLevel, feedTopicStats } from "../exercise/feedStore";
import { deckCounts, dueQueue, readVocab } from "../vocab/vocabStore";
import { currentPage } from "./pageContext";
import { attachProposal, registerAwaiter, type ProposalOutcome, type PropCard } from "./chatStore";
import type { WireTool } from "./llm";

const stripEm = (s: string) => s.replace(/<\/?em>/g, "");

// ---- learner state (shared by the tool and the system header) ----

export interface LearnerData {
  level: string;
  weakTopics: Array<{ topic: string; accuracy: number }>;
  decks: Array<{ name: string; cards: number; toReview: boolean }>;
  cardsToReview: boolean;
}

export function learnerData(): LearnerData {
  const stats = feedTopicStats();
  const weakTopics = Object.entries(stats)
    .filter(([, t]) => t.attempts >= 4)
    .map(([topic, t]) => ({ topic, accuracy: t.correct / t.attempts }))
    .sort((a, b) => a.accuracy - b.accuracy)
    .slice(0, 3);
  const decks = deckCounts().map(({ deck, n }) => ({
    name: deck.name,
    cards: n,
    toReview: dueQueue(deck.id).length > 0,
  }));
  return { level: currentLevel(), weakTopics, decks, cardsToReview: decks.some((d) => d.toReview) };
}

/** The per-turn context header: light, always sent, ~60 tokens. */
export function learnerHeader(): string {
  const d = learnerData();
  const lines = [`Estimated CEFR level: ${d.level} (rolling estimate from their practice feed).`];
  if (d.decks.length) {
    lines.push(
      "Vocabulary decks: " + d.decks.map((x) => `${x.name} (${x.cards} cards${x.toReview ? ", some to review" : ""})`).join("; ") + ".",
    );
  } else {
    lines.push("No vocabulary decks yet.");
  }
  if (d.weakTopics.length) {
    lines.push("Weakest practice topics: " + d.weakTopics.map((w) => w.topic).join(", ") + ".");
  }
  return lines.join("\n");
}

// ---- theory search index (built once) ----

const RULES = rulesJson as Record<string, { rules?: Array<{ h?: string; p?: string; ex?: { fr?: string; en?: string } }>; exc?: string }>;

interface TaxRow {
  id: string;
  lv: string;
  name: string;
  slugs: string[];
  blurb: string;
}

const TAX: TaxRow[] = taxonomyJson as TaxRow[];

interface TheoryEntry {
  id: string;
  name: string;
  level: string;
  blurb: string;
  hay: string;
}

const THEORY: TheoryEntry[] = TAX.map((e) => {
  const sheet = RULES[e.id];
  const ruleText = (sheet?.rules ?? []).map((r) => [r.h, r.p, r.ex?.fr, r.ex?.en].filter(Boolean).join(" ")).join(" ");
  return {
    id: e.id,
    name: e.name,
    level: e.lv,
    blurb: e.blurb,
    hay: stripEm(`${e.name} ${e.blurb} ${ruleText}`).toLowerCase(),
  };
});

function searchTheory(query: string, cap: number): Array<{ id: string; name: string; level: string; path: string; blurb: string; rule: string }> {
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t.length > 2);
  const scored = THEORY.map((e) => {
    let s = 0;
    for (const t of tokens) {
      if (e.name.toLowerCase().includes(t)) s += 3;
      if (e.blurb.toLowerCase().includes(t)) s += 1;
      if (e.hay.includes(t)) s += 1;
    }
    return { e, s };
  })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, cap);
  return scored.map(({ e }) => {
    const first = RULES[e.id]?.rules?.[0];
    return {
      id: e.id,
      name: e.name,
      level: e.level,
      path: `/theory/t/${e.id}/`,
      blurb: e.blurb,
      rule: first ? stripEm([first.h, first.p].filter(Boolean).join(" — ")) : "",
    };
  });
}

// ---- deck resolution ----

function resolveDeck(name: string): { id: string; name: string } | { error: string } {
  const decks = deckCounts().map((d) => d.deck);
  const want = (name ?? "").trim().toLowerCase();
  if (want) {
    const hit = decks.find((d) => d.name.toLowerCase() === want);
    if (hit) return { id: hit.id, name: hit.name };
    return {
      error:
        `No deck called "${name}". Existing decks: ` +
        (decks.length ? decks.map((d) => d.name).join("; ") : "(none)") +
        ". Create one with propose_deck first.",
    };
  }
  if (decks.length === 1) return { id: decks[0].id, name: decks[0].name };
  return {
    error:
      "No deck specified. Existing decks: " +
      (decks.length ? decks.map((d) => d.name).join("; ") : "(none — create one with propose_deck)") +
      ".",
  };
}

// ---- tool definitions ----

export interface ToolDef {
  spec: WireTool;
  /** Proposal tools park the loop until the learner resolves the chips. */
  park?: boolean;
  execute(args: Record<string, unknown>): Promise<unknown>;
}

function awaitProposal(id: string): Promise<ProposalOutcome> {
  return new Promise((resolve) => registerAwaiter(id, resolve));
}

export const TOOLS: ToolDef[] = [
  {
    spec: {
      type: "function",
      function: {
        name: "learner_profile",
        description:
          "Read the learner's current state: estimated CEFR level, weakest practice topics, and their vocabulary decks (with whether cards are waiting for review). Use before study recommendations. Never quote these numbers to the learner — speak qualitatively.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    },
    execute: async () => learnerData(),
  },
  {
    spec: {
      type: "function",
      function: {
        name: "search_cards",
        description: "Search the learner's vocabulary cards by substring (case-insensitive) across fronts and backs. Use to check whether a word already has a card before proposing one, or to answer questions about their deck.",
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "The text to look for." } },
          required: ["query"],
        },
      },
    },
    execute: async (args) => {
      const q = String(args.query ?? "").trim().toLowerCase();
      if (!q) return { matches: [], total: 0 };
      const all = Object.values(readVocab().cards);
      const matches = all
        .filter((c) => c.front.toLowerCase().includes(q) || c.back.toLowerCase().includes(q))
        .slice(0, 20)
        .map((c) => ({ front: c.front, back: c.back, deck: deckNameSafe(c.deckId) }));
      return { matches, total: all.filter((c) => c.front.toLowerCase().includes(q) || c.back.toLowerCase().includes(q)).length };
    },
  },
  {
    park: true,
    spec: {
      type: "function",
      function: {
        name: "propose_cards",
        description:
          "Show the learner a confirmation sheet with new vocabulary cards (front, back, and a short example sentence in cx). They confirm or ignore — you get the outcome as this tool's result. NEVER claim cards were added unless this result says they were. Max 20 cards per proposal; keep fronts single words or short phrases.",
        parameters: {
          type: "object",
          properties: {
            deck: {
              type: "string",
              description: "Target deck name exactly as learner_profile reports it. Empty = their only deck.",
            },
            cards: {
              type: "array",
              maxItems: 20,
              items: {
                type: "object",
                properties: {
                  front: { type: "string" },
                  back: { type: "string" },
                  cx: { type: "string", description: "One short example sentence using the word." },
                },
                required: ["front", "back"],
              },
            },
          },
          required: ["deck", "cards"],
        },
      },
    },
    execute: async (args) => {
      const deck = resolveDeck(String(args.deck ?? ""));
      if ("error" in deck) return { error: deck.error };
      const rawCards = Array.isArray(args.cards) ? args.cards : [];
      const cards: PropCard[] = rawCards
        .map((c) => {
          const o = c as Record<string, unknown>;
          return {
            front: String(o.front ?? "").trim(),
            back: String(o.back ?? "").trim(),
            cx: String(o.cx ?? "").trim() || undefined,
          };
        })
        .filter((c) => c.front && c.back)
        .slice(0, 20);
      if (!cards.length) return { error: "No valid cards (front and back required)." };
      const id = attachProposal({ kind: "cards", deckId: deck.id, deckName: deck.name, cards });
      return await awaitProposal(id);
    },
  },
  {
    park: true,
    spec: {
      type: "function",
      function: {
        name: "propose_deck",
        description: "Show the learner a confirmation chip to create a new vocabulary deck. They confirm or ignore.",
        parameters: {
          type: "object",
          properties: { name: { type: "string", description: "The new deck's name." } },
          required: ["name"],
        },
      },
    },
    execute: async (args) => {
      const name = String(args.name ?? "").trim().slice(0, 60);
      if (!name) return { error: "A deck name is required." };
      const id = attachProposal({ kind: "deck", deckId: "", deckName: name, cards: [] });
      return await awaitProposal(id);
    },
  },
  {
    spec: {
      type: "function",
      function: {
        name: "search_theory",
        description:
          "Search the app's grammar knowledge base (121 topics with rule sheets). Returns matching entries with id, name, level, path and a first-rule summary. Pair with the peek block (emit ```peek {\"id\":\"…\"}```) to show a rule sheet inline.",
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "Topic, form or rule to look for (French or English)." } },
          required: ["query"],
        },
      },
    },
    execute: async (args) => ({ results: searchTheory(String(args.query ?? ""), 3) }),
  },
  {
    spec: {
      type: "function",
      function: {
        name: "read_page",
        description:
          "Read the screen the learner is on right now: a structured snapshot when the app has one (drill card, theory sheet, article text), otherwise the page's readable text. Call whenever the question says 'this page' or refers to something visible.",
        parameters: { type: "object", properties: {}, required: [] },
      },
    },
    execute: async () => {
      const page = currentPage();
      if (!page) return { error: "Page context not ready yet." };
      return {
        path: page.path,
        title: page.title,
        summary: page.summary,
        details: page.read(),
      };
    },
  },
];

function deckNameSafe(id: string): string {
  return deckCounts().find((d) => d.deck.id === id)?.deck.name ?? "";
}
