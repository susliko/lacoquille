/**
 * Anki import (handoff docs/04-vocab-and-anki.md, design/vocab-anki.html).
 *
 * A pushed screen with three states: pick a file, "What's in it",
 * done. The point of the middle screen is honesty — History is a
 * first-class, colour-coded fact (green when review history came
 * across, orange when the export was made without scheduling), and
 * every lossy conversion we do is said out loud before the commit:
 *
 *   · one card per Anki note, first card's schedule kept
 *   · cloze notes: the first deletion becomes the card
 *   · the two schedulers differ, so future dates won't match Anki's
 *
 * All parsing happens on-device (src/lib/anki) — nothing about the
 * file leaves the browser.
 */

import { createMemo, createSignal, For, Show } from "solid-js";
import { readAnkiContainer, AnkiError, type AnkiContainer } from "../../lib/anki/container";
import { openAnkiCollection, type AnkiCollection } from "../../lib/anki/collection";
import {
  buildPlan,
  defaultMapping,
  directionsOf,
  samplesFor,
  type FieldMapping,
  type ImportPlan,
} from "../../lib/anki/import";
import { commitAnkiImport } from "./vocabStore";

const Back = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M15 6l-6 6 6 6" />
  </svg>
);

type Phase = "pick" | "parsing" | "ready" | "importing" | "done" | "error";

const fmt = (n: number) => n.toLocaleString("en");

/** Let a state change paint before the next chunk of work — the
    parsing stages are synchronous bursts (zip, wasm, SQLite rows)
    and would otherwise all show the same frozen line. */
const paint = (): Promise<void> =>
  new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

const STAGE_TEXT: Record<string, string> = {
  container: "Reading the package…",
  decoder: "Fetching the card decoder — first time only…",
  cards: "Reading cards…",
};

export default function AnkiImport() {
  const [phase, setPhase] = createSignal<Phase>("pick");
  const [error, setError] = createSignal("");
  const [fileName, setFileName] = createSignal("");
  const [fileSize, setFileSize] = createSignal(0);
  const [container, setContainer] = createSignal<AnkiContainer | null>(null);
  const [col, setCol] = createSignal<AnkiCollection | null>(null);
  const [mapping, setMapping] = createSignal<FieldMapping>({});
  const [result, setResult] = createSignal<{ added: number; updated: number; decks: number; skipped: number } | null>(null);
  const [stage, setStage] = createSignal<"container" | "decoder" | "cards" | "">("");

  let input: HTMLInputElement | undefined;

  const plan = createMemo<ImportPlan | null>(() => {
    const c = col();
    if (!c) return null;
    return buildPlan(c, mapping());
  });

  const totalCards = () => plan()?.decks.reduce((n, d) => n + d.cards.length, 0) ?? 0;

  const notetypesUsed = createMemo(() => {
    const c = col();
    if (!c) return [];
    const used = new Set(c.notes.map((n) => n.mid));
    return c.notetypes.filter((nt) => used.has(nt.id));
  });

  /** Reset and open the native picker. */
  const pick = () => {
    setError("");
    input?.click();
  };

  const load = async (file: File) => {
    setFileName(file.name);
    setFileSize(file.size);
    setPhase("parsing");
    setError("");
    try {
      setStage("container");
      await paint();
      const ct = await readAnkiContainer(file);
      const c = await openAnkiCollection(ct, {
        onStage: (s) => setStage(s),
      });
      setStage("");
      setContainer(ct);
      setCol(c);
      setMapping(defaultMapping(c));
      setPhase("ready");
    } catch (e) {
      setStage("");
      const msg =
        e instanceof AnkiError
          ? e.message
          : "This file couldn't be opened — if it came from Anki, try exporting it again as .apkg.";
      setError(msg);
      setPhase("error");
    }
  };

  const onFile = (e: Event) => {
    const f = (e.currentTarget as HTMLInputElement).files?.[0];
    if (f) void load(f);
    (e.currentTarget as HTMLInputElement).value = ""; // re-picking the same file must still fire
  };

  const setField = (mid: number, side: "front" | "back" | "example", ord: number) =>
    setMapping({ ...mapping(), [mid]: { ...mapping()[mid], [side]: ord } });

  const runImport = () => {
    const p = plan();
    if (!p || p.decks.length === 0) return;
    setPhase("importing");
    // let the button's "Importing…" state paint before the sync write
    requestAnimationFrame(() => {
      try {
        const total = p.decks.reduce((n, d) => n + d.cards.length, 0);
        const r = commitAnkiImport(p.decks);
        setResult({ added: r.added, updated: r.updated, decks: r.decksCreated, skipped: total - r.added - r.updated });
        setPhase("done");
        setContainer(null);
        setCol(null);
      } catch {
        // private mode / quota — the store write failed session-only
        setError("The import couldn't be saved — browser storage refused the write.");
        setPhase("error");
      }
    });
  };

  const history = createMemo(() => {
    const c = col();
    if (!c) return null;
    if (c.revlog.count > 0 && c.revlog.earliest) {
      const when = new Date(c.revlog.earliest).toLocaleDateString("en", { month: "long", year: "numeric" });
      return { ok: true, label: "Included", detail: `${fmt(c.revlog.count)} reviews, back to ${when}` };
    }
    // Anki strips the revlog when scheduling is left out of the export
    const scheduled = c.notes.some((n) => n.cards.some((cd) => cd.ivl > 0 || cd.reps > 0));
    return scheduled
      ? { ok: true, label: "Included", detail: "card intervals carried across (no review log in this export)" }
      : {
          ok: false,
          label: "Not included",
          detail: "This export was made without scheduling information",
        };
  });

  return (
    <div class="ai-root">
      <header class="ai-bar">
        <a class="ai-back" href="/practice/" aria-label="Back">
          <Back />
        </a>
        <div class="ai-title">Import a deck</div>
      </header>

      <div class="ai-scroll">
        <Show when={phase() === "pick" || phase() === "parsing"}>
          <button type="button" class="ai-drop" onClick={pick} disabled={phase() === "parsing"}>
            <Show
              when={phase() === "parsing"}
              fallback={
                <>
                  <b>Choose an .apkg or .colpkg</b>
                  <span>exported from Anki — parsed here, on your device</span>
                </>
              }
            >
              <b>{fileName()}</b>
              <span class="ai-wait">
                <i class="ai-spin" aria-hidden="true" />
                {STAGE_TEXT[stage()] ?? "Working…"}
              </span>
            </Show>
          </button>
          <Show when={phase() === "error"}>
            <p class="ai-error">{error()}</p>
          </Show>
          <p class="ai-note">
            Anki writes deck files with your review history when you export with “include
            scheduling information” switched on.
          </p>
        </Show>

        <Show when={(phase() === "ready" || phase() === "importing") && plan()}>
          <button type="button" class="ai-drop" onClick={pick}>
            <b>{fileName()}</b>
            <span>
              {(fileSize() / 1024 / 1024).toLocaleString("en", { maximumFractionDigits: 1 })} MB ·
              tap to choose a different file
            </span>
          </button>

          <section class="ai-sec">
            <div class="ai-sechead">
              <h2>What's in it</h2>
            </div>
            <div class="ai-facts">
              <div class="ai-fact">
                <span class="k">Decks</span>
                <span class="v">
                  {plan()!.decks.length === 1 ? plan()!.decks[0].name : `${plan()!.decks.length} decks`}
                  <em>{plan()!.decks.length > 1 ? plan()!.decks.map((d) => d.name).slice(0, 3).join(" · ") : ""}</em>
                </span>
              </div>
              <div class="ai-fact">
                <span class="k">Cards</span>
                <span class="v">{fmt(totalCards())}</span>
              </div>
              <div class="ai-fact">
                <span class="k">Note type</span>
                <span class="v">
                  {notetypesUsed().length === 1
                    ? `${notetypesUsed()[0].name} — ${notetypesUsed()[0].fields.length} field${notetypesUsed()[0].fields.length === 1 ? "" : "s"}`
                    : `${notetypesUsed().length} note types`}
                </span>
              </div>
              <div class="ai-fact">
                <span class="k">Media</span>
                <span class="v">{container()?.mediaCount === null ? "—" : `${fmt(container()?.mediaCount ?? 0) || "none"}`}</span>
              </div>
              <Show when={history()}>
                <div class="ai-fact">
                  <span class="k">History</span>
                  <span class={`v ${history()!.ok ? "ok" : "warn"}`}>
                    {history()!.label}
                    <em>{history()!.detail}</em>
                  </span>
                </div>
              </Show>
            </div>
            <p class="ai-note">
              <Show
                when={history()!.ok}
                fallback="Without scheduling information every card starts as new. The words come across; the history does not."
              >
                Intervals and ease carry across; future dates will not match Anki's exactly,
                because the two schedulers differ.
              </Show>
            </p>
            <Show when={plan()!.stats.multiDir > 0}>
              <p class="ai-note">
                {fmt(plan()!.stats.multiDir)} notes drill both directions — each direction
                imports as its own card, with its own Anki schedule.
              </p>
            </Show>
            <Show when={plan()!.stats.cloze > 0}>
              <p class="ai-note">Cloze notes — the first deletion of each becomes the card.</p>
            </Show>
            <Show when={plan()!.stats.empty > 0}>
              <p class="ai-note">{fmt(plan()!.stats.empty)} notes had nothing to put on a card — skipped.</p>
            </Show>
          </section>

          <section class="ai-sec">
            <div class="ai-sechead">
              <h2>Which field is which</h2>
            </div>
            <div class="ai-facts">
              <For each={notetypesUsed()}>
                {(nt) => {
                  const dirs = () => directionsOf(nt);
                  return (
                    <Show
                      when={nt.cloze || dirs().length > 1}
                      fallback={
                        <>
                          <div class="ai-map">
                            <span class="k">Front</span>
                            <select
                              class="ai-sel"
                              value={mapping()[nt.id]?.front ?? 0}
                              onChange={(e) => setField(nt.id, "front", Number(e.currentTarget.value))}
                            >
                              <For each={nt.fields}>
                                {(f, i) => <option value={i()}>{f || `field ${i() + 1}`}</option>}
                              </For>
                            </select>
                          </div>
                          <div class="ai-map">
                            <span class="k">Back</span>
                            <select
                              class="ai-sel"
                              value={mapping()[nt.id]?.back ?? (nt.fields.length > 1 ? 1 : 0)}
                              onChange={(e) => setField(nt.id, "back", Number(e.currentTarget.value))}
                            >
                              <For each={nt.fields}>
                                {(f, i) => <option value={i()}>{f || `field ${i() + 1}`}</option>}
                              </For>
                            </select>
                          </div>
                          <div class="ai-map">
                            <span class="k">Example</span>
                            <select
                              class="ai-sel"
                              value={mapping()[nt.id]?.example ?? -1}
                              onChange={(e) => setField(nt.id, "example", Number(e.currentTarget.value))}
                            >
                              <option value={-1}>— none —</option>
                              <For each={nt.fields}>
                                {(f, i) => <option value={i()}>{f || `field ${i() + 1}`}</option>}
                              </For>
                            </select>
                          </div>
                        </>
                      }
                    >
                      {/* cloze and reversed note types: Anki's card
                          types already define the sides — shown, not
                          re-mapped */}
                      <For each={dirs().length > 1 ? dirs() : [{ ord: 0, name: nt.name, q: [nt.fields[0]], a: [], qfmt: "", afmt: "" }]}>
                        {(d) => (
                          <div class="ai-map">
                            <span class="k">{d.name || `Card ${d.ord + 1}`}</span>
                            <span class="ai-dir">
                              {nt.cloze ? "first deletion becomes the card" : `${d.q[0] ?? "?"} → ${d.a.filter((f) => !d.q.includes(f))[0] ?? "?"}`}
                            </span>
                          </div>
                        )}
                      </For>
                    </Show>
                  );
                }}
              </For>
            </div>
            {/* the samples are the feedback that makes a wrong mapping
                visible before 2,000 cards commit it */}
            <For each={notetypesUsed()}>
              {(nt) => {
                const s = () => samplesFor(col()!, mapping(), nt);
                return (
                  <For each={s()}>
                    {(sample) => (
                      <div class="ai-sample">
                        <span class="k">{sample.label}</span>
                        <span class="v">
                          <b>{sample.front}</b>
                          <span>{sample.back}</span>
                          <Show when={sample.cx}>
                            <span class="x">{sample.cx}</span>
                          </Show>
                        </span>
                      </div>
                    )}
                  </For>
                );
              }}
            </For>
            <p class="ai-note">
              Cards are drilled the way Anki drills them: see the front, reveal the back, rate
              yourself. An example field is kept apart on the card — it never runs into the
              translation. Same word twice across decks? It's kept once.
            </p>
          </section>

          <section class="ai-sec">
            <button type="button" class="ai-cta" disabled={phase() === "importing" || totalCards() === 0} onClick={runImport}>
              {phase() === "importing" ? "Importing…" : totalCards() === 0 ? "Nothing to import" : `Import ${fmt(totalCards())} cards`}
            </button>
          </section>
        </Show>

        <Show when={phase() === "done" && result()}>
          <section class="ai-sec ai-done">
            <div class="ai-done-big">
              {fmt(result()!.added)} cards added
              <Show when={result()!.updated > 0}>
                {" · "}
                {fmt(result()!.updated)} updated
              </Show>
            </div>
            <p class="ai-note">
              {result()!.decks === 1 ? "1 deck" : `${fmt(result()!.decks)} decks`} created
              <Show when={result()!.updated > 0}>
                {" · "}
                {fmt(result()!.updated)} cards got their back corrected (re-import with new
                mapping — schedules untouched)
              </Show>
              <Show when={result()!.skipped > 0}>
                {" · "}
                {fmt(result()!.skipped)} already in your decks — skipped
              </Show>
              . Nothing left this device at any point.
            </p>
            <a class="ai-cta" href="/vocab/drill/">
              Start reviewing
            </a>
            <a class="ai-after" href="/practice/">
              Back to practice
            </a>
          </section>
        </Show>

        <Show when={phase() === "error"}>
          <section class="ai-sec">
            <p class="ai-error">{error()}</p>
            <button type="button" class="ai-cta" onClick={pick}>
              Choose another file
            </button>
          </section>
        </Show>

        <input
          ref={input}
          type="file"
          accept=".apkg,.colpkg,application/zip,application/octet-stream"
          style="display:none"
          onChange={onFile}
        />
      </div>
    </div>
  );
}
