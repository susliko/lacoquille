/**
 * Coach chat — the floating bubble and the full-height sheet.
 *
 * The island mounts in Base.astro OUTSIDE <main>, with
 * transition:persist — Astro's router swaps main on every
 * navigation and this tree survives it, so the conversation (and
 * the sheet, if open) rides across tab flips and pushed screens.
 * astro:page-load refreshes the page context (pageContext.ts) and
 * the bubble's offset (tab bar present or not).
 *
 * First open without a connection: the setup screen — provider
 * preset, key, model, a live ping. The key goes to localStorage and
 * from there only to the provider (or the stateless proxy relay).
 */

import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import {
  conn,
  error,
  loadChat,
  messages,
  newConversation,
  open,
  setConn,
  setOpen,
  setSuppressPage,
  status,
  suppressPage,
  type ChatMessage,
} from "./chatStore";
import { runUserTurn, requestStop, running } from "./agent";
import { refreshPage, type PageInfo } from "./pageContext";
import {
  chatTurn,
  clearConnection,
  friendlyError,
  presetById,
  saveConnection,
  visiblePresets,
  type Connection,
  type ProviderPreset,
} from "./llm";
import { MessageBody } from "./parts";

export default function CoachChat() {
  const [page, setPage] = createSignal<PageInfo | null>(null);
  const [hasTab, setHasTab] = createSignal(true);
  const [view, setView] = createSignal<"chat" | "setup">("chat");

  onMount(() => {
    loadChat();
    const refresh = () => {
      setPage(refreshPage());
      setHasTab(!!document.querySelector(".tab-bar"));
      setSuppressPage(false); // a new screen is context again
    };
    refresh();
    document.addEventListener("astro:page-load", refresh);
    onCleanup(() => document.removeEventListener("astro:page-load", refresh));
  });

  return (
    <>
      <Show when={!open()}>
        <button
          class="coach-fab"
          classList={{ "no-tab": !hasTab() }}
          onClick={() => setOpen(true)}
          aria-label="Open Coach"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 3C6.9 3 3 6.4 3 10.6c0 2.4 1.3 4.5 3.3 5.9L5.4 21l4.4-2.2c.7.1 1.4.2 2.2.2 5.1 0 9-3.4 9-7.6S17.1 3 12 3z" />
          </svg>
        </button>
      </Show>
      <Show when={open()}>
        <div class="coach-sheet" role="dialog" aria-label="Coach">
          <header class="c-head">
            <button class="c-iconbtn" onClick={() => setOpen(false)} aria-label="Close Coach">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12 19 6.4 17.6 5 12 10.6z" />
              </svg>
            </button>
            <div class="c-title">
              Coach
              <Show when={conn()}>
                <button class="c-badge" onClick={() => setView("setup")} title="Model settings">
                  {conn()!.presetId === "mock" ? "demo" : conn()!.model}
                </button>
              </Show>
            </div>
            <Show
              when={view() === "chat"}
              fallback={<span style="width:36px" aria-hidden="true" />}
            >
              <button class="c-iconbtn" onClick={() => newConversation()} aria-label="New conversation" title="New conversation">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z" />
                </svg>
              </button>
            </Show>
          </header>

          <Show when={conn() && view() === "chat"} fallback={<Setup onBack={() => setView("chat")} />}>
            <ChatView page={page()} />
          </Show>
        </div>
      </Show>
    </>
  );
}

// ---- conversation view ----

function ChatView(props: { page: PageInfo | null }) {
  let scroller!: HTMLDivElement;
  let nearBottom = true;

  const onScroll = () => {
    nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  };

  createEffect(
    on(
      () => [messages.length, messages[messages.length - 1]?.raw, status()] as const,
      ([, , st], prev) => {
        if (prev && st !== "streaming") {
          scroller.scrollTo({ top: scroller.scrollHeight });
          return;
        }
        if (nearBottom) scroller.scrollTo({ top: scroller.scrollHeight });
      },
    ),
  );

  return (
    <>
      <div class="c-scroll" ref={scroller} onScroll={onScroll}>
        <Show when={conn()?.presetId === "mock"}>
          <div class="c-demo">Demo mode — scripted answers, nothing leaves the browser.</div>
        </Show>
        <For each={messages}>{(m) => <Row msg={m} />}</For>
        <Show when={status() === "thinking"}>
          <div class="c-msg c-msg-ai c-typing" aria-label="Coach is thinking">
            <span /><span /><span />
          </div>
        </Show>
        <Show when={status() === "approval"}>
          <div class="c-approval">Confirm the proposal above to continue.</div>
        </Show>
        <Show when={status() === "error"}>
          <div class="c-err" role="alert">{error()}</div>
        </Show>
      </div>
      <Composer page={props.page} />
    </>
  );
}

const Row = (props: { msg: ChatMessage }) => (
  <Show
    when={props.msg.role === "user"}
    fallback={
      <div class="c-msg c-msg-ai">
        <MessageBody msg={props.msg} />
      </div>
    }
  >
    <div class="c-msg c-msg-user">{props.msg.raw}</div>
  </Show>
);

function Composer(props: { page: PageInfo | null }) {
  const [draft, setDraft] = createSignal("");
  let ta!: HTMLTextAreaElement;

  const busy = () => {
    const st = status();
    return st === "thinking" || st === "streaming" || st === "approval";
  };

  const send = () => {
    const text = draft().trim();
    if (!text || busy() || running()) return;
    setDraft("");
    ta.style.height = "auto";
    runUserTurn(text);
  };

  const grow = () => {
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
  };

  return (
    <div class="c-composer">
      <Show when={props.page}>
        {(p) => (
          <div class="c-chips">
            <Show
              when={!suppressPage()}
              fallback={
                <button class="c-chip c-chip-off" onClick={() => setSuppressPage(false)}>
                  Page context off
                </button>
              }
            >
              <span class="c-chip" title={p().summary}>
                <span class="c-chip-dot" aria-hidden="true" />
                {p().title}
                <button class="c-chip-x" onClick={() => setSuppressPage(true)} aria-label="Send without page context">
                  ×
                </button>
              </span>
            </Show>
          </div>
        )}
      </Show>
      <div class="c-inputrow">
        <textarea
          ref={ta}
          class="c-input"
          rows={1}
          placeholder="Ask anything — or just write in French"
          value={draft()}
          onInput={(e) => {
            setDraft(e.currentTarget.value);
            grow();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && matchMedia("(pointer: fine)").matches) {
              e.preventDefault();
              send();
            }
          }}
          disabled={busy()}
          aria-label="Message the Coach"
        />
        <Show
          when={busy()}
          fallback={
            <button class="c-send" onClick={send} disabled={!draft().trim() || !conn()} aria-label="Send">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M3 20l18-8L3 4v5l12 3-12 3z" />
              </svg>
            </button>
          }
        >
          <button class="c-send c-stop" onClick={() => requestStop()} aria-label="Stop">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
          </button>
        </Show>
      </div>
    </div>
  );
}

// ---- setup (provider · key · model) ----

function Setup(props: { onBack: () => void }) {
  const presets = visiblePresets();
  const [sel, setSel] = createSignal<ProviderPreset | null>(null);
  const [key, setKey] = createSignal("");
  const [model, setModel] = createSignal("");
  const [base, setBase] = createSignal("");
  const [testing, setTesting] = createSignal(false);
  const [testErr, setTestErr] = createSignal("");

  const pick = (p: ProviderPreset) => {
    setSel(p);
    setModel(p.model);
    setBase(p.baseUrl);
    setKey("");
    setTestErr("");
  };

  const connect = async () => {
    const p = sel();
    if (!p) return;
    const c: Connection = {
      presetId: p.id,
      baseUrl: p.id === "custom" ? base().trim() : p.baseUrl,
      model: model().trim(),
      key: key().trim(),
    };
    if (!c.baseUrl) return setTestErr("Enter the base URL of the OpenAI-compatible endpoint.");
    if (!c.model) return setTestErr("Enter a model name.");
    if (p.keyRequired && !c.key) return setTestErr("Enter your API key for this provider.");

    if (p.id === "mock") {
      saveConnection(c);
      setConn(c);
      props.onBack();
      return;
    }
    setTesting(true);
    setTestErr("");
    try {
      await chatTurn({ conn: c, messages: [{ role: "user", content: "ping" }], tools: [] });
      saveConnection(c);
      setConn(c);
      props.onBack();
    } catch (e) {
      setTestErr(friendlyError(e) + (e instanceof Error && e.name === "AbortError" ? "" : ""));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div class="c-setup">
      <Show when={conn()}>
        <button class="c-back" onClick={props.onBack}>
          ← Back to the conversation
        </button>
        <button
          class="c-disconnect"
          onClick={() => {
            clearConnection();
            setConn(null);
          }}
        >
          Disconnect {presetById(conn()!.presetId)?.name ?? "provider"}
        </button>
      </Show>

      <Show
        when={sel()}
        fallback={
          <div class="c-presets">
            <p class="c-setup-intro">
              The Coach runs in your browser with <b>your own API key</b> — pick a provider to start.
              The key stays on this device and travels only to the provider you choose.
            </p>
            <For each={presets}>
              {(p) => (
                <button class="c-preset" onClick={() => pick(p)}>
                  <span class="c-preset-name">{p.name}</span>
                  <span class="c-preset-blurb">{p.blurb}</span>
                </button>
              )}
            </For>
          </div>
        }
      >
        {(p) => (
          <div class="c-form">
            <button class="c-back" onClick={() => setSel(null)}>← {p().name}</button>

            <Show when={p().id === "custom"}>
              <label class="c-field">
                Base URL
                <input
                  class="c-inputf"
                  type="url"
                  placeholder="https://your-endpoint.example.com/v1"
                  value={base()}
                  onInput={(e) => setBase(e.currentTarget.value)}
                />
              </label>
            </Show>

            <label class="c-field">
              Model
              <input
                class="c-inputf"
                type="text"
                placeholder={p().model || "model name"}
                value={model()}
                onInput={(e) => setModel(e.currentTarget.value)}
              />
            </label>

            <label class="c-field">
              API key
              <input
                class="c-inputf"
                type="password"
                autocomplete="off"
                placeholder={p().keyRequired ? "sk-…" : "optional"}
                value={key()}
                onInput={(e) => setKey(e.currentTarget.value)}
              />
            </label>
            <Show when={p().keyUrl}>
              <a class="c-keyurl" href={p().keyUrl} target="_blank" rel="noreferrer">
                Create a key at {new URL(p().keyUrl).hostname} ↗
              </a>
            </Show>

            <Show when={testErr()}>
              <div class="c-err" role="alert">{testErr()}</div>
            </Show>

            <button class="c-primary c-connect" onClick={connect} disabled={testing()}>
              {testing() ? "Testing…" : "Connect"}
            </button>
            <p class="c-setup-fine">
              Stored on this device only. If a provider blocks browser calls, the app relays
              through its own server — which forwards your key untouched and stores nothing.
            </p>
          </div>
        )}
      </Show>
    </div>
  );
}
