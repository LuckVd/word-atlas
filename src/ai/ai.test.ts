import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizeAi, stripAiSecrets } from "./config";
import { AiError } from "./errors";
import { withKeys } from "./keys";
import { validateEntry } from "./text";

test("AI settings discard malformed keys and back up no provider secrets", () => {
  const ai = sanitizeAi({ text: { key: " text-secret " }, image: { keys: [" image-secret ", "", null], active: 99 }, speech: { engine: "minimax", minimax: { keys: ["speech-secret"] } } });
  assert.deepEqual(ai.image.keys, ["image-secret"]);
  assert.equal(ai.image.active, 0);
  const backup = stripAiSecrets(ai);
  assert.equal(backup.speech.engine, "minimax");
  assert.doesNotMatch(JSON.stringify(backup), /-secret/);
});

test("quota rotates to the next key but an input rejection does not", async () => {
  const tried: string[] = [];
  const switched: number[] = [];
  const call = async (key: string) => {
    tried.push(key);
    if (key === "b") throw new AiError("quota", "quota");
    if (key === "a") throw new AiError("content", "content");
    return "done";
  };
  assert.equal(await withKeys({ keys: ["a", "b", "c"], start: 1, call, onSwitch: (i) => switched.push(i) }), "done");
  assert.deepEqual(tried, ["b", "c"]);
  assert.deepEqual(switched, [2]);
  tried.length = 0;
  await assert.rejects(() => withKeys({ keys: ["a", "b", "c"], call }), (err: unknown) => err instanceof AiError && err.kind === "content");
  assert.deepEqual(tried, ["a"]);
});

test("entry validation rejects missing learning content and preserves bilingual examples", () => {
  assert.throws(() => validateEntry({ senses: [], ex: [] }, "charge"), /缺少中文释义/);
  assert.throws(() => validateEntry({ senses: [{ zh: "收费" }], ex: [] }, "charge"), /缺少例句/);
  const entry = validateEntry({ w: "charge", senses: [{ pos: "v.", zh: "收费", en: "ask for payment" }], ex: [
    { en: "The hotel charged us for overnight parking.", zh: "酒店向我们收取了过夜停车费。" },
    { en: "Some cities charge drivers to park in crowded areas during peak hours.", zh: "一些城市在高峰时段对拥挤区域的停车收费。" },
  ] }, "charge");
  assert.equal(entry.ex.length, 2);
  assert.equal(entry.ex[0].zh, "酒店向我们收取了过夜停车费。");
});
