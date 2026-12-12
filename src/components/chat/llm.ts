/**
 * BYOK LLM client — OpenAI Chat Completions protocol, called straight
 * from the browser with the learner's own API key.
 *
 * The key lives in localStorage (lacoquille.llm.v1) and travels only
 * to the chosen provider — or through the stateless /api/llm-proxy
 * relay when the provider's CORS preflight bites, which forwards it
 * untouched and stores nothing. Direct-first, proxy on network error;
 * a successful proxy call flips the session to proxy-only (the z.ai
 * edge intermittently drops Access-Control headers — zai-org/feedback
 * #590 — so the fallback must stick for the session).
 *
 * No SDK: the SSE stream is parsed by hand, tool_calls fragments are
 * accumulated by index the way the wire protocol sends them, and
 * z.ai-style reasoning_content deltas are collected but never shown.
 * Raw provider errors are never surfaced — some echo the key.
 */

export interface ProviderPreset {
  id: string;
  name: string;
  blurb: string;
  baseUrl: string;
  model: string;
  /** Where to create a key (shown as a link in setup). */
  keyUrl: string;
  /** Hosts the CORS-fallback proxy may relay to (exact or subdomain). */
  hosts: string[];
  keyRequired: boolean;
}

const PRESET_LIST: ProviderPreset[] = [
  {
    id: "zai",
    name: "Z.ai · GLM",
    blurb: "GLM models. Strong French, cheap tiers.",
    baseUrl: "https://api.z.ai/api/paas/v4",
    model: "glm-5.4",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    hosts: ["api.z.ai"],
    keyRequired: true,
  },
  {
    id: "minimax",
    name: "MiniMax",
    blurb: "MiniMax M-series, 1M context.",
    baseUrl: "https://api.minimax.io/v1",
    model: "MiniMax-M3.1-Flash",
    keyUrl: "https://platform.minimax.io/",
    hosts: ["api.minimax.io", "api.minimax.cn"],
    keyRequired: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    blurb: "One key, hundreds of models (Claude, GPT, GLM…).",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "openrouter/auto",
    keyUrl: "https://openrouter.ai/settings/keys",
    hosts: ["openrouter.ai"],
    keyRequired: true,
  },
  {
    id: "openai",
    name: "OpenAI",
    blurb: "GPT models, direct.",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    keyUrl: "https://platform.openai.com/api-keys",
    hosts: ["api.openai.com"],
    keyRequired: true,
  },
  {
    id: "custom",
    name: "Custom OpenAI-compatible",
    blurb: "Any endpoint speaking /chat/completions (Ollama, LM Studio, a gateway…).",
    baseUrl: "",
    model: "",
    keyUrl: "",
    hosts: [],
    keyRequired: false,
  },
];

/** The mock provider answers scripted turns in-browser — dev/e2e only,
 *  never listed in a production build unless the flag is set. */
const MOCK: ProviderPreset = {
  id: "mock",
  name: "Mock (demo)",
  blurb: "Scripted answers, no network, no key. For trying the flow.",
  baseUrl: "mock://local",
  model: "mock-1",
  keyUrl: "",
  hosts: [],
  keyRequired: false,
};

export function mockUnlocked(): boolean {
  if (import.meta.env.DEV) return true;
  try {
    return localStorage.getItem("lacoquille.chat.mock") === "1";
  } catch {
    return false;
  }
}

export function visiblePresets(): ProviderPreset[] {
  return mockUnlocked() ? [...PRESET_LIST, MOCK] : PRESET_LIST;
}

export function presetById(id: string): ProviderPreset | undefined {
  return id === "mock" ? MOCK : PRESET_LIST.find((p) => p.id === id);
}

// ---- connection (persisted, chat-owned) ----

export interface Connection {
  presetId: string;
  baseUrl: string;
  model: string;
  key: string;
}

const CONN_KEY = "lacoquille.llm.v1";

export function readConnection(): Connection | null {
  try {
    const raw = localStorage.getItem(CONN_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as Connection;
    if (!c || typeof c.baseUrl !== "string" || !presetById(c.presetId)) return null;
    return c;
  } catch {
    return null;
  }
}

export function saveConnection(c: Connection): void {
  try {
    localStorage.setItem(CONN_KEY, JSON.stringify(c));
  } catch {
    /* private mode: connection lives for the session */
  }
}

export function clearConnection(): void {
  try {
    localStorage.removeItem(CONN_KEY);
  } catch {
    /* nothing to clear */
  }
}

// ---- wire types ----

export interface ToolCall {
  id: string;
  name: string;
  args: string;
}

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export interface WireTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface TurnResult {
  text: string;
  toolCalls: ToolCall[];
  finish: string;
}

export type LlmErrorKind = "network" | "http" | "protocol";

export class LlmError extends Error {
  kind: LlmErrorKind;
  status?: number;
  constructor(kind: LlmErrorKind, status: number | undefined, message: string) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

// ---- request ----

function endpointOf(conn: Connection): string {
  let base = conn.baseUrl.trim();
  if (base && !/^https?:\/\//i.test(base)) base = "https://" + base;
  return base.replace(/\/+$/, "") + "/chat/completions";
}

let proxyOnly = false; // session memo: the direct path is blocked (CORS)

async function postTurn(
  url: string,
  conn: Connection,
  body: unknown,
  signal: AbortSignal | undefined,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(conn.key ? { Authorization: "Bearer " + conn.key } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });
}

/** One model call: streams, accumulates text + tool calls, returns the
 *  assembled turn. Network failure on the direct path falls back to
 *  the stateless proxy once per call; AbortError is always rethrown. */
export async function chatTurn(opts: {
  conn: Connection;
  messages: WireMessage[];
  tools: WireTool[];
  signal?: AbortSignal;
  onText?: (delta: string) => void;
}): Promise<TurnResult> {
  const { conn, messages, tools, signal, onText } = opts;
  const url = endpointOf(conn);
  const body: Record<string, unknown> = { model: conn.model, messages, stream: true };
  if (tools.length) body.tools = tools;

  let res: Response;
  try {
    if (proxyOnly) throw new TypeError("proxy-mode");
    res = await postTurn(url, conn, body, signal);
    proxyOnly = false;
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (e instanceof Error && e.name === "AbortError") throw e;
    // direct path unreachable (CORS preflight, offline): relay through
    // our own origin — a dumb streaming pipe, key in the body, nothing stored
    res = await fetch("/api/llm-proxy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, key: conn.key, body }),
      signal,
    }).catch((e2) => {
      if (e2 instanceof Error && e2.name === "AbortError") throw e2;
      proxyOnly = true;
      throw new LlmError("network", undefined, "provider unreachable");
    });
    proxyOnly = false;
  }

  if (!res.ok) {
    // body never surfaced — some providers echo the key in error text
    try {
      await res.text();
    } catch {
      /* ignore */
    }
    throw new LlmError("http", res.status, "provider returned " + res.status);
  }
  if (!res.body) throw new LlmError("protocol", undefined, "empty response body");

  let text = "";
  let finish = "";
  const calls = new Map<number, ToolCall>();

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        let ev: {
          choices?: Array<{
            delta?: {
              content?: string | null;
              reasoning_content?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
            finish_reason?: string | null;
          }>;
        };
        try {
          ev = JSON.parse(payload);
        } catch {
          continue;
        }
        const ch = ev.choices?.[0];
        if (!ch) continue;
        const d = ch.delta ?? {};
        if (typeof d.content === "string" && d.content) {
          text += d.content;
          onText?.(d.content);
        }
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const i = tc.index ?? 0;
            const cur = calls.get(i) ?? { id: tc.id ?? "call_" + i, name: "", args: "" };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.args += tc.function.arguments;
            calls.set(i, cur);
          }
        }
        if (ch.finish_reason) finish = ch.finish_reason;
      }
    }
  } finally {
    reader.releaseLock();
  }

  const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  if (!text && !toolCalls.length && finish !== "stop") {
    throw new LlmError("protocol", undefined, "no content in stream (finish: " + (finish || "?") + ")");
  }
  return { text, toolCalls, finish };
}

/** English, friendly, key-blind: the setup screen maps LlmError kinds
 *  and statuses to these; raw provider text is never shown. */
export function friendlyError(e: unknown): string {
  if (e instanceof LlmError) {
    if (e.kind === "network") return "Couldn't reach the model — check your connection, then retry.";
    if (e.kind === "protocol") return "The model returned something unreadable. Try another model in the Coach settings.";
    if (e.status === 401 || e.status === 403) return "The key was refused. Check it in the Coach settings.";
    if (e.status === 404) return "Model not found. Check the model name in the Coach settings.";
    if (e.status === 429) return "Rate limit hit at the provider. Wait a moment and retry.";
    return "The provider refused the request (" + e.status + ").";
  }
  return "Something went wrong. Retry.";
}
