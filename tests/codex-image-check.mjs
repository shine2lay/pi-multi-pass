// mine/codex-image (Ops #1092): generate_codex_image sends ONE request to the pinned ChatGPT
// sign-in image endpoint and saves the image inside the chat folder. Security checks C1-C8
// (rm-40fbea49). Fake fetch only: the real one throws if anything forgets to inject it.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as img from "../extensions/mine/codex-image.ts";

globalThis.fetch = () => { throw new Error("real fetch must never run in this check"); };
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const ACCOUNT = "acct-fake-0000-1111";
const jwt = (claims) => `${b64url({ alg: "none" })}.${b64url(claims)}.fakesignature`;
const TOKEN = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: ACCOUNT } });
const REFRESHED = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: ACCOUNT }, n: 2 });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);
// Shape of the real reply (openai/codex codex-api images.rs test fixture), bytes faked.
const reply = (bytes, extra = {}) => ({ created: 1778832973, background: "opaque", data: [{ b64_json: bytes.toString("base64") }],
  output_format: "png", quality: "medium", size: "1024x1536", usage: { input_tokens: 1474, output_tokens: 6240 }, ...extra });
const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

function world({ type = "oauth", tokens = [TOKEN, REFRESHED], responses = [] } = {}) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "codex-image-")));
  const calls = [], tokenCalls = [];
  const queue = [...responses];
  const host = {
    userAgent: "pi/1.5.2 (linux; node/v22.0.0; x64)",
    auth: {
      credentialType: () => type,
      token: async (force) => { tokenCalls.push(force); return force ? tokens[1] : tokens[0]; },
    },
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      const next = queue.shift();
      if (!next) throw new Error("unexpected extra request");
      return typeof next === "function" ? next(url, init) : next;
    },
  };
  return { cwd, calls, tokenCalls, host };
}
const run = (w, params, extra = {}) => img.generateCodexImage({ prompt: "a red fox", ...params }, { cwd: w.cwd, ...w.host, ...extra });
async function refused(promise, pattern, message) {
  await assert.rejects(promise, (error) => { assert.match(String(error.message), pattern, message); return true; });
}

// C2: the endpoint is one exact HTTPS constant; nothing else can be dispatched to.
assert.equal(img.CODEX_IMAGE_ENDPOINT, "https://chatgpt.com/backend-api/codex/images/generations");
const moduleSource = fs.readFileSync(path.join(root, "extensions/mine/codex-image.ts"), "utf8");
assert.doesNotMatch(moduleSource, /api\.openai\.com\/v1|process\.env|auth\.json/, "no API host, env override or auth.json read");
assert.doesNotMatch(moduleSource, /from\s+["'](?!node:|\.\/)/, "0 external deps, 0 pi imports");
assert.ok(moduleSource.split("\n").length <= 350, "codex-image.ts stays <= 350 lines");

// Success: headers, body, redirect fence, default folder 0700, metadata-only result (C1, C2, C4, C6).
{
  const w = world({ responses: [ok(reply(PNG, { model: "gpt-image-2" }))] });
  const result = await run(w, { size: "1024x1536", quality: "medium" });
  assert.equal(w.calls.length, 1);
  const [{ url, init }] = w.calls;
  assert.equal(url, img.CODEX_IMAGE_ENDPOINT);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error", "a 3xx can never carry the Bearer token elsewhere");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
  assert.equal(headers.get("chatgpt-account-id"), ACCOUNT);
  assert.equal(headers.get("originator"), "pi");
  assert.equal(headers.get("user-agent"), w.host.userAgent);
  assert.ok(init.signal instanceof AbortSignal, "request carries the timeout/caller signal");
  assert.deepEqual(JSON.parse(init.body), { prompt: "a red fox", model: "gpt-image-2", size: "1024x1536", quality: "medium" });
  assert.deepEqual(w.tokenCalls, [false]);
  const dir = path.join(w.cwd, ".pi", "generated-images");
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(path.dirname(result.savedPath), dir);
  assert.match(path.basename(result.savedPath), /^codex-image-.+\.png$/);
  assert.deepEqual(fs.readFileSync(result.savedPath), PNG);
  assert.equal(result.byteCount, PNG.length);
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.requestedModel, "gpt-image-2");
  assert.equal(result.reportedModel, "gpt-image-2");
  assert.equal(result.size, "1024x1536");
  const shown = JSON.stringify(result);
  assert.doesNotMatch(shown, new RegExp(`${PNG.toString("base64").slice(0, 16)}|b64_json|${ACCOUNT}|eyJ`), "C6: no image bytes, raw JSON or ids");
  assert.match(img.formatCodexImageText(result), /^Saved image to \.pi\/generated-images\/codex-image-.+\.png \(\d+ bytes, image\/png/);
  // Same stamp twice into one folder: a new name, never an overwrite.
  const again = world({ responses: [ok(reply(PNG))] });
  const stamp = () => 1789816415000;
  const first = await run(again, {}, { now: stamp });
  again.host.fetch = async () => ok(reply(PNG));
  const second = await run(again, {}, { now: stamp });
  assert.notEqual(first.savedPath, second.savedPath);
  assert.match(second.savedPath, /-2\.png$/);
}

// Options pass through; auto values are left out like the official client; model choice.
{
  const w = world({ responses: [ok(reply(WEBP, { output_format: "webp" }))] });
  const result = await run(w, { model: "gpt-image-2.6-sunburst", background: "transparent", outputFormat: "webp", path: "art/logo" });
  assert.deepEqual(JSON.parse(w.calls[0].init.body), { prompt: "a red fox", model: "gpt-image-2.6-sunburst", background: "transparent", output_format: "webp" });
  assert.equal(result.mimeType, "image/webp");
  assert.equal(path.dirname(result.savedPath), path.join(w.cwd, "art", "logo"));
  assert.match(result.savedPath, /\.webp$/);
  assert.equal(result.reportedModel, undefined, "no model field in the reply: none invented");
  const named = world({ responses: [ok(reply(JPEG))] });
  const file = await run(named, { path: "shots/hero.jpg", outputFormat: "jpeg" });
  assert.equal(file.savedPath, path.join(named.cwd, "shots", "hero.jpg"));
  assert.equal(file.mimeType, "image/jpeg");
}

// Refusals before any request: argument checks.
for (const [params, pattern] of [
  [{ background: "transparent", outputFormat: "jpeg" }, /transparent.*jpeg|jpeg.*transparent/i],
  [{ prompt: "x".repeat(32001) }, /32,?000/],
  [{ prompt: "  " }, /prompt/i],
  [{ model: "dall-e-3" }, /model/i],
  [{ size: "4096x4096" }, /size/i],
  [{ quality: "ultra" }, /quality/i],
  [{ outputFormat: "gif" }, /outputFormat/i],
]) {
  const w = world({ responses: [ok(reply(PNG))] });
  await refused(run(w, params), pattern);
  assert.equal(w.calls.length, 0, `refused before network: ${JSON.stringify(params).slice(0, 60)}`);
}

// C3: only the ChatGPT OAuth sign-in; api_key and a token without an account id are refused before network.
for (const type of ["api_key", null, "oauth-ish"]) { // null = no stored credential (undefined would take the oauth default)
  const w = world({ type, responses: [ok(reply(PNG))] });
  await refused(run(w, {}), /ChatGPT sign-in|OAuth/i);
  assert.equal(w.calls.length, 0);
  assert.deepEqual(w.tokenCalls, [], "no token is even fetched for a non-OAuth credential");
}
{
  const w = world({ tokens: [jwt({ sub: "x" }), jwt({ sub: "x" })], responses: [ok(reply(PNG))] });
  await refused(run(w, {}), /account id/i);
  assert.equal(w.calls.length, 0);
  const keyLike = world({ tokens: ["sk-proj-notajwt", "sk-proj-notajwt"], responses: [ok(reply(PNG))] });
  await refused(run(keyLike, {}), /account id/i);
  assert.equal(keyLike.calls.length, 0);
  const none = world({ tokens: [undefined, undefined], responses: [ok(reply(PNG))] });
  await refused(run(none, {}), /not signed in|sign in/i);
  assert.equal(none.calls.length, 0);
}

// C4: path fence: traversal, absolute outside, symlinked parent, existing file, planted symlink at the name.
{
  const outside = fs.mkdtempSync(path.join(tmpdir(), "codex-image-outside-"));
  for (const requested of ["../escape.png", "/etc/escape.png", path.join(outside, "x.png"), "a/../../escape"]) {
    const w = world({ responses: [ok(reply(PNG))] });
    await refused(run(w, { path: requested }), /inside/i);
    assert.equal(w.calls.length, 0, `refused before network: ${requested}`);
  }
  const w = world({ responses: [ok(reply(PNG))] });
  fs.symlinkSync(outside, path.join(w.cwd, "out"));
  await refused(run(w, { path: "out/x.png" }), /inside/i);
  await refused(run(w, { path: "out/deeper/dir" }), /inside/i);
  assert.equal(w.calls.length, 0);
  assert.deepEqual(fs.readdirSync(outside), [], "nothing created outside the chat folder");
  fs.writeFileSync(path.join(w.cwd, "keep.png"), "original");
  await refused(run(w, { path: "keep.png" }), /exists/i);
  assert.equal(w.calls.length, 0);
  assert.equal(fs.readFileSync(path.join(w.cwd, "keep.png"), "utf8"), "original");
  // A symlink planted at the final name while the request runs is not followed (wx / O_EXCL).
  const raced = world({ responses: [() => { fs.symlinkSync(path.join(outside, "victim.png"), path.join(raced.cwd, "race.png")); return ok(reply(PNG)); }] });
  await refused(run(raced, { path: "race.png" }), /exists/i);
  assert.equal(fs.existsSync(path.join(outside, "victim.png")), false, "planted symlink never followed");
}

// 401: one forced refresh through pi's lock, then one more request; never more.
{
  const w = world({ responses: [new Response("expired", { status: 401 }), ok(reply(PNG))] });
  await run(w, {});
  assert.deepEqual(w.tokenCalls, [false, true]);
  assert.equal(w.calls.length, 2);
  assert.equal(new Headers(w.calls[1].init.headers).get("authorization"), `Bearer ${REFRESHED}`);
  const twice = world({ responses: [new Response("no", { status: 401 }), new Response("no", { status: 401 })] });
  await refused(run(twice, {}), /401/);
  assert.equal(twice.calls.length, 2);
  assert.deepEqual(twice.tokenCalls, [false, true]);
}

// C5: no retry once dispatched (5xx, network error, redirect error, timeout) - a retry could draw quota twice.
for (const response of [new Response("bad gateway", { status: 502 }), new Response("", { status: 429 })]) {
  const w = world({ responses: [response, ok(reply(PNG))] });
  await refused(run(w, {}), /HTTP (502|429)/);
  assert.equal(w.calls.length, 1);
}
{
  const w = world({ responses: [() => { throw new TypeError("fetch failed: unexpected redirect"); }, ok(reply(PNG))] });
  await refused(run(w, {}), /redirect|not retried/i);
  assert.equal(w.calls.length, 1, "redirect error makes no second request");
  const slow = world({ responses: [(_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }); }), ok(reply(PNG))] });
  await refused(run(slow, {}, { timeoutMs: 30 }), /timed out/i);
  assert.equal(slow.calls.length, 1);
  assert.equal(img.CODEX_IMAGE_TIMEOUT_MS, 180_000);
  const caller = new AbortController(); caller.abort();
  const cancelled = world({ responses: [ok(reply(PNG))] });
  await refused(run(cancelled, {}, { signal: caller.signal }), /cancel/i);
  assert.equal(cancelled.calls.length, 0);
}

// C5: oversize reply aborted mid-stream, not buffered whole first.
{
  const chunk = new Uint8Array(1024 * 1024).fill(0x41);
  let pulled = 0, cancelled = false;
  const endless = new ReadableStream({ pull(controller) { pulled++; controller.enqueue(chunk); }, cancel() { cancelled = true; } });
  const w = world({ responses: [new Response(endless, { status: 200 })] });
  await refused(run(w, {}), /too large|MiB/i);
  assert.ok(pulled <= 50, `stopped near the 48 MiB cap, pulled ${pulled} MiB`);
  assert.ok(cancelled, "stream cancelled");
  let errorPulled = 0;
  const endlessError = new ReadableStream({ pull(controller) { errorPulled++; controller.enqueue(chunk); } });
  const e = world({ responses: [new Response(endlessError, { status: 500 })] });
  await refused(run(e, {}), /HTTP 500/);
  assert.ok(errorPulled <= 2, "error body read stops at 4 KiB");
  assert.equal(img.MAX_IMAGE_BYTES, 32 * 1024 * 1024);
  assert.equal(img.MAX_REPLY_BYTES, 48 * 1024 * 1024);
}

// C1: error text is status + scrubbed body, <= 4 KiB; no token, JWT, Bearer, account id or long base64url run.
{
  const leak = `{"error":"bad","echo":"Bearer ${TOKEN}","acct":"${ACCOUNT}","jwt":"${REFRESHED}",`
    + `"blob":"QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo_-abc","pad":"${"x ".repeat(4000)}"}`;
  const w = world({ responses: [new Response(leak, { status: 400 })] });
  await assert.rejects(run(w, {}), (error) => {
    const text = String(error.message);
    assert.match(text, /HTTP 400/);
    for (const secret of [TOKEN, REFRESHED, ACCOUNT, "Bearer ey", "eyJ", "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo"]) {
      assert.ok(!text.includes(secret), `scrubbed: ${secret.slice(0, 12)}`);
    }
    assert.ok(Buffer.byteLength(text) <= 4096 + 200, `bounded (${Buffer.byteLength(text)} bytes)`);
    return true;
  });
  assert.equal(img.scrubSecrets(`token ${TOKEN} and ${ACCOUNT}`, [TOKEN, ACCOUNT]).includes(ACCOUNT), false);
}

// Magic bytes: anything but PNG / WebP / JPEG is refused and nothing is written.
{
  for (const bytes of [Buffer.from("GIF89a-not-allowed-here"), Buffer.from("<html>login</html>")]) {
    const w = world({ responses: [ok(reply(bytes))] });
    await refused(run(w, {}), /not a PNG|image format/i);
    assert.equal(fs.existsSync(path.join(w.cwd, ".pi", "generated-images")) ? fs.readdirSync(path.join(w.cwd, ".pi", "generated-images")).length : 0, 0);
  }
  for (const body of [{ data: [] }, { data: [{}] }, "not json"]) {
    const w = world({ responses: [new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 })] });
    await refused(run(w, {}), /no image|not JSON/i);
  }
  assert.equal(img.detectImageMime(PNG), "image/png");
  assert.equal(img.detectImageMime(JPEG), "image/jpeg");
  assert.equal(img.detectImageMime(WEBP), "image/webp");
  assert.equal(img.detectImageMime(Buffer.from("RIFF0000AVI ")), undefined);
}

// Tool wiring: parameters schema, metadata-only content (C6), quota attached; multi-sub registers it.
{
  const Type = { Object: (properties) => ({ type: "object", properties }), Optional: (schema) => ({ ...schema, optional: true }),
    String: (options) => ({ type: "string", ...options }) };
  const w = world({ responses: [ok(reply(PNG))] });
  const tool = img.codexImageTool(Type, () => ({ ...w.host, quota: async () => ({ provider: "openai-codex", status: "available", windows: [{ name: "7d", usedPercent: 3 }] }) }));
  assert.equal(tool.name, "generate_codex_image");
  assert.deepEqual(tool.parameters.properties.model.enum, ["gpt-image-2", "gpt-image-2.6-sunburst", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare"]);
  assert.deepEqual(tool.parameters.properties.size.enum, ["auto", "1024x1024", "1536x1024", "1024x1536"]);
  assert.equal(tool.parameters.properties.prompt.maxLength, 32000);
  const out = await tool.execute("call-1", { prompt: "a red fox" }, undefined, undefined, { cwd: w.cwd });
  assert.deepEqual(out.content.map((c) => c.type), ["text"], "C6: text only, never an image block");
  assert.match(out.content[0].text, /^Saved image to /);
  assert.equal(out.details.quota.windows[0].name, "7d");
  for (const key of ["savedPath", "byteCount", "mimeType", "requestedModel", "size", "quality"]) assert.ok(key in out.details, key);
  assert.doesNotMatch(JSON.stringify(out), /b64_json|iVBOR|eyJ/);
  const failingQuota = world({ responses: [ok(reply(PNG))] });
  const tool2 = img.codexImageTool(Type, () => ({ ...failingQuota.host, quota: async () => { throw new Error(`leak ${TOKEN}`); } }));
  const out2 = await tool2.execute("call-2", { prompt: "a red fox" }, undefined, undefined, { cwd: failingQuota.cwd });
  assert.doesNotMatch(JSON.stringify(out2), /eyJ/);

  const multiSub = fs.readFileSync(path.join(root, "extensions/multi-sub.ts"), "utf8");
  assert.match(multiSub, /pi\.registerTool\(codexImageTool\(Type,/, "multi-sub registers generate_codex_image");
  const host = multiSub.slice(multiSub.indexOf("function codexImageHost"), multiSub.indexOf("function codexImageHost") + 1500);
  assert.match(host, /getProviderAuth\(/, "token only through pi's locked provider auth");
  assert.match(host, /limitsHost\(/, "forced refresh reuses the limits check's locked refresh");
  assert.doesNotMatch(host, /auth\.json|readFileSync|writeFile/, "never reads or writes auth.json");
}

console.log("codex-image: pinned endpoint, OAuth-only fence, path/wx fence, caps, scrubbing, no post-dispatch retry, tool wiring passed");
