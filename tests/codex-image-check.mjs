// mine/codex-image (Ops #1092): generate_codex_image sends ONE request to the pinned ChatGPT
// sign-in image endpoint and saves the image inside the chat folder. Security checks C1-C8
// (rm-40fbea49). Fake fetch only: the real one throws if anything forgets to inject it.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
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
assert.ok(moduleSource.split("\n").length <= 400, "codex-image.ts stays <= 400 lines");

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
    String: (options) => ({ type: "string", ...options }), Array: (items, options) => ({ type: "array", items, ...options }) };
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

// Ops #1093: reference images go to the second pinned constant /images/edits as data URLs, in order.
const MiB = 1024 * 1024;
const refPng = () => Buffer.concat([PNG.subarray(0, 8), randomBytes(3000)]);
const refJpeg = () => Buffer.concat([JPEG.subarray(0, 4), randomBytes(2000)]);
const refWebp = () => Buffer.concat([WEBP.subarray(0, 16), randomBytes(1000)]);
const dataUrl = (mime, bytes) => `data:${mime};base64,${bytes.toString("base64")}`;
const slices = (bytes) => { const b = bytes.toString("base64"); return [b.slice(0, 24), b.slice(500, 524), b.slice(-24)]; };
const sparse = (file, head, size) => { fs.writeFileSync(file, head); fs.truncateSync(file, size); };
assert.equal(img.CODEX_IMAGE_EDITS_ENDPOINT, "https://chatgpt.com/backend-api/codex/images/edits");
const inputsSource = fs.readFileSync(path.join(root, "extensions/mine/codex-image-inputs.ts"), "utf8");
assert.doesNotMatch(inputsSource, /process\.env|auth\.json|https?:\/\//, "inputs: no env, no auth.json, no host");
assert.doesNotMatch(inputsSource, /from\s+["'](?!node:|\.\/)/, "inputs: 0 external deps, 0 pi imports");
assert.ok(inputsSource.split("\n").length <= 400, "codex-image-inputs.ts stays <= 400 lines");
{
  const w = world({ responses: [ok(reply(PNG, { quality: "medium", size: "1199x1312" }))] });
  const [a, b, c] = [refPng(), refJpeg(), refWebp()];
  fs.mkdirSync(path.join(w.cwd, "refs"));
  fs.writeFileSync(path.join(w.cwd, "refs", "a.png"), a);
  fs.writeFileSync(path.join(w.cwd, "refs", "b.jpg"), b);
  fs.writeFileSync(path.join(w.cwd, "refs", "c.webp"), c);
  const result = await run(w, { images: ["refs/c.webp", "refs/a.png", path.join(w.cwd, "refs", "b.jpg")], model: "gpt-image-2.6-sunburst", quality: "high" });
  assert.equal(w.calls.length, 1);
  const [{ url, init }] = w.calls;
  assert.equal(url, "https://chatgpt.com/backend-api/codex/images/edits");
  assert.equal(init.redirect, "error", "edits: a 3xx can never carry the Bearer token elsewhere");
  assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(init.body), { prompt: "a red fox", model: "gpt-image-2.6-sunburst", quality: "high",
    images: [{ image_url: dataUrl("image/webp", c) }, { image_url: dataUrl("image/png", a) }, { image_url: dataUrl("image/jpeg", b) }] });
  assert.equal(result.referenceCount, 3);
  assert.equal(result.quality, "medium", "the server's normalized quality is reported, not the requested one");
  assert.equal(result.size, "1199x1312");
  const shown = JSON.stringify(result) + img.formatCodexImageText(result);
  for (const s of [...slices(a), ...slices(b), ...slices(c)]) assert.ok(!shown.includes(s), "C6: no reference bytes in the result");
  assert.match(img.formatCodexImageText(result), /3 reference images/);
  // Text-only stays on /images/generations with no images key.
  const plain = world({ responses: [ok(reply(PNG))] });
  const plainResult = await run(plain, {});
  assert.equal(plain.calls[0].url, "https://chatgpt.com/backend-api/codex/images/generations");
  assert.equal("images" in JSON.parse(plain.calls[0].init.body), false);
  assert.equal(plainResult.referenceCount, 0);
  // Six is the ceiling; one file may be exactly 20 MiB.
  const six = world({ responses: [ok(reply(PNG))] });
  sparse(path.join(six.cwd, "big.png"), PNG, 20 * MiB);
  for (let n = 1; n <= 5; n++) fs.writeFileSync(path.join(six.cwd, `r${n}.png`), refPng());
  await run(six, { images: ["big.png", "r1.png", "r2.png", "r3.png", "r4.png", "r5.png"] });
  assert.equal(JSON.parse(six.calls[0].init.body).images.length, 6);
}

// Ops #1093 (C4-read, C5): every reference is fenced before any token read or request.
{
  const outside = fs.mkdtempSync(path.join(tmpdir(), "codex-image-ref-outside-"));
  fs.writeFileSync(path.join(outside, "x.png"), refPng());
  const secret = "OPENAI_API_KEY=sk-proj-verysecretvalue-1234567890\n";
  const cases = [
    [[], /1 to 6|at least one/i],
    [Array.from({ length: 7 }, () => "ok.png"), /at most 6|1 to 6/i],
    ["ok.png", /list|array/i],
    [[42], /path/i],
    [[""], /path/i],
    [["../x.png"], /inside/i],
    [["/etc/passwd"], /inside/i],
    [[path.join(outside, "x.png")], /inside/i],
    [["out/x.png"], /inside/i],
    [["link.png"], /symlink|regular file/i],
    [["dir"], /regular file/i],
    [["fifo.png"], /regular file/i],
    [["missing.png"], /not found|does not exist/i],
    [["huge.png"], /20 MiB/],
    [["t1.png", "t2.png", "t3.png"], /50 MiB/],
    [["secret.png"], /PNG, JPEG or WebP/],
    [["ok.png", "config.json.png"], /PNG, JPEG or WebP/],
  ];
  for (const [images, pattern] of cases) {
    const w = world({ responses: [ok(reply(PNG))] });
    fs.writeFileSync(path.join(w.cwd, "ok.png"), refPng());
    fs.symlinkSync(path.join(w.cwd, "ok.png"), path.join(w.cwd, "link.png"));
    fs.symlinkSync(outside, path.join(w.cwd, "out"));
    fs.mkdirSync(path.join(w.cwd, "dir"));
    execFileSync("mkfifo", [path.join(w.cwd, "fifo.png")]);
    sparse(path.join(w.cwd, "huge.png"), PNG, 20 * MiB + 1);
    for (const n of [1, 2, 3]) sparse(path.join(w.cwd, `t${n}.png`), PNG, 17 * MiB);
    fs.writeFileSync(path.join(w.cwd, "secret.png"), secret);
    fs.writeFileSync(path.join(w.cwd, "config.json.png"), JSON.stringify({ token: "sk-proj-verysecretvalue-1234567890" }));
    await assert.rejects(run(w, { images }), (error) => {
      assert.match(String(error.message), pattern, `${JSON.stringify(images).slice(0, 60)}`);
      assert.ok(!String(error.message).includes("verysecretvalue"), "refusal never echoes file contents");
      return true;
    });
    assert.equal(w.calls.length, 0, `refused before network: ${JSON.stringify(images).slice(0, 60)}`);
    assert.deepEqual(w.tokenCalls, [], "refused before the sign-in is even read");
  }
  assert.deepEqual(fs.readdirSync(outside), ["x.png"], "nothing created outside");
}

// Ops #1093 (C1, C2, C5 on /images/edits): an echoed data URL and the token are scrubbed; no retry after send.
{
  const a = refPng();
  const echo = `{"error":"bad image","auth":"Bearer ${TOKEN}","raw":"${a.toString("base64").slice(200, 900)}","echo":"${dataUrl("image/png", a)}"}`;
  const w = world({ responses: [new Response(echo, { status: 400 }), ok(reply(PNG))] });
  fs.writeFileSync(path.join(w.cwd, "a.png"), a);
  await assert.rejects(run(w, { images: ["a.png"] }), (error) => {
    const text = String(error.message);
    assert.match(text, /HTTP 400/);
    for (const s of [TOKEN, ACCOUNT, "eyJ", "data:image/png;base64,iVBOR", ...slices(a), a.toString("base64").slice(300, 324)]) {
      assert.ok(!text.includes(s), `scrubbed: ${s.slice(0, 16)}`);
    }
    return true;
  });
  assert.equal(w.calls.length, 1);
  const r = world({ responses: [() => { throw new TypeError("fetch failed: unexpected redirect"); }, ok(reply(PNG))] });
  fs.writeFileSync(path.join(r.cwd, "a.png"), a);
  await refused(run(r, { images: ["a.png"] }), /redirect|not retried/i);
  assert.equal(r.calls.length, 1, "redirect error on edits makes no second request");
  assert.equal(r.calls[0].init.redirect, "error");
}

// Ops #1093: tool schema and docs carry images and the server-side quality/size normalization.
{
  const Type = { Object: (properties) => ({ type: "object", properties }), Optional: (schema) => ({ ...schema, optional: true }),
    String: (options) => ({ type: "string", ...options }), Array: (items, options) => ({ type: "array", items, ...options }) };
  const w = world({ responses: [ok(reply(PNG))] });
  const a = refPng();
  fs.writeFileSync(path.join(w.cwd, "a.png"), a);
  const tool = img.codexImageTool(Type, () => ({ ...w.host }));
  const props = tool.parameters.properties;
  assert.equal(props.images.type, "array");
  assert.equal(props.images.minItems, 1);
  assert.equal(props.images.maxItems, 6);
  assert.equal(props.images.optional, true);
  assert.match(props.images.description, /reference/i);
  assert.match(props.quality.description, /server|normaliz/i);
  assert.match(props.size.description, /server|normaliz/i);
  const out = await tool.execute("call-3", { prompt: "same fox, new pose", images: ["a.png"] }, undefined, undefined, { cwd: w.cwd });
  assert.equal(w.calls[0].url, img.CODEX_IMAGE_EDITS_ENDPOINT);
  assert.equal(out.details.referenceCount, 1);
  const dump = JSON.stringify(out);
  for (const s of slices(a)) assert.ok(!dump.includes(s), "C6: no reference bytes in content or details");
  assert.doesNotMatch(dump, /data:image|b64_json/);
  const doc = fs.readFileSync(path.join(root, "docs/patches/codex-image.md"), "utf8");
  for (const needle of ["/backend-api/codex/images/edits", "openai/codex#28723", "20 MiB", "50 MiB", "magic bytes"]) assert.ok(doc.includes(needle), `doc: ${needle}`);
  assert.match(fs.readFileSync(path.join(root, "PATCHES.md"), "utf8"), /codex-image[^\n]*\n[^\n]*reference image/i);
}

console.log("codex-image: pinned endpoint, OAuth-only fence, path/wx fence, caps, scrubbing, no post-dispatch retry, tool wiring, reference images (edits) passed");
