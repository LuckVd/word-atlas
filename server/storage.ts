import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CustomWord } from "../src/store/custom";
import { ProfileStore } from "./profiles";

export const KINDS = ["img", "uk", "us", "ex"] as const;
export type MediaKind = (typeof KINDS)[number];
export type MediaStatus = "queued" | "running" | "ready" | "failed";
export type Collection = {
  id: string;
  added: number;
  notes: string;
  entry?: CustomWord;
};
export type CollectionRecord = Collection & {
  media: Partial<Record<MediaKind, MediaStatus>>;
};
export type Job = {
  job_id: string;
  word_id: string;
  kind: MediaKind;
  status: MediaStatus;
  mime: string | null;
};
type Row = { id: string; added: number; notes: string; entry: string | null };

export function mediaInput(entry: CustomWord, kind: MediaKind) {
  if (kind === "img") return entry.scene;
  if (kind === "ex") return entry.ex[0]?.en;
  return entry.w;
}

export class Storage {
  readonly #db: DatabaseSync;
  readonly profiles: ProfileStore;

  constructor(readonly dir: string) {
    mkdirSync(join(dir, "media"), { recursive: true, mode: 0o700 });
    const path = join(dir, "wordbook.sqlite");
    const fd = openSync(path, "a", 0o600);
    try {
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS words (
        id TEXT PRIMARY KEY,
        added INTEGER NOT NULL,
        notes TEXT NOT NULL,
        entry TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS media_jobs (
        job_id TEXT NOT NULL UNIQUE,
        word_id TEXT NOT NULL REFERENCES words(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('img','uk','us','ex')),
        status TEXT NOT NULL CHECK(status IN ('queued','running','ready','failed')),
        mime TEXT,
        PRIMARY KEY (word_id, kind)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS queue ON media_jobs(status, kind);
      CREATE TABLE IF NOT EXISTS key_cursor (provider TEXT PRIMARY KEY, active INTEGER NOT NULL) STRICT;
    `);
    this.profiles = new ProfileStore(this.#db);
  }

  close() {
    this.#db.close();
  }

  #read(row: Row): Collection {
    return {
      id: row.id,
      added: row.added,
      notes: row.notes,
      ...(row.entry ? { entry: JSON.parse(row.entry) as CustomWord } : {}),
    };
  }

  get(id: string): Collection | undefined {
    const row = this.#db.prepare("SELECT * FROM words WHERE id=?").get(id) as
      Row | undefined;
    return row && this.#read(row);
  }

  record(collection: Collection): CollectionRecord {
    const media: CollectionRecord["media"] = {};
    for (const job of this.#jobs(collection.id)) media[job.kind] = job.status;
    return { ...collection, media };
  }

  list(): CollectionRecord[] {
    const rows = this.#db
      .prepare("SELECT * FROM words ORDER BY added DESC, id")
      .all() as Row[];
    const jobs = this.#db
      .prepare("SELECT word_id,kind,status FROM media_jobs")
      .all() as Job[];
    const byId = new Map<string, CollectionRecord["media"]>();
    for (const job of jobs) {
      let status = byId.get(job.word_id);
      if (!status) byId.set(job.word_id, (status = {}));
      status[job.kind] = job.status;
    }
    return rows.map((row) => ({
      ...this.#read(row),
      media: byId.get(row.id) ?? {},
    }));
  }

  #jobs(id: string): Job[] {
    return this.#db
      .prepare("SELECT * FROM media_jobs WHERE word_id=?")
      .all(id) as Job[];
  }

  #transaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #enqueue(id: string, kind: MediaKind) {
    this.#db
      .prepare(
        "INSERT OR IGNORE INTO media_jobs (job_id,word_id,kind,status) VALUES (?,?,?,'queued')",
      )
      .run(randomUUID(), id, kind);
  }

  save(
    collection: Collection,
    autoGenerate: boolean,
    createOnly: boolean,
  ): CollectionRecord {
    const displaced: Job[] = [];
    const record = this.#transaction(() => {
      const old = this.get(collection.id);
      if (old && createOnly) return this.record(old);
      const added = old?.added ?? collection.added;
      const entry = collection.entry && { ...collection.entry, added };
      this.#db
        .prepare(
          `INSERT INTO words VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET notes=excluded.notes, entry=excluded.entry`,
        )
        .run(
          collection.id,
          added,
          collection.notes,
          entry ? JSON.stringify(entry) : null,
        );
      if (old?.entry && collection.entry) {
        for (const job of this.#jobs(collection.id)) {
          if (
            mediaInput(old.entry, job.kind) !==
            mediaInput(collection.entry, job.kind)
          ) {
            this.#db
              .prepare("DELETE FROM media_jobs WHERE job_id=?")
              .run(job.job_id);
            displaced.push(job);
          }
        }
      }
      if (collection.entry && autoGenerate) {
        for (const kind of KINDS)
          if (mediaInput(collection.entry, kind))
            this.#enqueue(collection.id, kind);
      }
      return this.record(this.get(collection.id)!);
    });
    this.#removeAssets(displaced);
    return record;
  }

  delete(id: string) {
    const jobs = this.#transaction(() => {
      const pending = this.#jobs(id);
      this.#db.prepare("DELETE FROM words WHERE id=?").run(id);
      return pending;
    });
    this.#removeAssets(jobs);
  }

  retry(collection: Collection, kinds: MediaKind[]): CollectionRecord {
    const entry = collection.entry;
    if (!entry) return this.record(collection);
    return this.#transaction(() => {
      for (const kind of kinds) {
        if (!mediaInput(entry, kind)) continue;
        this.#enqueue(collection.id, kind);
        const asset = this.job(collection.id, kind)!;
        if (asset.status === "ready" && !existsSync(this.path(asset))) {
          this.#db
            .prepare(
              "UPDATE media_jobs SET status='queued', mime=NULL WHERE job_id=?",
            )
            .run(asset.job_id);
        } else {
          this.#db
            .prepare(
              "UPDATE media_jobs SET status='queued', mime=NULL WHERE job_id=? AND status='failed'",
            )
            .run(asset.job_id);
        }
      }
      return this.record(collection);
    });
  }

  recover() {
    this.#db
      .prepare("UPDATE media_jobs SET status='queued' WHERE status='running'")
      .run();
  }

  claim(kind: MediaKind): Job | undefined {
    return this.#db
      .prepare(
        `
      UPDATE media_jobs SET status='running' WHERE rowid=(
        SELECT rowid FROM media_jobs WHERE kind=? AND status='queued' ORDER BY rowid LIMIT 1
      ) RETURNING *
    `,
      )
      .get(kind) as Job | undefined;
  }

  current(job: Job) {
    return this.job(job.word_id, job.kind)?.job_id === job.job_id;
  }

  finish(job: Job, mime: string | null) {
    this.#db
      .prepare(
        "UPDATE media_jobs SET status=?, mime=? WHERE job_id=? AND status='running'",
      )
      .run(mime ? "ready" : "failed", mime, job.job_id);
  }

  job(id: string, kind: MediaKind): Job | undefined {
    return this.#db
      .prepare("SELECT * FROM media_jobs WHERE word_id=? AND kind=?")
      .get(id, kind) as Job | undefined;
  }

  path(job: Job) {
    return join(this.dir, "media", job.job_id.slice(0, 2), job.job_id);
  }

  #removeAssets(jobs: Job[]) {
    for (const job of jobs) {
      for (const suffix of ["", ".tmp"]) {
        try {
          rmSync(this.path(job) + suffix, { force: true });
        } catch {
          /* The database no longer references this asset. */
        }
      }
    }
  }

  assetFolder(job: Job) {
    return dirname(this.path(job));
  }

  cursor(provider: string) {
    return (
      (this.#db
        .prepare("SELECT active FROM key_cursor WHERE provider=?")
        .get(provider)?.active as number | undefined) ?? 0
    );
  }

  setCursor(provider: string, active: number) {
    this.#db
      .prepare(
        "INSERT INTO key_cursor VALUES (?,?) ON CONFLICT(provider) DO UPDATE SET active=excluded.active",
      )
      .run(provider, active);
  }
}
