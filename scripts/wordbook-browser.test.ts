import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import { createServer } from "vite";
import { createApi } from "../server/api";
import { KINDS, Storage } from "../server/storage";
import { ARK_PLAN_MODEL_DEFAULT } from "../src/ai/config";
import { customId } from "../src/store/custom";

const primaryKey = "wordbook-fixture-first.api-key";
const backupKey = "wordbook-fixture-second.api-key";
const word = "sonder";
const assetId = customId(word);
const textOnlyWord = "petrichor";
const textOnlyId = customId(textOnlyWord);
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/slQAAAAASUVORK5CYII=", "base64");

async function addTextProfile(page: Page, name: string, key: string, provider = "glm") {
  await page.getByRole("button", { name: "新增词条和例句模型", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新增词条和例句模型" });
  await dialog.getByRole("combobox").selectOption(provider);
  await dialog.getByLabel("配置名称", { exact: true }).fill(name);
  assert.equal(await dialog.getByLabel("模型", { exact: true }).inputValue(), provider === "ark-plan" ? ARK_PLAN_MODEL_DEFAULT : "glm-5.3-flash");
  await dialog.getByLabel("API Key", { exact: true }).fill(key);
  await dialog.getByRole("button", { name: "保存配置", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

test("browser saves to the wordbook, shows media progress and plays only generated recordings", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wordbook-browser-"));
  const db = new Storage(dir);
  const media = gate();
  const stages = Array.from({ length: 2 }, () => ({ thinking: gate(), writing: gate(), done: gate() }));
  let previewCount = 0;
  const api = createApi({ storage: db, builtin: new Map([["abandon", "abandon"]]), provider: {
    async preview(w, notes, options) {
      const progress = stages[previewCount++];
      assert.equal(notes, w === word ? "On a late-night train." : "");
      if (progress) {
        await progress.thinking.wait;
        options?.onStage?.("thinking");
        await progress.writing.wait;
        options?.onStage?.("writing");
        await progress.done.wait;
      }
      return { w, uk: "/a/", us: "/a/", senses: [{ pos: "n.", zh: "领悟", en: "realisation" }], ex: [
        { en: `I came across ${w} in a book on the train.`, zh: "我在火车上读书时遇到了这个词。" },
        { en: `The author used ${w} to describe a moment that stayed with her.`, zh: "作者用这个词形容一个令她难忘的瞬间。" },
      ], col: [], fam: [], syn: [], ant: [], tip: "", cefr: "B2", topic: "thinking", scene: "Strangers wait on a platform.", flag: "" };
    },
    async generate(_, kind) {
      await media.wait;
      return new Blob([kind === "img" ? image : Uint8Array.of(73, 68, 51, 4, 0, 0, 1, 2)], { type: "application/octet-stream" });
    },
  } });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    api.server.listen(0, "127.0.0.1");
    await once(api.server, "listening");
    const address = api.server.address();
    assert.ok(address && typeof address === "object");
    const target = `http://127.0.0.1:${address.port}`;
    vite = await createServer({ base: "/words/", server: { host: "127.0.0.1", port: 0, watch: null, proxy: { "/words/api/wordbook": { target, rewrite: (url) => url.slice("/words".length) } } } });
    await vite.listen(0);
    const webAddress = vite.httpServer?.address();
    assert.ok(webAddress && typeof webAddress === "object");
    const base = `http://127.0.0.1:${webAddress.port}/words/`;
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE });
    const context = await browser.newContext();
    const page = await context.newPage();
    await context.addInitScript(() => {
      if (!localStorage.getItem("word-atlas:settings")) localStorage.setItem("word-atlas:settings", JSON.stringify({ onboarded: true, splash: false, sfx: false, autoplay: false }));
    });
    await page.goto(`${base}#/me`);
    await page.getByRole("heading", { name: "AI 模型设置" }).waitFor();
    assert.equal(await page.getByLabel("生词本访问令牌").count(), 0);
    assert.equal(await page.getByText("新建词条后自动生成插画和音频", { exact: true }).count(), 0);
    await addTextProfile(page, "文字主用", primaryKey);
    await addTextProfile(page, "文字备用", backupKey, "ark-plan");
    await page.getByRole("button", { name: "新增发音和例句朗读模型", exact: true }).click();
    const speech = page.getByRole("dialog", { name: "新增发音和例句朗读模型" });
    const supplier = speech.getByRole("combobox");
    await supplier.waitFor();
    const supplierValues = await supplier.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value).filter(Boolean));
    assert.deepEqual(supplierValues.slice().sort(), ["elevenlabs", "minimax"]);
    await speech.getByRole("button", { name: "取消", exact: true }).click();
    const response = await page.request.get(`${base}api/wordbook/profiles`);
    assert.equal(response.status(), 200);
    const profilesBody = await response.text();
    assert.doesNotMatch(profilesBody, /wordbook-fixture-(?:first|second)/);
    const profiles = JSON.parse(profilesBody) as { profiles: { name: string; id: string }[]; active: { text: string } };
    const primary = profiles.profiles.find((p) => p.name === "文字主用")?.id;
    const backup = profiles.profiles.find((p) => p.name === "文字备用")?.id;
    assert.ok(primary && backup && primary !== backup);
    const select = page.getByRole("combobox", { name: "词条和例句", exact: true });
    await select.locator(`option[value="${backup}"]`).waitFor({ state: "attached" });
    await Promise.all([page.waitForResponse((r) => r.url().endsWith("/profiles/active") && r.request().method() === "PUT" && r.ok()), select.selectOption(backup)]);
    await page.reload();
    await select.locator("option:checked").filter({ hasText: "文字备用" }).waitFor({ state: "attached" });
    await page.goto(`${base}#/words`);
    await page.getByRole("textbox", { name: "新词", exact: true }).fill("abandon");
    await page.getByRole("button", { name: "采集", exact: true }).click();
    await page.getByText("系统词 · 已收藏", { exact: true }).first().waitFor();
    assert.equal(previewCount, 0);
    assert.equal(db.get("abandon")?.id, "abandon");
    await page.keyboard.press("Escape");
    await page.getByRole("textbox", { name: "新词", exact: true }).fill(word);
    await page.getByRole("button", { name: "补充上下文" }).click();
    await page.getByRole("textbox", { name: "上下文", exact: true }).fill("On a late-night train.");
    const mediaOptIn = () => page.getByRole("checkbox", { name: "同时生成插画和语音", exact: true });
    const observeStages = async (index: number) => {
      await page.getByRole("status").filter({ hasText: "正在连接模型…" }).waitFor({ timeout: 5_000 });
      stages[index].thinking.release();
      await page.getByRole("status").filter({ hasText: "正在思考…" }).waitFor({ timeout: 5_000 });
      stages[index].writing.release();
      await page.getByRole("status").filter({ hasText: "正在编写释义和例句…" }).waitFor({ timeout: 5_000 });
      stages[index].done.release();
      await page.getByRole("status").filter({ hasText: "正在编写释义和例句…" }).waitFor({ state: "hidden" });
    };
    await page.getByRole("button", { name: "采集", exact: true }).click();
    await observeStages(0);
    assert.equal(await mediaOptIn().isChecked(), true);
    assert.equal(await page.locator(".wb-preview .speak").count(), 0, "no device voice is offered in the text preview");
    assert.ok((await page.locator(".wb-preview-media").boundingBox())!.height >= 44);
    assert.equal(db.get(assetId), undefined, "a preview does not save the entry or start media");
    await page.getByRole("button", { name: "重新生成", exact: true }).click();
    await observeStages(1);
    assert.equal(await mediaOptIn().isChecked(), true);
    assert.equal(await page.getByRole("button", { name: "保存并开始学" }).count(), 0);
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByText("已收进采集册，插画和语音正在后台生成。", { exact: true }).waitFor({ timeout: 3_000 });
    const card = page.locator(".wb-card").filter({ hasText: word });
    const pending = card.getByText("媒体生成中", { exact: true });
    await pending.waitFor({ timeout: 6_000 });
    assert.notEqual(await pending.evaluate((node) => getComputedStyle(node, "::before").animationName), "none");
    assert.equal(previewCount, 2);
    assert.equal(db.job(assetId, "img")?.status, "running");
    assert.match(page.url(), /#\/words$/);
    await page.setViewportSize({ width: 390, height: 760 });
    await card.click();
    const detail = page.getByRole("dialog", { name: "生词详情" });
    const close = detail.getByRole("button", { name: "关闭", exact: true });
    await close.waitFor();
    const closeRect = await close.boundingBox();
    assert.ok(closeRect && closeRect.y >= 0 && closeRect.y + closeRect.height < 760, "dialog top is inside the viewport even after scrolling the list");
    assert.equal(await detail.evaluate((node) => node.scrollTop), 0);
    assert.equal(await detail.locator(".speak").count(), 0);
    media.release();
    const uk = detail.getByRole("button", { name: `朗读英音 ${word}`, exact: true });
    await uk.waitFor({ timeout: 8_000 });
    await detail.getByRole("button", { name: `朗读美音 ${word}`, exact: true }).waitFor();
    assert.equal(await detail.locator(".ex-speak").count(), 1);
    assert.equal(await detail.getByRole("button", { name: "英音", exact: true }).count(), 0, "no duplicate playback control at the bottom");
    await page.waitForFunction((id) => [...document.images].some((img) => img.src.endsWith(`/${id}/media/img`) && img.complete && img.naturalWidth > 0), assetId);
    await pending.waitFor({ state: "hidden" });
    const recorded = await page.evaluateHandle(() => {
      const calls = { urls: [] as string[], device: 0 };
      HTMLMediaElement.prototype.play = function () {
        calls.urls.push(this.src);
        return Promise.reject(new Error("simulated recording error"));
      };
      speechSynthesis.speak = () => { calls.device++; };
      return calls;
    });
    await uk.click();
    await page.getByText("录音暂时无法播放，请稍后重试。", { exact: true }).waitFor();
    const played = await recorded.jsonValue();
    assert.ok(played.urls.some((url) => url.endsWith(`/${assetId}/media/uk`)));
    assert.equal(played.device, 0, "a failed recording never falls back to mechanical speech");
    await detail.getByRole("button", { name: "学这个词", exact: true }).click();
    await page.getByText("初次见面 · 自建词", { exact: false }).waitFor();
    await page.getByRole("button", { name: "认识了" }).click();
    await page.locator(`[data-option="${assetId}"]`).click();
    await page.getByRole("button", { name: "暂停并返回" }).click();
    await page.getByText("学习中", { exact: true }).first().waitFor();
    await page.getByRole("textbox", { name: "新词", exact: true }).fill(textOnlyWord);
    await page.getByRole("button", { name: "采集", exact: true }).click();
    await mediaOptIn().waitFor();
    assert.equal(await mediaOptIn().isChecked(), true);
    await mediaOptIn().uncheck();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.locator(".wb-card").filter({ hasText: textOnlyWord }).click();
    await detail.getByRole("button", { name: "插画 · 生成", exact: true }).waitFor();
    assert.equal(await detail.locator(".speak").count(), 0);
    assert.equal(db.get(textOnlyId)?.entry?.w, textOnlyWord);
    assert.ok(KINDS.every((kind) => !db.job(textOnlyId, kind)), "text-only saves create no media jobs");
    assert.equal(previewCount, 3);
    await page.goto(`${base}#/`);
    await page.getByText("今日答题", { exact: true }).waitFor();
    assert.equal(await page.locator(".streak-body b").textContent(), "1");
  } finally {
    media.release();
    for (const stage of stages) {
      stage.thinking.release();
      stage.writing.release();
      stage.done.release();
    }
    await browser?.close();
    await vite?.close();
    api.stop();
    await new Promise<void>((resolve) => { api.server.close(() => resolve()); api.server.closeAllConnections(); });
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
