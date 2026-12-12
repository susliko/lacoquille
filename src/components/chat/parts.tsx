/**
 * Message parts — how an assistant message becomes UI.
 *
 * Fenced blocks (```corr / ```go / ```peek) are parsed at render
 * time and lifted out of the text; a block still streaming (its
 * closing fence hasn't arrived) is cut from view rather than shown
 * raw. Proposals are store objects attached by the agent — they
 * render chips and drive the confirm → add → undo flow.
 */

import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { TAXONOMY } from "../progress/taxonomy";
import { peekFor, type PeekContent } from "../exercise/peek";
import { confirmCards, confirmDeck, ignoreProposal, undoProposal, setOpen, type ChatMessage, type ProposalState } from "./chatStore";

// ---- fence parsing ----

const FENCE = /```(corr|go|peek)\s*\n([\s\S]*?)```/g;

type Derived =
  | { type: "text"; text: string }
  | { type: "badfence"; text: string }
  | { type: "corr"; items: Array<{ w: string; r: string; n?: string }> }
  | { type: "go"; label: string; target: string }
  | { type: "peek"; id: string };

function parseBlock(tag: string, body: string): Derived | null {
  let json: unknown;
  const brace = body.indexOf("{");
  try {
    json = brace >= 0 ? JSON.parse(body.slice(brace)) : null;
  } catch {
    json = null;
  }
  if (tag === "corr") {
    const items = (json as { c?: Array<{ w?: string; r?: string; n?: string }> } | null)?.c;
    if (Array.isArray(items) && items.length) {
      const clean = items
        .filter((i) => i && typeof i.w === "string" && typeof i.r === "string")
        .map((i) => ({ w: i.w as string, r: i.r as string, n: typeof i.n === "string" ? i.n : undefined }));
      if (clean.length) return { type: "corr", items: clean };
    }
  }
  if (tag === "go" && json) {
    const j = json as { label?: unknown; target?: unknown };
    if (typeof j.label === "string" && typeof j.target === "string") return { type: "go", label: j.label, target: j.target };
  }
  if (tag === "peek" && json && typeof (json as { id?: unknown }).id === "string") {
    return { type: "peek", id: (json as { id: string }).id };
  }
  return null;
}

/** Well-formed blocks → parts; malformed ones stay visible as raw
 *  code so nothing the model meant is silently lost; plain text
 *  chunks render as markdown. */
function parseFences(raw: string): Derived[] {
  const out: Derived[] = [];
  const pushText = (t: string) => {
    if (t.trim()) out.push({ type: "text", text: t.trim() });
  };
  let last = 0;
  for (const m of raw.matchAll(FENCE)) {
    pushText(raw.slice(last, m.index));
    out.push(parseBlock(m[1], m[2]) ?? { type: "badfence", text: m[0] });
    last = (m.index ?? 0) + m[0].length;
  }
  const tail = raw.slice(last);
  // an unterminated fence is still streaming — cut it from view
  const opener = tail.lastIndexOf("```");
  const head = opener >= 0 && tail.indexOf("```", opener + 3) === -1 ? tail.slice(0, opener) : tail;
  pushText(head);
  return out;
}

// ---- tiny markdown (safe: everything HTML-escaped, **bold** and `code` only) ----

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function inline(s: string): string {
  return esc(s)
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

const Markdown = (props: { text: string }) => {
  const html = createMemo(() => {
    return props.text
      .split(/\n{2,}/)
      .map((b) => {
        const t = b.trim();
        if (!t) return "";
        if (/^[-•] /m.test(t)) {
          const items = t.split("\n").map((l) => l.replace(/^[-•] /, "").trim()).filter(Boolean);
          return `<ul>${items.map((i) => `<li>${inline(i)}</li>`).join("")}</ul>`;
        }
        return `<p>${inline(t).replace(/\n/g, "<br/>")}</p>`;
      })
      .join("");
  });
  return <div class="c-md" innerHTML={html()} />;
};

// ---- correction card (the miss tokens: one meaning, one colour) ----

const CorrCard = (props: { items: Array<{ w: string; r: string; n?: string }> }) => (
  <div class="c-corr" role="note" aria-label="Correction">
    <div class="c-corr-head">Correction</div>
    <For each={props.items}>
      {(it) => (
        <div class="c-corr-row">
          <span class="c-corr-w">{it.w}</span>
          <span class="c-corr-arrow" aria-hidden="true">→</span>
          <b class="c-corr-r">{it.r}</b>
          <Show when={it.n}><span class="c-corr-note">{it.n}</span></Show>
        </div>
      )}
    </For>
  </div>
);

// ---- go buttons ----

const GO_TARGETS: Record<string, string> = {
  drill: "/vocab/drill/",
  feed: "/practice/feed/",
  deck: "/vocab/deck/",
};

function goHref(target: string): string | null {
  const t = target.trim();
  if (GO_TARGETS[t]) return GO_TARGETS[t];
  if (t.startsWith("/") && t.length > 1) return t.endsWith("/") ? t : t + "/";
  return null;
}

const GoRow = (props: { label: string; target: string }) => (
  <Show when={goHref(props.target)}>
    {(href) => (
      // plain anchor: Astro's router intercepts it; the sheet closes
      // and the screen hands off — one entry point, no dead ends
      <a class="c-go" href={href()} onClick={() => setOpen(false)}>
        {props.label}
      </a>
    )}
  </Show>
);

// ---- peek card (the rule sheet, inline — a peek, never a navigation) ----

function peekById(id: string): PeekContent | null {
  const entry = TAXONOMY.find((e) => e.id === id);
  return entry ? peekFor(entry.slugs[0]) : null;
}

/** Rules carry <em> from the source sheets — split on the tags and
 *  re-emit real <em> elements (no innerHTML). */
const EmText = (props: { text: string }) => (
  <p class="c-peek-p">
    <For each={props.text.split(/<\/?em>/)}>
      {(seg, i) => (i() % 2 === 1 ? <em>{seg}</em> : seg)}
    </For>
  </p>
);

const PeekCard = (props: { id: string }) => {
  const content = createMemo(() => peekById(props.id));
  const [expanded, setExpanded] = createSignal(true);
  return (
    <Show when={content()}>
      {(c) => (
        <div class="c-peek">
          <button class="c-peek-head" onClick={() => setExpanded(!expanded())} aria-expanded={expanded()}>
            <span>{c().title}</span>
            <span class="c-peek-chev" aria-hidden="true">{expanded() ? "▾" : "▸"}</span>
          </button>
          <Show when={expanded()}>
            <div class="c-peek-body">
              <For each={c().rules}>
                {(r) => (
                  <div class="c-peek-rule">
                    <Show when={r.h}><div class="c-peek-h">{r.h}</div></Show>
                    <EmText text={r.p} />
                    <Show when={r.ex}>
                      <div class="c-peek-ex">
                        <div class="c-peek-fr"><EmText text={r.ex!.fr} /></div>
                        <div class="c-peek-en">{r.ex!.en}</div>
                      </div>
                    </Show>
                  </div>
                )}
              </For>
              <Show when={c().exc}><EmText text={c().exc!} /></Show>
              <a class="c-peek-link" href={`/theory/t/${c().entryId}/`} onClick={() => setOpen(false)}>
                Open in Theory
              </a>
            </div>
          </Show>
        </div>
      )}
    </Show>
  );
};

// ---- proposal chips (propose → confirm) ----

const ProposalCard = (props: { p: ProposalState }) => {
  const [chosen, setChosen] = createSignal<boolean[]>(props.p.cards.map(() => true));
  const n = () => chosen().filter(Boolean).length;

  const toggle = (i: number) => {
    if (props.p.status !== "pending") return;
    setChosen(chosen().map((v, j) => (j === i ? !v : v)));
  };

  const confirm = () => {
    const picks = chosen().map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
    if (picks.length) confirmCards(props.p.id, picks);
  };

  return (
    <Show
      when={props.p.kind === "cards"}
      fallback={
        <div class="c-prop c-prop-deck" data-status={props.p.status}>
          <div class="c-prop-head">New deck</div>
          <div class="c-prop-deckname">{props.p.deckName}</div>
          <Show
            when={props.p.status === "pending"}
            fallback={
              <div class="c-prop-outcome">
                <Show when={props.p.status === "added"} fallback={<span>Ignored</span>}>
                  <span class="c-prop-added">
                    Created · <button class="c-undo" onClick={() => undoProposal(props.p.id)}>Undo</button>
                  </span>
                </Show>
              </div>
            }
          >
            <div class="c-prop-actions">
              <button class="c-primary" onClick={() => confirmDeck(props.p.id)}>Create</button>
              <button class="c-ghost" onClick={() => ignoreProposal(props.p.id)}>Ignore</button>
            </div>
          </Show>
        </div>
      }
    >
      <div class="c-prop" data-status={props.p.status}>
        <div class="c-prop-head">
          {props.p.deckName}
          <span class="c-prop-count">{props.p.cards.length === 1 ? "1 card" : props.p.cards.length + " cards"}</span>
        </div>
        <For each={props.p.cards}>
          {(card, i) => (
            <button
              class="c-prop-row"
              classList={{ off: props.p.status === "pending" && !chosen()[i()] }}
              disabled={props.p.status !== "pending"}
              onClick={() => toggle(i())}
              aria-pressed={chosen()[i()]}
            >
              <span class="c-prop-front">{card.front}</span>
              <span class="c-prop-back">{card.back}</span>
              <Show when={card.cx}><span class="c-prop-cx">{card.cx}</span></Show>
            </button>
          )}
        </For>
        <Show
          when={props.p.status === "pending"}
          fallback={
            <div class="c-prop-outcome">
              <Show when={props.p.status === "added"} fallback={<span>Ignored</span>}>
                <span class="c-prop-added">
                  Added {props.p.added ?? 0}
                  <Show when={props.p.duplicates?.length}>
                    <span>{" · already in a deck: " + props.p.duplicates!.join(", ")}</span>
                  </Show>
                  <span>{" · "}</span>
                  <button class="c-undo" onClick={() => undoProposal(props.p.id)}>Undo</button>
                </span>
              </Show>
            </div>
          }
        >
          <div class="c-prop-actions">
            <button class="c-primary" disabled={!n()} onClick={confirm}>
              {n() ? "Add " + n() : "Select cards"}
            </button>
            <button class="c-ghost" onClick={() => ignoreProposal(props.p.id)}>Ignore</button>
          </div>
        </Show>
      </div>
    </Show>
  );
};

// ---- one message body ----

export const MessageBody = (props: { msg: ChatMessage }) => {
  const derived = createMemo(() => parseFences(props.msg.raw));
  return (
    <>
      <For each={derived()}>
        {(d) => (
          <Switch>
            <Match when={d.type === "text"}><Markdown text={(d as { text: string }).text} /></Match>
            <Match when={d.type === "badfence"}><pre class="c-rawfence">{(d as { text: string }).text}</pre></Match>
            <Match when={d.type === "corr"}><CorrCard items={(d as { items: Array<{ w: string; r: string; n?: string }> }).items} /></Match>
            <Match when={d.type === "go"}>
              <div class="c-go-wrap">
                <GoRow label={(d as { label: string }).label} target={(d as { target: string }).target} />
              </div>
            </Match>
            <Match when={d.type === "peek"}><PeekCard id={(d as { id: string }).id} /></Match>
          </Switch>
        )}
      </For>
      <For each={props.msg.proposals}>{(p) => <ProposalCard p={p} />}</For>
    </>
  );
};
