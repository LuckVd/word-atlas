import { ArrowRight, Check, Lightbulb, RotateCcw, Share2, Volume2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AtlasContext, prefetch, useAtlas, useEntry } from "../atlas/context";
import type { BrowseAtlas, LearningCollectionItem } from "../atlas/merge";
import type { Atlas, Entry, WordRef } from "../atlas/types";
import { play, stopAudio } from "../lib/audio";
import { burst } from "../lib/burst";
import { cue } from "../lib/sound";
import { go } from "../lib/router";
import { gap, normalize } from "../lib/text";
import { answer, advance, buildSession, gradeFor, playableStep, reconcileSession, sessionStats, startSession } from "../store/session";
import { Rating } from "../store/srs";
import { putSession, sessionFor, store, useStore, type ActiveSession, type QuizKind, type SessionSlot, type Step } from "../store/store";
import { EntryView, Highlight } from "../ui/EntryView";
import { Illustration } from "../ui/Illustration";
import { Galaxy } from "../galaxy/Galaxy";
import { AmbiencePicker } from "../ui/Ambience";
import { Ring } from "../ui/Ring";
import { Speak } from "../ui/Speak";
import { shareSession } from "../ui/shareSession";

const destination = (slot: SessionSlot) => slot === "wordbook" ? "words" : "today";

export function Learn({ slot = "today", learningAtlas, browseAtlas, collection }: { slot?: SessionSlot; learningAtlas?: Atlas; browseAtlas: BrowseAtlas; collection?: readonly LearningCollectionItem[] }) {
  const base = useAtlas();
  const atlas = learningAtlas ?? base;
  const progress = useStore((s) => s.progress);
  const session = sessionFor(progress, slot);
  const reconciled = useMemo(() => reconcileSession(atlas, progress, slot), [atlas, progress, slot]);

  useEffect(() => {
    const { progress, settings } = store.get();
    if (sessionFor(progress, slot)) return;
    const s = slot === "today" ? buildSession(atlas, progress, settings, { collection }) : null;
    if (s?.steps.length) startSession(slot, s);
    else go({ page: destination(slot) }, null, true);
  }, [atlas, collection, slot]);

  useEffect(() => {
    if (reconciled !== progress) store.progress((p) => reconcileSession(atlas, p, slot));
  }, [atlas, progress, reconciled, slot]);

  useEffect(() => {
    if (!session || session.finished) return;
    const ids = [...new Set(session.steps.slice(session.index, session.index + 8).map(({ id }) => id))];
    void prefetch(atlas, ids);
  }, [atlas, session]);

  useEffect(() => () => stopAudio(), [slot]);

  if (!session || reconciled !== progress) return <div className="learn learn-loading"><span className="spinner" /></div>;
  return (
    <AtlasContext.Provider value={atlas}>
      {session.finished || session.index >= session.steps.length ? <Summary session={session} slot={slot} browseAtlas={browseAtlas} /> : <Runner key={`${slot}-${session.id}-${session.index}`} session={session} slot={slot} />}
    </AtlasContext.Provider>
  );
}

function Runner({ session, slot }: { session: ActiveSession; slot: SessionSlot }) {
  const atlas = useAtlas();
  const accent = useStore((s) => s.settings.accent);
  // Once shown, a question stays the same while images and audio arrive in the background.
  const [step] = useState(() => session.pending ? session.steps[session.index] : playableStep(atlas, session.steps[session.index], accent, session.started + session.index));
  const total = session.steps.length;
  const exit = () => {
    stopAudio();
    go({ page: destination(slot) });
  };
  return (
    <div className="learn">
      <header className="learn-top">
        <button className="icon-btn" onClick={exit} aria-label="暂停并返回">
          <X size={22} />
        </button>
        <div className="learn-progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={session.index}>
          <span style={{ width: `${(session.index / total) * 100}%` }} />
        </div>
        <span className="learn-count">
          {session.index + 1}
          <small>/{total}</small>
        </span>
        <AmbiencePicker />
      </header>
      <main className="learn-stage" key={`${session.id}-${session.index}`}>
        {step.kind === "intro" ? <Intro step={step} session={session} slot={slot} /> : <Quiz step={step} session={session} slot={slot} />}
      </main>
    </div>
  );
}

function useStepTimer() {
  const t = useRef(performance.now());
  return () => (performance.now() - t.current) / 1000;
}

function Intro({ step, session, slot }: { step: Step; session: ActiveSession; slot: SessionSlot }) {
  const atlas = useAtlas();
  const { entry } = useEntry(step.id);
  const settings = useStore((s) => s.settings);
  const elapsed = useStepTimer();
  const word = entry?.w;
  const audio = entry ? atlas.audio(entry, settings.accent) : null;
  const recordingOnly = step.id.startsWith("cw-");
  useEffect(() => {
    if (word && settings.autoplay) void play(audio, word, settings.accent, 1, recordingOnly);
  }, [word, audio, settings.autoplay, settings.accent, recordingOnly]);
  const next = useCallback(() => {
    stopAudio();
    if (store.get().settings.sfx) void cue("flip");
    advance(elapsed(), slot, { id: session.id, index: session.index });
  }, [elapsed, slot, session.id, session.index]);
  useKeys({ Enter: next, " ": next });
  if (!entry) return <span className="spinner" />;
  return (
    <div className="intro">
      <p className="stage-label">
        <span className="dot dot-new" /> 初次见面{step.id.startsWith("cw-") ? " · 自建词" : ""}
      </p>
      <EntryView entry={entry} mode="intro" />
      <footer className="learn-actions">
        <button className="btn btn-primary btn-xl" onClick={next} autoFocus>
          认识了 <ArrowRight size={20} />
        </button>
        <span className="hint-keys">
          <kbd>Enter</kbd> 继续
        </span>
      </footer>
    </div>
  );
}

const KIND_LABEL: Record<QuizKind, string> = {
  meaning: "它是什么意思？",
  picture: "看图，补全这句话",
  listen: "听，是哪个词？",
  spell: "拼出这个词",
};

function Quiz({ step, session, slot }: { step: Step & { kind: QuizKind }; session: ActiveSession; slot: SessionSlot }) {
  const atlas = useAtlas();
  const ref = atlas.byId.get(step.id)!;
  const { entry } = useEntry(step.id);
  const settings = useStore((s) => s.settings);
  const pending = session.pending;
  const recordingOnly = step.id.startsWith("cw-");
  const audio = entry ? atlas.audio(entry, settings.accent) : null;
  const elapsed = useStepTimer();
  const [hints, setHints] = useState(0);
  const options = useMemo(() => (step.options ?? []).map((id) => atlas.byId.get(id)!).filter(Boolean), [atlas, step.options]);

  const submit = useCallback(
    (value: string, correct: boolean) => {
      if (pending) return;
      const ms = elapsed() * 1000;
      if (correct) {
        const el = document.querySelector<HTMLElement>(step.kind === "spell" ? ".slots" : `[data-option="${value}"]`);
        const r = el?.getBoundingClientRect();
        if (r) burst(r.left + r.width / 2, r.top + r.height / 2);
      }
      if (settings.sfx) void cue(correct ? "correct" : "wrong");
      answer(atlas, step, correct, gradeFor(step.kind, correct, ms, hints > 0), value, slot, { id: session.id, index: session.index });
      if (entry) void play(audio, entry.w, settings.accent, 1, recordingOnly);
    },
    [pending, elapsed, settings, atlas, step, hints, entry, audio, recordingOnly, slot, session.id, session.index],
  );

  const next = useCallback(() => {
    stopAudio();
    advance(elapsed(), slot, { id: session.id, index: session.index });
  }, [elapsed, slot, session.id, session.index]);

  useEffect(() => {
    if (step.kind === "listen" && entry && !pending) void play(audio, entry.w, settings.accent, 1, recordingOnly);
  }, [step.kind, entry, audio, settings.accent, pending, recordingOnly]);

  const keys: Record<string, () => void> = {};
  if (pending) {
    keys.Enter = next;
    keys[" "] = next;
  } else if (step.kind !== "spell") {
    options.forEach((o, i) => (keys[String(i + 1)] = () => submit(o.id, o.id === ref.id)));
  }
  useKeys(keys);

  if (!entry) return <span className="spinner" />;
  const sentence = entry.ex[0] ? gap(entry.ex[0].en, entry.w) : null;

  return (
    <div className={`quiz quiz-${step.kind} ${pending ? (pending.correct ? "is-right" : "is-wrong") : ""}`}>
      <p className="stage-label">
        <span className={`dot ${step.retry ? "dot-retry" : "dot-review"}`} />
        {step.retry ? "再见一面 · " : ""}
        {KIND_LABEL[step.kind]}{step.id.startsWith("cw-") ? " · 自建词" : ""}
      </p>

      <section className="prompt">
        {step.kind === "meaning" && (
          <div className="prompt-word">
            <h2 className="headword" lang="en">
              {entry.w}
            </h2>
            <Speak url={audio} text={entry.w} accent={settings.accent} recordingOnly={recordingOnly} label={<span className="ipa">{settings.accent === "us" ? entry.us || entry.uk : entry.uk || entry.us}</span>} />
          </div>
        )}
        {step.kind === "picture" && (
          <div className="prompt-picture">
            <Illustration src={atlas.img(entry)} word={entry.w} topic={ref.topic} eager />
            <p className="cloze" lang="en">
              {sentence ? (
                <>
                  {sentence.before}
                  <span className="blank">{pending ? sentence.hidden : "　　　"}</span>
                  {sentence.after}
                </>
              ) : (
                entry.senses[0].zh
              )}
            </p>
            {sentence && pending && <p className="cloze-zh">{entry.ex[0].zh}</p>}
          </div>
        )}
        {step.kind === "listen" && (
          <div className="prompt-listen">
            <button className="listen-orb" disabled={recordingOnly && !audio} onClick={() => play(audio, entry.w, settings.accent, 1, recordingOnly)} aria-label="再听一遍">
              <Volume2 size={40} strokeWidth={1.6} />
              <span />
            </button>
            <button className="link" disabled={recordingOnly && !audio} onClick={() => play(audio, entry.w, settings.accent, 0.7, recordingOnly)}>
              慢速再听
            </button>
          </div>
        )}
        {step.kind === "spell" && <SpellPrompt entry={entry} refw={ref} hints={hints} />}
      </section>

      {step.kind === "spell" ? (
        <SpellInput entry={entry} pending={pending} hints={hints} onHint={() => setHints((h) => Math.min(entry.w.length - 1, h + 1))} onSubmit={(v) => submit(v, normalize(v) === normalize(entry.w))} />
      ) : (
        <ul className={`options ${step.kind === "meaning" ? "options-zh" : "options-en"}`}>
          {options.map((o, i) => {
            const isAnswer = o.id === ref.id;
            const chosen = pending?.value === o.id;
            const cls = pending ? (isAnswer ? "is-answer" : chosen ? "is-chosen" : "is-dim") : "";
            return (
              <li key={o.id}>
                <button className={`option ${cls}`} data-option={o.id} onClick={() => submit(o.id, isAnswer)} disabled={!!pending}>
                  <kbd>{i + 1}</kbd>
                  <span lang={step.kind === "meaning" ? "zh" : "en"}>{step.kind === "meaning" ? o.zh : o.word}</span>
                  {pending && isAnswer && <Check size={20} className="option-mark" />}
                  {pending && chosen && !isAnswer && <X size={20} className="option-mark" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {pending && <Feedback entry={entry} refw={ref} correct={pending.correct} onNext={next} />}
    </div>
  );
}

function SpellPrompt({ entry, refw, hints }: { entry: Entry; refw: WordRef; hints: number }) {
  const atlas = useAtlas();
  const accent = useStore((s) => s.settings.accent);
  const sentence = entry.ex[0] ? gap(entry.ex[0].en, entry.w) : null;
  void hints;
  return (
    <div className="prompt-spell">
      <Illustration src={atlas.img(entry)} word={entry.w} topic={refw.topic} eager className="spell-art" />
      <div>
        <p className="spell-zh">
          <span className="pos">{entry.senses[0].pos}</span> {entry.senses[0].zh}
        </p>
        {sentence && (
          <p className="cloze cloze-sm" lang="en">
            {sentence.before}
            <span className="blank">　　　</span>
            {sentence.after}
          </p>
        )}
        <Speak url={atlas.audio(entry, accent)} text={entry.w} accent={accent} size="sm" label="听发音" recordingOnly={entry.id.startsWith("cw-")} />
      </div>
    </div>
  );
}

function SpellInput({ entry, pending, hints, onHint, onSubmit }: { entry: Entry; pending?: { correct: boolean; value: string }; hints: number; onHint: () => void; onSubmit: (v: string) => void }) {
  const [value, setValue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const target = entry.w;
  const prefix = target.slice(0, hints);
  useEffect(() => {
    if (hints && !normalize(value).startsWith(normalize(prefix))) setValue(prefix);
    input.current?.focus();
  }, [hints]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = pending ? pending.value : value;
  return (
    <form
      className="spell"
      onSubmit={(e) => {
        e.preventDefault();
        if (!pending && value.trim()) onSubmit(value);
      }}
    >
      <div className="slots" aria-hidden="true" onClick={() => input.current?.focus()}>
        {Array.from(target).map((ch, i) => {
          const typed = shown[i];
          const ok = typed !== undefined && typed.toLowerCase() === ch.toLowerCase();
          return (
            <span key={i} className={`slot ${ch === " " ? "slot-space" : ""} ${typed !== undefined ? (pending ? (ok ? "is-ok" : "is-bad") : "is-filled") : ""} ${!pending && i === shown.length ? "is-caret" : ""}`}>
              {pending && !pending.correct ? ch : typed ?? ""}
            </span>
          );
        })}
      </div>
      <input
        ref={input}
        className="spell-input"
        value={shown}
        onChange={(e) => !pending && setValue(e.target.value.slice(0, target.length + 6))}
        autoFocus
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="done"
        aria-label={`拼写，${target.length} 个字符`}
        readOnly={!!pending}
      />
      {!pending && (
        <div className="spell-actions">
          <button type="button" className="btn btn-ghost" onClick={onHint} disabled={hints >= target.length - 1}>
            <Lightbulb size={17} /> 提示字母
          </button>
          <button type="submit" className="btn btn-primary" disabled={!value.trim()}>
            确认 <kbd>Enter</kbd>
          </button>
        </div>
      )}
    </form>
  );
}

function Feedback({ entry, refw, correct, onNext }: { entry: Entry; refw: WordRef; correct: boolean; onNext: () => void }) {
  const atlas = useAtlas();
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => btn.current?.focus({ preventScroll: true }), []);
  return (
    <div className={`feedback ${correct ? "is-right" : "is-wrong"}`} role="status">
      <div className="feedback-inner">
        <Illustration src={atlas.img(entry, "thumb")} word={entry.w} topic={refw.topic} className="feedback-art" />
        <div className="feedback-text">
          <p className="feedback-verdict">{correct ? "答对了" : "没关系，记住它"}</p>
          <p className="feedback-word">
            <b lang="en">{entry.w}</b>
            <span className="ipa">{entry.uk || entry.us}</span>
          </p>
          <p className="feedback-zh">
            {entry.senses
              .slice(0, 2)
              .map((s) => `${s.pos} ${s.zh}`)
              .join("　")}
          </p>
          {entry.ex[0] && (
            <p className="feedback-ex" lang="en">
              <Highlight text={entry.ex[0].en} word={entry.w} />
            </p>
          )}
        </div>
        <button ref={btn} className={`btn btn-xl ${correct ? "btn-sage" : "btn-terra"}`} onClick={onNext}>
          继续 <ArrowRight size={20} />
        </button>
      </div>
    </div>
  );
}

function Summary({ session, slot, browseAtlas }: { session: ActiveSession; slot: SessionSlot; browseAtlas: BrowseAtlas }) {
  const atlas = useAtlas();
  useEffect(() => {
    if (store.get().settings.sfx) void cue("complete");
  }, []);
  const stats = sessionStats(session);
  const words = Object.keys(session.graded).map((id) => atlas.byId.get(id)!).filter(Boolean);
  const stars = words.map(({ id }) => id).filter((id) => !browseAtlas.unclassifiedIds.has(id) && !session.practiceIds?.includes(id));
  const newStars = stars.filter((id) => session.newIds.includes(id)).length;
  const wrong = words.filter((w) => session.graded[w.id] === Rating.Again);
  const minutes = Math.max(1, Math.round(((session.finished ?? Date.now()) - session.started) / 60000));
  const done = () => {
    store.progress((p) => putSession(p, slot, null));
    go({ page: destination(slot) });
  };
  const again = () => {
    const { progress, settings } = store.get();
    startSession(slot, buildSession(atlas, progress, settings, { slot, ids: wrong.map((w) => w.id), practiceOnly: true }));
  };
  return (
    <div className="learn summary">
      <div className="summary-card">
        {stars.length > 0 && <div className="summary-sky">
          <AtlasContext.Provider value={browseAtlas}><Galaxy mode="mini" highlight={stars} ignite /></AtlasContext.Provider>
          <p>{newStars ? `本轮点亮了 ${newStars} 颗新星` : `本轮复习了 ${stars.length} 颗星`}</p>
        </div>}
        <p className="eyebrow">这一程结束了</p>
        <h1 className="display">{stats.accuracy >= 90 ? "漂亮的一程。" : stats.accuracy >= 60 ? "稳稳向前。" : "错过的，会再相遇。"}</h1>
        <div className="summary-stats">
          <Ring value={stats.accuracy / 100} size={128} tone={stats.accuracy >= 60 ? "sage" : "terra"}>
            <b>{stats.accuracy}%</b>
            <small>首次正确</small>
          </Ring>
          <dl>
            <div>
              <dt>新词</dt>
              <dd>{session.newIds.length}</dd>
            </div>
            <div>
              <dt>复习</dt>
              <dd>{session.reviewIds.length}</dd>
            </div>
            <div>
              <dt>用时</dt>
              <dd>
                {minutes}
                <small>分钟</small>
              </dd>
            </div>
          </dl>
        </div>
        <ul className="summary-words">
          {words.map((w) => (
            <li key={w.id} className={session.graded[w.id] === Rating.Again ? "is-wrong" : ""}>
              <Illustration src={atlas.img(w, "thumb")} word={w.word} topic={w.topic} />
              <span lang="en">{w.word}</span>
              <small>{w.zh}</small>
            </li>
          ))}
        </ul>
        <p className="summary-note">{stats.total === 0 ? "这轮的词已从另一处学过，或不再可用。" : session.practiceIds?.length ? "自由练习不改变复习日期。正式作答的词已更新复习安排。" : "FSRS 已为每个词排好下次相遇的时间。答错的词，会更早回来。"}</p>
        <div className="summary-actions">
          {wrong.length > 0 && (
            <button className="btn btn-ghost" onClick={again}>
              <RotateCcw size={18} /> 再练 {wrong.length} 个错词
            </button>
          )}
          {stats.total > 0 && <button className="btn btn-ghost" onClick={() => shareSession(atlas, session)}>
            <Share2 size={18} /> 分享成绩卡
          </button>}
          <button className="btn btn-primary btn-xl" onClick={done} ref={(b) => b?.focus({ preventScroll: true })}>
            完成 <ArrowRight size={20} />
          </button>
        </div>
      </div>
    </div>
  );
}

/** Page-level shortcuts that ignore typing in inputs (except Enter, which forms handle). */
export function useKeys(map: Record<string, () => void>) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement;
      const typing = t.tagName === "INPUT" || t.tagName === "TEXTAREA";
      if (typing && !(e.key === "Enter" && (t as HTMLInputElement).readOnly)) return;
      if (t.tagName === "BUTTON" && (e.key === "Enter" || e.key === " ")) return;
      const fn = ref.current[e.key];
      if (fn) {
        e.preventDefault();
        fn();
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);
}
