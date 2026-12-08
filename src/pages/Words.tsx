import { ArrowRight, Check, ChevronDown, Image as ImageIcon, Plus, RefreshCw, Trash2, Volume2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GeneratedEntry } from "../ai/text";
import { AtlasContext, useAtlas, useEntry } from "../atlas/context";
import { mergeLearningAtlas } from "../atlas/merge";
import { go } from "../lib/router";
import { normalize } from "../lib/text";
import { customId } from "../store/custom";
import { buildSession, startSession } from "../store/session";
import { formatInterval, isMastered } from "../store/srs";
import { store, useStore } from "../store/store";
import { EntryView } from "../ui/EntryView";
import { Illustration } from "../ui/Illustration";
import { Sheet } from "../ui/Sheet";
import { toast } from "../ui/Toast";
import { mediaKinds, mediaPending, useWordbook, type MediaKind, type WordbookRecord } from "../wordbook";

const labels = { img: "插画", uk: "英音", us: "美音", ex: "例句朗读" };
const previewStatus = {
  connecting: "正在连接模型…",
  thinking: "正在思考…",
  writing: "正在编写释义和例句…",
};
type Draft = { entry: GeneratedEntry; notes: string };
const warn = (err: unknown) => toast(err instanceof Error ? err.message : String(err), "warn");

export function Words() {
  const atlas = useAtlas();
  const book = useWordbook();
  const learningAtlas = useMemo(() => mergeLearningAtlas(atlas, book.records, book.mediaUrl), [atlas, book.records, book.mediaUrl]);
  const cards = useStore((s) => s.progress.cards);
  const active = useStore((s) => !!s.progress.wordbookSession && !s.progress.wordbookSession.finished);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [generateMedia, setGenerateMedia] = useState(true);
  const [previewStage, setPreviewStage] = useState<keyof typeof previewStatus | null>(null);
  const [busy, setBusy] = useState<"preview" | "save" | null>(null);
  const [word, setWord] = useState("");
  const [notes, setNotes] = useState("");
  const [showNotes, setShowNotes] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const closeDetail = useCallback(() => setDetailId(null), []);
  const [savedCardId, setSavedCardId] = useState<string | null>(null);
  const savedCard = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!savedCardId || !savedCard.current) return;
    savedCard.current.focus({ preventScroll: true });
    savedCard.current.scrollIntoView({ block: "nearest" });
    setSavedCardId(null);
  }, [savedCardId]);
  const now = Date.now();
  const records = book.records.filter(({ id }) => learningAtlas.byId.has(id));
  const due = records.filter(({ id }) => cards[id] && cards[id].due <= now);
  const unseen = records.filter(({ id }) => !cards[id]);
  const detail = records.find(({ id }) => id === detailId);

  const learn = (ids: string[]) => {
    const { progress, settings } = store.get();
    if (!progress.wordbookSession || progress.wordbookSession.finished) {
      const session = buildSession(learningAtlas, progress, settings, { slot: "wordbook", ids, collection: book.records });
      if (!session.steps.length) return;
      startSession("wordbook", session);
    }
    go({ page: "learn", slot: "wordbook" });
  };

  const discardDraft = () => {
    setDraft(null);
    setGenerateMedia(true);
  };

  const clear = () => {
    discardDraft();
    setWord("");
    setNotes("");
    setShowNotes(false);
  };

  const receivePreview = async (w: string, context: string) => {
    setPreviewStage("connecting");
    setBusy("preview");
    try {
      setDraft({ entry: await book.preview(w, context, setPreviewStage), notes: context });
    } catch (err) {
      warn(err);
    } finally {
      setPreviewStage(null);
      setBusy(null);
    }
  };

  const collect = async () => {
    const w = word.trim();
    if (!w || busy || !book.connected) return;
    if (w.length > 40 || !/^[\p{Script=Latin}\p{M}'’\- ]+$/u.test(w)) {
      toast("请输入不超过 40 个字符的英文单词或短语。", "warn");
      return;
    }
    const hit = atlas.words.find(({ word }) => normalize(word) === normalize(w));
    const id = hit?.id ?? customId(w);
    const existing = records.find((r) => r.id === id);
    if (existing) {
      setDetailId(existing.id);
      return;
    }
    if (!hit) return receivePreview(w, notes.trim());
    setBusy("save");
    try {
      const record = await book.save({ id: hit.id, added: Date.now(), notes: notes.trim(), autoGenerate: false, createOnly: true });
      clear();
      setDetailId(record.id);
      toast("已收藏系统词，原卡和学习进度不变。", "ok");
    } catch (err) { warn(err); }
    finally { setBusy(null); }
  };

  const keep = async () => {
    if (!draft || busy) return;
    const { entry, notes } = draft;
    const builtIn = atlas.words.find(({ word }) => normalize(word) === normalize(entry.w));
    const id = builtIn?.id ?? customId(entry.w);
    const added = Date.now();
    setBusy("save");
    try {
      const record = await book.save({ id, notes, added, entry: builtIn ? undefined : { ...entry, id, notes, added }, autoGenerate: !builtIn && generateMedia, createOnly: true });
      clear();
      toast(builtIn ? "已收藏系统词。" : mediaPending(record) ? "已收进采集册，插画和语音正在后台生成。" : "已收进采集册。", "ok");
      setSavedCardId(record.id);
    } catch (err) { warn(err); }
    finally { setBusy(null); }
  };

  return (
    <div className="page wordbook">
      <header className="greet">
        <p className="eyebrow">生词本 · 采集册</p>
        <h1 className="display">路上遇见的词，采下来。</h1>
        {book.connected && <p className="wb-stats">共 <b>{records.length}</b> 词 · 待学 <b>{unseen.length}</b> · 待复习 <b>{due.length}</b></p>}
      </header>
      {book.connected && book.error && <p className="warn-text" role="status">{book.error}</p>}
      {!book.connected ? (
        <section className="panel capture">
          <p role="status">{book.error || "正在加载生词本…"}</p>
          {book.error && <button className="btn btn-ghost" type="button" onClick={book.refresh}><RefreshCw size={16} /> 重试</button>}
        </section>
      ) : <>
        <section className="panel capture">
          <form className="capture-row" onSubmit={(e) => { e.preventDefault(); if (!draft) void collect(); }}>
            <input className="capture-word" lang="en" value={word} onChange={(e) => setWord(e.target.value)} placeholder="今天遇到的新词…" aria-label="新词" maxLength={40} spellCheck={false} autoCapitalize="off" autoComplete="off" disabled={!!draft || !!busy} />
            <button className="capture-btn" disabled={!!draft || !!busy || !word.trim()}>
              {busy === "preview" ? <span className="spinner" /> : <Plus size={18} />} 采集
            </button>
          </form>
          {showNotes ? (
            <textarea className="capture-notes" value={notes} onChange={(e) => setNotes(e.target.value)} disabled={!!draft || !!busy} maxLength={300} rows={2} aria-label="上下文" placeholder="可以贴原句或描述场景（选填）" />
          ) : <button className="link capture-toggle" onClick={() => setShowNotes(true)}><ChevronDown size={15} /> 补充上下文（选填）</button>}
          <p className={previewStage ? "wb-busy" : undefined} role="status">
            {previewStage && previewStatus[previewStage]}
          </p>
          {draft && <div className="wb-preview">
            <EntryView entry={{ ...draft.entry, id: customId(draft.entry.w), m: 0 }} mode="intro" />
            <label className="wb-preview-media">
              <input type="checkbox" checked={generateMedia} onChange={(event) => setGenerateMedia(event.target.checked)} disabled={!!busy} />
              同时生成插画和语音
            </label>
            <div className="wb-preview-actions">
              <button className="btn btn-ghost" onClick={discardDraft} disabled={!!busy}>返回编辑</button>
              <button className="btn btn-ghost" onClick={() => void receivePreview(draft.entry.w, draft.notes)} disabled={!!busy}><RefreshCw size={17} /> 重新生成</button>
              <button className="btn btn-primary" onClick={() => void keep()} disabled={!!busy}><Check size={17} /> 保存</button>
            </div>
          </div>}
        </section>
        {records.length > 0 && <div className="wb-detail-foot">
          <button className="btn btn-primary" onClick={() => learn([...due, ...[...unseen].reverse()].slice(0, 10).map((r) => r.id))} disabled={!active && !due.length && !unseen.length}>
            {active ? "继续生词学习" : "学习与复习生词"} <ArrowRight size={17} />
          </button>
        </div>}
        {!records.length && !draft && <section className="panel wb-empty">
          <Illustration src={null} word="Aa" topic={1} className="wb-empty-art" />
          <h3>采集册还是空的</h3>
          <p>系统已有的词直接收藏；没有的词，先生成释义和例句，保存后马上可以学。</p>
        </section>}
        <ul className="wb-grid">
          {records.map((item) => {
            const ref = learningAtlas.byId.get(item.id)!;
            const card = cards[item.id];
            const pending = mediaPending(item);
            const generating = Object.values(item.media).includes("running");
            const badge = !card ? ["待学", "wb-b-new"] : card.due <= now ? ["待复习", "wb-b-due"] : isMastered(card) ? ["已掌握", "wb-b-done"] : ["学习中", "wb-b-learn"];
            return <li key={item.id}>
              <button type="button" className="wb-card" ref={item.id === savedCardId ? savedCard : undefined} onClick={() => setDetailId(item.id)}>
                <div className="wb-card-art">
                  <Illustration src={learningAtlas.img(ref, "thumb")} word={ref.word} topic={ref.topic} />
                  <span className={`wb-badge ${badge[1]}`}>{badge[0]}</span>
                </div>
                <p className="wb-card-word" lang="en">{ref.word}</p>
                <p className="wb-card-zh">{ref.zh}</p>
                <p className="wb-card-due">{item.entry ? "自建词" : "系统词 · 已收藏"}{card && card.due > now ? ` · ${formatInterval(card.due - now)}后复习` : ""}</p>
                {pending && <span className={`wb-card-media${generating ? " is-running" : ""}`}>
                  {generating ? "媒体生成中" : "媒体排队中"}
                </span>}
              </button>
            </li>;
          })}
        </ul>
        {detail && createPortal(
          <Sheet open onClose={closeDetail} label="生词详情" wide>
            <AtlasContext.Provider value={learningAtlas}>
              <WordDetail key={detail.id} item={detail} active={active} onLearn={() => learn([detail.id])} onRemove={closeDetail} />
            </AtlasContext.Provider>
          </Sheet>,
          document.body,
        )}
      </>}
    </div>
  );
}

function WordDetail({ item, active, onLearn, onRemove }: { item: WordbookRecord; active: boolean; onLearn: () => void; onRemove: () => void }) {
  const book = useWordbook();
  const { entry, error } = useEntry(item.id);
  const [busy, setBusy] = useState<MediaKind | "remove" | null>(null);
  const unfinished = mediaKinds.filter((kind) => item.media[kind] !== "ready");
  const run = async (kind: MediaKind) => {
    setBusy(kind);
    try { await book.retry(item.id, kind); } catch (err) { warn(err); }
    finally { setBusy(null); }
  };
  const remove = async () => {
    if (!confirm(item.entry ? "移除这个自建词和生成媒体？历史学习记录会保留。" : "取消收藏？系统词卡和学习记录不受影响。")) return;
    setBusy("remove");
    try { await book.remove(item.id); onRemove(); }
    catch (err) { warn(err); }
    finally { setBusy(null); }
  };
  return <div className="wb-detail">
    <p className="eyebrow">{item.entry ? "自建词" : "系统词 · 已收藏"}</p>
    {entry ? <EntryView entry={entry} mode="intro" /> : error ? <p className="warn-text">{error}</p> : <span className="spinner" />}
    {item.notes && <p className="wb-entry-notes">遇见它时：{item.notes}</p>}
    {item.entry && unfinished.length > 0 && <div className="wb-media" aria-label="自建词媒体">
      {mediaPending(item) && <p role="status" className="muted">媒体任务在后台处理，可以先学习或关闭详情。</p>}
      {unfinished.map((kind) => {
        const status = item.media[kind];
        const generating = status === "queued" || status === "running";
        return <button key={kind} className={`wb-mbtn ${status === "failed" ? "is-error" : ""}`} onClick={() => void run(kind)} disabled={!!busy || generating}>
          {status === "running" ? <span className="spinner spinner-sm" /> : kind === "img" ? <ImageIcon size={14} /> : <Volume2 size={14} />}
          {labels[kind]} · {status === "failed" ? "重试" : status === "queued" ? "排队中" : status === "running" ? "生成中" : "生成"}
        </button>;
      })}
    </div>}
    <div className="wb-detail-foot">
      <button className="btn btn-primary" onClick={onLearn}>{active ? "继续生词学习" : "学这个词"} <ArrowRight size={17} /></button>
      <button className="btn btn-ghost btn-danger" disabled={!!busy} onClick={() => void remove()}><Trash2 size={17} /> {item.entry ? "移除" : "取消收藏"}</button>
    </div>
  </div>;
}
