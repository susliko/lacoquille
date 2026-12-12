/**
 * Coach chat state — messages, status, proposal registry, persistence.
 *
 * Everything lives client-side like the rest of the learner's state:
 * conversations in lacoquille.chat.v1, the key in lacoquille.llm.v1
 * (see llm.ts). One rolling conversation; "New conversation" clears.
 * History is capped at 60 messages, oldest dropped first.
 *
 * Part model: corrections, navigation and theory-peek blocks arrive as
 * fenced blocks in the assistant text and are PARSED AT RENDER (see
 * parts.tsx) — the store keeps the raw text only. Proposals are the
 * exception: propose_cards / propose_deck are TOOLS, so the agent
 * attaches a ProposalState to the current assistant message and parks
 * until the user resolves the chips; the outcome then feeds back to
 * the model as the tool result. A pending proposal restored from
 * storage after a reload still resolves the deck write, but the
 * in-flight model turn is gone — the next user message carries on.
 */

import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { addCards, addDeck, readVocab, removeCard, removeDeck } from "../vocab/vocabStore";
import { readConnection, type Connection } from "./llm";

export type ChatStatus = "idle" | "thinking" | "streaming" | "approval" | "error";

export interface PropCard {
  front: string;
  back: string;
  cx?: string;
}

export interface ProposalState {
  id: string;
  kind: "cards" | "deck";
  deckId: string;
  deckName: string;
  cards: PropCard[];
  status: "pending" | "added" | "ignored";
  /** Filled after "added" — the undo path removes exactly these. */
  addedIds: string[];
  added?: number;
  duplicates?: string[];
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  /** Full model/user text; fenced blocks included (parsed at render). */
  raw: string;
  ts: number;
  proposals: ProposalState[];
}

export interface ProposalOutcome {
  confirmed: boolean;
  added?: number;
  duplicates?: string[];
}

const KEY = "lacoquille.chat.v1";
const CAP = 60;

let seq = 0;
function msgId(): string {
  seq += 1;
  return `${Date.now().toString(36)}-${seq.toString(36)}`;
}

const [messages, setMessages] = createStore<ChatMessage[]>([]);
const [status, setStatus] = createSignal<ChatStatus>("idle");
const [error, setError] = createSignal("");
const [open, setOpen] = createSignal(false);
const [conn, setConn] = createSignal<Connection | null>(readConnection());
const [suppressPage, setSuppressPage] = createSignal(false);

let currentAssistantId = "";
const awaiters = new Map<string, (o: ProposalOutcome) => void>();

// ---- persistence ----

function save(): void {
  try {
    const trimmed = messages.slice(Math.max(0, messages.length - CAP)).map((m) => ({
      ...m,
      proposals: m.proposals.map((p) => ({ ...p })),
    }));
    localStorage.setItem(KEY, JSON.stringify({ messages: trimmed }));
  } catch {
    /* private mode: conversation lives for the session */
  }
}

export function loadChat(): void {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { messages?: ChatMessage[] };
    const msgs = Array.isArray(parsed.messages) ? parsed.messages.slice(-CAP) : [];
    setMessages(msgs.map((m) => ({ ...m, proposals: m.proposals ?? [] })));
  } catch {
    /* corrupt state: start empty */
  }
}

export function newConversation(): void {
  setMessages([]);
  setError("");
  setStatus("idle");
  save();
}

// ---- turn flow (driven by agent.ts) ----

export function pushUser(text: string): void {
  setMessages(messages.length, {
    id: msgId(),
    role: "user",
    raw: text,
    ts: Date.now(),
    proposals: [],
  });
}

export function startAssistant(): void {
  currentAssistantId = msgId();
  setMessages(messages.length, {
    id: currentAssistantId,
    role: "assistant",
    raw: "",
    ts: Date.now(),
    proposals: [],
  });
}

export function appendDelta(delta: string): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].id === currentAssistantId) {
      setMessages(i, "raw", messages[i].raw + delta);
      return;
    }
  }
}

export function beginThinking(): void {
  setError("");
  setStatus("thinking");
}

export function beginStreaming(): void {
  if (status() === "thinking" || status() === "approval") setStatus("streaming");
}

export function dropEmptyAssistant(): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].id === currentAssistantId) {
      if (!messages[i].raw && messages[i].proposals.length === 0) {
        setMessages(messages.filter((m) => m.id !== currentAssistantId));
      }
      return;
    }
  }
}

export function finishTurn(): void {
  setStatus("idle");
  save();
}

export function failTurn(msg: string): void {
  setError(msg);
  setStatus("error");
  save();
}

// ---- proposals ----

let propSeq = 0;

export function attachProposal(p: Omit<ProposalState, "id" | "status" | "addedIds">): string {
  propSeq += 1;
  const full: ProposalState = { ...p, id: `prop-${Date.now().toString(36)}-${propSeq}`, status: "pending", addedIds: [] };
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].id === currentAssistantId) {
      setMessages(i, "proposals", messages[i].proposals.length, full);
      break;
    }
  }
  save();
  return full.id;
}

export function registerAwaiter(id: string, fn: (o: ProposalOutcome) => void): void {
  awaiters.set(id, fn);
}

function resolveAwaiter(id: string, o: ProposalOutcome): void {
  const fn = awaiters.get(id);
  awaiters.delete(id);
  if (fn) fn(o);
}

function findProposal(id: string): { msgIdx: number; propIdx: number } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const j = messages[i].proposals.findIndex((p) => p.id === id);
    if (j >= 0) return { msgIdx: i, propIdx: j };
  }
  return null;
}

/** Confirm a cards proposal: the selected entries go through the same
 *  addCards path as paste-mining (dedupe by front, word-stamped).
 *  Duplicates are counted before the write so the model — and the
 *  chips — can report them. */
export function confirmCards(id: string, chosen: number[]): void {
  const at = findProposal(id);
  if (!at) return;
  const p = messages[at.msgIdx].proposals[at.propIdx];
  if (p.status !== "pending") return;

  const entries = chosen.map((i) => p.cards[i]).filter((c) => c && c.front);
  const before = new Set(
    Object.values(readVocab().cards).map((c) => c.front.toLowerCase()),
  );
  const duplicates = entries.filter((e) => before.has(e.front.toLowerCase())).map((e) => e.front);
  const fresh = entries.filter((e) => !before.has(e.front.toLowerCase()));

  const idsBefore = new Set(Object.keys(readVocab().cards));
  addCards(p.deckId, fresh);
  const addedIds = Object.keys(readVocab().cards).filter((k) => !idsBefore.has(k));
  const added = addedIds.length;

  setMessages(at.msgIdx, "proposals", at.propIdx, { status: "added", addedIds, added, duplicates });
  resolveAwaiter(id, { confirmed: true, added, duplicates });
  save();
}

export function confirmDeck(id: string): void {
  const at = findProposal(id);
  if (!at) return;
  const p = messages[at.msgIdx].proposals[at.propIdx];
  if (p.status !== "pending" || p.kind !== "deck") return;
  const deck = addDeck(p.deckName);
  setMessages(at.msgIdx, "proposals", at.propIdx, { status: "added", addedIds: [deck.id], added: 1 });
  resolveAwaiter(id, { confirmed: true, added: 1 });
  save();
}

export function ignoreProposal(id: string): void {
  const at = findProposal(id);
  if (!at) return;
  if (messages[at.msgIdx].proposals[at.propIdx].status !== "pending") return;
  setMessages(at.msgIdx, "proposals", at.propIdx, "status", "ignored");
  resolveAwaiter(id, { confirmed: false });
  save();
}

/** Undo an added proposal — exact card removal, then back to pending
 *  so the chips can be re-confirmed (or ignored). */
export function undoProposal(id: string): void {
  const at = findProposal(id);
  if (!at) return;
  const p = messages[at.msgIdx].proposals[at.propIdx];
  if (p.status !== "added") return;
  for (const id2 of p.addedIds) {
    if (p.kind === "cards") removeCard(id2);
    else removeDeck(id2); // a deck proposal added an empty deck
  }
  setMessages(at.msgIdx, "proposals", at.propIdx, {
    status: "pending",
    addedIds: [],
    added: undefined,
    duplicates: undefined,
  });
  save();
}

// ---- exports for the UI / agent ----

export { messages, status, error, open, setOpen, conn, setConn, suppressPage, setSuppressPage };
