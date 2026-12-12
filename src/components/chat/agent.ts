/**
 * The agent loop — entirely in the browser.
 *
 * One turn = up to 6 model steps / 10 tool calls. Each step POSTs the
 * OpenAI-compatible request with the tool specs, streams the deltas
 * into the live assistant message, then either renders the answer or
 * executes tool calls and continues. Read-only tools continue at
 * once; proposal tools park the loop until the learner resolves the
 * chips (propose → confirm), then the outcome feeds back as the tool
 * result and the model finishes the sentence it started.
 *
 * History for the API is rebuilt from the persisted conversation
 * (raw texts, last 20 messages) each turn — tool-call plumbing never
 * persists, so a reload mid-turn loses only the current step.
 *
 * The mock provider (dev/e2e) implements the same TurnResult shape
 * and exercises the loop — proposals, read_page, fences — with no
 * network and no key.
 */

import {
  appendDelta,
  beginStreaming,
  beginThinking,
  conn as connSignal,
  dropEmptyAssistant,
  failTurn,
  finishTurn,
  messages,
  pushUser,
  startAssistant,
  suppressPage,
} from "./chatStore";
import { currentPage } from "./pageContext";
import { learnerHeader, TOOLS } from "./tools";
import {
  chatTurn,
  friendlyError,
  type Connection,
  type TurnResult,
  type WireMessage,
  type WireTool,
} from "./llm";

const MAX_STEPS = 6;
const MAX_TOOL_CALLS = 10;
const HISTORY_CAP = 20;

let abort: AbortController | null = null;

export function requestStop(): void {
  abort?.abort();
}

export function running(): boolean {
  return !!abort;
}

function systemPrompt(): string {
  const page = currentPage();
  const lines = [
    "You are Coach, the study companion inside La Coquille, a French-learning app. You have live read access to the learner's on-device state and can propose vocabulary cards. Be concise, warm and concrete; prefer one or two short paragraphs.",
    "",
    "Learner, right now:",
    learnerHeader(),
  ];
  if (page && !suppressPage()) {
    lines.push(
      "",
      `The learner is on the screen: ${page.title} (${page.path}) — ${page.summary}`,
      "When their question says \"this page\" or refers to something visible, call read_page first.",
    );
  }
  lines.push(
    "",
    "House rules:",
    '- Spaced-repetition jargon is banned. Never say "due", never quote review counts, streaks or statistics. Say "you have cards to review" / "tu as des cartes à revoir". Progress talk stays qualitative.',
    "- Language: answer in the language the learner writes in. If they write French, answer in French calibrated to their level. Interface chrome may be English.",
    "- Corrections: when they write French with real grammar or word-choice errors, end with a fenced block (ignore accent-only slips — accept them with an inline nudge):",
    '  ```corr\n  {"c":[{"w":"je suis allé","r":"je suis allée","n":"agreement with a feminine subject"}]}\n  ```',
    "- Navigation: point at a screen with a fenced block. Targets: \"drill\" (vocabulary review), \"feed\" (grammar practice), \"deck\" (deck manager), or a theory path like \"/theory/t/t12/\":",
    '  ```go\n  {"label":"Réviser","target":"drill"}\n  ```',
    "- Theory: after search_theory, show a rule sheet inline with a fenced block:",
    '  ```peek\n  {"id":"t12"}\n  ```',
    "- Adding cards: NEVER claim cards were added or create cards by yourself — call propose_cards and let the result speak.",
    "- Never invent learner state you have not read from a tool.",
  );
  return lines.join("\n");
}

function wireHistory(): WireMessage[] {
  const hist: WireMessage[] = [{ role: "system", content: systemPrompt() }];
  const recent = messages.slice(-HISTORY_CAP);
  for (const m of recent) {
    if (m.role === "user") hist.push({ role: "user", content: m.raw });
    else if (m.raw) hist.push({ role: "assistant", content: m.raw });
  }
  return hist;
}

async function runTurn(conn: Connection, turnFn: TurnFn): Promise<void> {
  beginThinking();
  let streamed = false;
  const onText = (delta: string) => {
    if (!streamed) {
      streamed = true;
      beginStreaming();
    }
    appendDelta(delta);
  };

  abort = new AbortController();
  const history = wireHistory();

  try {
    let steps = 0;
    let toolCallsUsed = 0;
    let lastHadToolCalls = false;

    while (steps < MAX_STEPS) {
      steps += 1;
      lastHadToolCalls = false;
      const res = await turnFn({
        conn,
        messages: history,
        tools: TOOLS.map((t) => t.spec),
        signal: abort.signal,
        onText,
      });
      history.push({
        role: "assistant",
        content: res.text || null,
        ...(res.toolCalls.length
          ? {
              tool_calls: res.toolCalls.map((c) => ({
                id: c.id,
                type: "function" as const,
                function: { name: c.name, arguments: c.args },
              })),
            }
          : {}),
      });
      if (!res.toolCalls.length) break;
      lastHadToolCalls = true;

      for (const call of res.toolCalls) {
        let payload: unknown;
        const def = TOOLS.find((t) => t.spec.function.name === call.name);
        if (!def) {
          payload = { error: `unknown tool "${call.name}"` };
        } else if (toolCallsUsed >= MAX_TOOL_CALLS) {
          payload = { error: "tool budget for this turn is spent" };
        } else {
          toolCallsUsed += 1;
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.args || "{}") as Record<string, unknown>;
          } catch {
            payload = { error: "arguments were not valid JSON" };
          }
          if (!payload) {
            if (def.park) {
              beginThinking(); // parked on the learner's confirmation
            }
            try {
              payload = await def.execute(args);
            } catch (e) {
              payload = { error: e instanceof Error ? e.message : "tool failed" };
            }
          }
        }
        history.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(payload),
        });
      }
    }

    if (lastHadToolCalls) {
      // the loop ran out of steps mid-work: force a closing answer
      const res = await turnFn({ conn, messages: history, tools: [], signal: abort.signal, onText });
      if (res.text) {
        // text already reached the message through onText — nothing to add
      }
    }
    if (!streamed) dropEmptyAssistant();
    finishTurn();
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      if (!streamed) dropEmptyAssistant();
      finishTurn();
      return;
    }
    if (!streamed) dropEmptyAssistant();
    failTurn(friendlyError(e));
  } finally {
    abort = null;
  }
}

type TurnFn = (o: {
  conn: Connection;
  messages: WireMessage[];
  tools: WireTool[];
  signal?: AbortSignal;
  onText?: (delta: string) => void;
}) => Promise<TurnResult>;

/** Entry point — guards and delegates. */
export async function runUserTurn(text: string): Promise<void> {
  const conn = connSignal();
  if (!conn || running()) return;
  pushUser(text);
  startAssistant();
  const turnFn: TurnFn = conn.presetId === "mock" ? mockTurn : chatTurn;
  await runTurn(conn, turnFn);
}

// ---- mock provider (dev / e2e only) ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mockStream(text: string, onText: ((d: string) => void) | undefined, signal?: AbortSignal): Promise<string> {
  for (let i = 0; i < text.length; i += 6) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    onText?.(text.slice(i, i + 6));
    await sleep(14);
  }
  return text;
}

const mockTurn: TurnFn = async ({ messages: wire, onText, signal }) => {
  await sleep(350);
  const last = wire[wire.length - 1];
  if (last?.role === "user") {
    const q = (last.content ?? "").toLowerCase();
    if (/\b(ajoute|add|cartes|cards|vocab|mots|words)\b/.test(q)) {
      const text = "Voici trois mots pour ton deck — coche ce qui te va.";
      await mockStream(text, onText, signal);
      return {
        text,
        toolCalls: [
          {
            id: "mock_call_1",
            name: "propose_cards",
            args: JSON.stringify({
              deck: "",
              cards: [
                { front: "chaise", back: "chair", cx: "La chaise est près de la table." },
                { front: "fenêtre", back: "window", cx: "Il ouvre la fenêtre." },
                { front: "livre", back: "book", cx: "J'aime ce livre." },
              ],
            }),
          },
        ],
        finish: "tool_calls",
      };
    }
    if (/\b(page|cette|this)\b/.test(q)) {
      return {
        text: "",
        toolCalls: [{ id: "mock_call_2", name: "read_page", args: "{}" }],
        finish: "tool_calls",
      };
    }
    if (/\b(imparfait|passé|subjonctif|grammar|grammaire)\b/.test(q)) {
      return {
        text: "",
        toolCalls: [{ id: "mock_call_3", name: "search_theory", args: JSON.stringify({ query: q }) }],
        finish: "tool_calls",
      };
    }
    const text = "Bonjour ! Je suis le Coach de démo — aucun modèle n'est connecté, je réponds avec des réponses scriptées. Essaie « ajoute des cartes » ou pose une question sur cette page.";
    await mockStream(text, onText, signal);
    return { text, toolCalls: [], finish: "stop" };
  }
  if (last?.role === "tool") {
    const out = last.content ?? "";
    const text = out.includes('"confirmed":true')
      ? "C'est ajouté à ton deck — tu peux les réviser quand tu veux. On en cherche d'autres ?"
      : out.includes('"confirmed":false')
        ? "Pas de souci, j'ai ignoré la proposition."
        : "Voilà ce que je vois sur ta page. (Réponse de démo.)";
    await mockStream(text, onText, signal);
    return { text, toolCalls: [], finish: "stop" };
  }
  return { text: "(mock)", toolCalls: [], finish: "stop" };
};
