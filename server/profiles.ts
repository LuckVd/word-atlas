import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  defaultAi,
  MINIMAX_UK_VOICE_DEFAULT,
  MINIMAX_US_VOICE_DEFAULT,
} from "../src/ai/config";

export const PURPOSES = ["text", "image", "speech"] as const;
export type Purpose = (typeof PURPOSES)[number];
export type ProviderName = "glm" | "ark-plan" | "minimax" | "elevenlabs";

export type ProfileDraft = {
  name: string;
  purpose: Purpose;
  provider: ProviderName;
  model: string;
  keys: string[];
  voiceUk?: string;
  voiceUs?: string;
};

export type Profile = Omit<ProfileDraft, "keys"> & {
  id: string;
  keyCount: number;
};
export type ProfileState = {
  profiles: Profile[];
  active: Record<Purpose, string | null>;
};
type SelectedProfile = ProfileDraft & { id: string; cursor: number };
type Row = {
  id: string;
  name: string;
  purpose: Purpose;
  provider: ProviderName;
  model: string;
  secret_keys: string;
  voice_uk: string | null;
  voice_us: string | null;
  cursor: number;
};

export class ProfileInputError extends Error {}

export function purposeOf(value: unknown): Purpose {
  const purpose = PURPOSES.find((purpose) => value === purpose);
  if (purpose) return purpose;
  throw new ProfileInputError("请选择有效的生成用途。");
}

const identifier = /^[A-Za-z0-9_.:-]{1,120}$/;
const cleanKeys = (values: string[]) => [
  ...new Set(values.map((value) => value.trim()).filter(Boolean)),
];

export function readProfile(data: Record<string, unknown>): ProfileDraft {
  const purpose = purposeOf(data.purpose);
  const provider = data.provider;
  if (!(
    (purpose === "text" && (provider === "glm" || provider === "ark-plan")) ||
    (purpose === "image" && provider === "minimax") ||
    (purpose === "speech" &&
      (provider === "minimax" || provider === "elevenlabs"))
  ))
    throw new ProfileInputError("该供应商不支持此生成用途。");
  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (!name || name.length > 60 || /[\p{Cc}]/u.test(name))
    throw new ProfileInputError("请输入不超过 60 个字符的配置名称。");
  const model = typeof data.model === "string" ? data.model.trim() : "";
  if (!identifier.test(model))
    throw new ProfileInputError("请输入有效的模型 ID。");
  if (
    !Array.isArray(data.keys) ||
    data.keys.length > 20 ||
    !data.keys.every((key): key is string => typeof key === "string")
  )
    throw new ProfileInputError("请输入 1 到 20 个 API Key。");
  const keys = cleanKeys(data.keys);
  if (!keys.length || keys.some((key) => !/^[\x21-\x7E]{1,512}$/.test(key)))
    throw new ProfileInputError("请输入有效的 API Key，一行一个。");
  if (purpose !== "speech" || provider !== "minimax")
    return { name, purpose, provider, model, keys };
  const voice = (value: unknown, fallback: string) => {
    if (value === undefined || (typeof value === "string" && !value.trim()))
      return fallback;
    if (typeof value !== "string" || !identifier.test(value.trim()))
      throw new ProfileInputError("请输入有效的音色 ID。");
    return value.trim();
  };
  return {
    name,
    purpose,
    provider,
    model,
    keys,
    voiceUk: voice(data.voiceUk, MINIMAX_UK_VOICE_DEFAULT),
    voiceUs: voice(data.voiceUs, MINIMAX_US_VOICE_DEFAULT),
  };
}

function voices(row: Row) {
  return {
    ...(row.voice_uk === null ? {} : { voiceUk: row.voice_uk }),
    ...(row.voice_us === null ? {} : { voiceUs: row.voice_us }),
  };
}

export class ProfileStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS wordbook_meta (key TEXT PRIMARY KEY) STRICT",
    );
    this.#transaction(() => {
      const marker = "provider_profiles_ark_plan_v2";
      if (db.prepare("SELECT 1 FROM wordbook_meta WHERE key=?").get(marker))
        return;
      const legacy = db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='provider_profiles'")
        .get();
      if (legacy) {
        // Rebuild both tables together so active selections keep their foreign keys.
        db.exec(`
          ALTER TABLE active_profiles RENAME TO active_profiles_v1;
          ALTER TABLE provider_profiles RENAME TO provider_profiles_v1;
        `);
      }
      db.exec(`
        CREATE TABLE provider_profiles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          purpose TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          secret_keys TEXT NOT NULL,
          voice_uk TEXT,
          voice_us TEXT,
          cursor INTEGER NOT NULL DEFAULT 0,
          UNIQUE (purpose,id),
          CHECK (
            (purpose='text' AND provider IN ('glm','ark-plan')) OR
            (purpose='image' AND provider='minimax') OR
            (purpose='speech' AND provider IN ('minimax','elevenlabs'))
          )
        ) STRICT;
        CREATE TABLE active_profiles (
          purpose TEXT PRIMARY KEY,
          profile_id TEXT NOT NULL,
          FOREIGN KEY (purpose,profile_id) REFERENCES provider_profiles(purpose,id)
        ) STRICT;
      `);
      if (legacy) {
        db.exec(`
          INSERT INTO provider_profiles SELECT * FROM provider_profiles_v1 ORDER BY rowid;
          INSERT INTO active_profiles SELECT * FROM active_profiles_v1;
          DROP TABLE active_profiles_v1;
          DROP TABLE provider_profiles_v1;
        `);
      }
      db.prepare("INSERT INTO wordbook_meta VALUES (?)").run(marker);
    });
  }

  state(): ProfileState {
    const profiles = (
      this.db
        .prepare(
          "SELECT id,name,purpose,provider,model,json_array_length(secret_keys) AS keyCount,voice_uk,voice_us FROM provider_profiles ORDER BY rowid",
        )
        .all() as (Omit<Row, "secret_keys" | "cursor"> & { keyCount: number })[]
    ).map(
      ({
        id,
        name,
        purpose,
        provider,
        model,
        keyCount,
        voice_uk,
        voice_us,
      }) => ({
        id,
        name,
        purpose,
        provider,
        model,
        keyCount,
        ...(voice_uk === null ? {} : { voiceUk: voice_uk }),
        ...(voice_us === null ? {} : { voiceUs: voice_us }),
      }),
    );
    const active: ProfileState["active"] = {
      text: null,
      image: null,
      speech: null,
    };
    for (const row of this.db
      .prepare("SELECT purpose,profile_id FROM active_profiles")
      .all())
      active[row.purpose as Purpose] = row.profile_id as string;
    return { profiles, active };
  }

  create(draft: ProfileDraft): string {
    return this.#transaction(() => this.#insert(draft, 0));
  }

  select(purpose: Purpose, id: string): boolean {
    const result = this.db
      .prepare(
        `
      INSERT INTO active_profiles(purpose,profile_id)
        SELECT purpose,id FROM provider_profiles WHERE purpose=? AND id=?
        ON CONFLICT(purpose) DO UPDATE SET profile_id=excluded.profile_id
    `,
      )
      .run(purpose, id);
    return Boolean(result.changes);
  }

  current(purpose: Purpose): SelectedProfile | undefined {
    const row = this.db
      .prepare(
        `
      SELECT p.* FROM active_profiles a JOIN provider_profiles p ON a.profile_id=p.id WHERE a.purpose=?
    `,
      )
      .get(purpose) as Row | undefined;
    if (!row) return;
    const { id, name, provider, model, secret_keys, cursor } = row;
    return {
      id,
      name,
      purpose,
      provider,
      model,
      keys: JSON.parse(secret_keys) as string[],
      cursor,
      ...voices(row),
    };
  }

  setCursor(id: string, cursor: number) {
    this.db
      .prepare("UPDATE provider_profiles SET cursor=? WHERE id=?")
      .run(cursor, id);
  }

  bootstrap(env: NodeJS.ProcessEnv) {
    this.#transaction(() => {
      const marker = "provider_env_bootstrap_v1";
      if (
        this.db.prepare("SELECT 1 FROM wordbook_meta WHERE key=?").get(marker)
      )
        return;
      const value = (name: string) =>
        env[`WORDBOOK_${name}`]?.trim() || undefined;
      const pool = (name: string) =>
        (value(name) ?? "")
          .split(/[,\r\n]+/)
          .map((key) => key.trim())
          .filter(Boolean);
      const ai = defaultAi();
      const speechPref =
        value("SPEECH_ENGINE") === "minimax" ? "minimax" : "elevenlabs";
      const minimaxKeys = pool("MINIMAX_KEYS");
      const all: { draft: ProfileDraft; legacyCursor?: string }[] = [
        {
          draft: {
            name: "GLM · 服务器配置",
            purpose: "text",
            provider: "glm",
            model: value("TEXT_MODEL") ?? ai.text.model,
            keys: pool("TEXT_KEY"),
          },
        },
        {
          draft: {
            name: "MiniMax · 服务器配置",
            purpose: "image",
            provider: "minimax",
            model: value("IMAGE_MODEL") ?? ai.image.model,
            keys:
              env.WORDBOOK_IMAGE_KEYS === undefined
                ? minimaxKeys
                : pool("IMAGE_KEYS"),
          },
          legacyCursor: "image",
        },
        {
          draft: {
            name: "ElevenLabs · 服务器配置",
            purpose: "speech",
            provider: "elevenlabs",
            model: value("ELEVENLABS_MODEL") ?? ai.speech.elevenlabs.model,
            keys: pool("ELEVENLABS_KEYS"),
          },
          legacyCursor: "speech:elevenlabs",
        },
        {
          draft: {
            name: "MiniMax · 服务器配置",
            purpose: "speech",
            provider: "minimax",
            model: value("MINIMAX_SPEECH_MODEL") ?? ai.speech.minimax.model,
            keys: minimaxKeys,
            voiceUk: value("MINIMAX_VOICE_UK"),
            voiceUs: value("MINIMAX_VOICE_US"),
          },
          legacyCursor: "speech:minimax",
        },
      ];
      const alreadySelectedSpeech = !!this.current("speech");
      for (const { draft, legacyCursor } of all) {
        if (!draft.keys.length) continue;
        const valid = readProfile(draft);
        const priorCursor = legacyCursor
          ? (this.db
              .prepare("SELECT active FROM key_cursor WHERE provider=?")
              .get(legacyCursor)?.active as number | undefined)
          : undefined;
        const cursor = Math.max(
          0,
          valid.keys.indexOf(draft.keys[priorCursor ?? 0]),
        );
        const id = this.#insert(valid, cursor);
        if (
          !alreadySelectedSpeech &&
          valid.purpose === "speech" &&
          valid.provider === speechPref
        )
          this.select("speech", id);
      }
      this.db.prepare("INSERT INTO wordbook_meta VALUES (?)").run(marker);
    });
  }

  #insert(draft: ProfileDraft, cursor: number) {
    const id = randomUUID();
    const { purpose, name, provider, model, keys, voiceUk, voiceUs } = draft;
    this.db
      .prepare(
        `INSERT INTO provider_profiles(id,name,purpose,provider,model,secret_keys,voice_uk,voice_us,cursor) VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        name,
        purpose,
        provider,
        model,
        JSON.stringify(keys),
        voiceUk ?? null,
        voiceUs ?? null,
        cursor,
      );
    this.db
      .prepare(
        "INSERT OR IGNORE INTO active_profiles(purpose,profile_id) VALUES (?,?)",
      )
      .run(purpose, id);
    return id;
  }

  #transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
