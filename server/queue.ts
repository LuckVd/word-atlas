import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { GeneratedEntry, PreviewProgress } from "../src/ai/text";
import type { CustomWord } from "../src/store/custom";
import { KINDS, type Job, type MediaKind, type Storage } from "./storage";

export type Provider = {
  preview(word: string, notes: string, progress?: PreviewProgress): Promise<GeneratedEntry>;
  generate(entry: CustomWord, kind: MediaKind): Promise<Blob>;
};

export function mediaMime(bytes: Buffer, kind: MediaKind): string | undefined {
  if (kind === "img") {
    // Only serve raster formats from the same origin, never SVG or HTML from a provider.
    if (
      bytes.length >= 3 &&
      bytes[0] === 255 &&
      bytes[1] === 216 &&
      bytes[2] === 255
    )
      return "image/jpeg";
    if (
      bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      return "image/png";
    if (
      bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP"
    )
      return "image/webp";
  } else if (
    bytes.toString("ascii", 0, 3) === "ID3" ||
    (bytes.length >= 2 && bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0)
  ) {
    return "audio/mpeg";
  }
}

function limit(kind: MediaKind) {
  return (kind === "img" ? 24 : 8) * 1024 * 1024;
}

export class Queue {
  readonly #active = new Set<MediaKind>();
  #stopped = false;

  constructor(
    readonly storage: Storage,
    readonly provider: Provider,
  ) {}

  start() {
    this.storage.recover();
    this.kick();
  }
  stop() {
    this.#stopped = true;
  }

  kick() {
    for (const kind of KINDS) {
      if (this.#stopped || this.#active.has(kind)) continue;
      this.#active.add(kind);
      void this.#run(kind).catch(() => {
        // No provider diagnostics are logged: upstream responses can contain sensitive data.
        console.error(`Wordbook ${kind} queue could not access storage`);
      });
    }
  }

  async #run(kind: MediaKind) {
    try {
      while (!this.#stopped) {
        const job = this.storage.claim(kind);
        if (!job) break;
        let mime: string | null = null;
        try {
          mime = await this.#generate(job);
        } catch {
          /* Failure is durable and can be retried explicitly. */
        }
        if (!this.#stopped) this.storage.finish(job, mime);
      }
    } finally {
      this.#active.delete(kind);
    }
  }

  async #generate(job: Job): Promise<string | null> {
    const path = this.storage.path(job);
    // The process may have exited after the atomic rename but before updating SQLite.
    if (existsSync(path)) {
      const fd = openSync(path, "r");
      try {
        const bytes = Buffer.alloc(12);
        const size = readSync(fd, bytes);
        const mime = mediaMime(bytes.subarray(0, size), job.kind);
        if (mime && fstatSync(fd).size <= limit(job.kind)) return mime;
      } finally {
        closeSync(fd);
      }
      rmSync(path, { force: true });
    }
    const entry = this.storage.get(job.word_id)?.entry;
    if (!entry) return null;
    const blob = await this.provider.generate(entry, job.kind);
    if (blob.size > limit(job.kind)) return null;
    const bytes = Buffer.from(await blob.arrayBuffer());
    const mime = mediaMime(bytes, job.kind);
    if (!mime || this.#stopped || !this.storage.current(job)) return null;
    mkdirSync(this.storage.assetFolder(job), { recursive: true });
    writeFileSync(path + ".tmp", bytes, { mode: 0o600, flush: true });
    renameSync(path + ".tmp", path);
    return mime;
  }
}
