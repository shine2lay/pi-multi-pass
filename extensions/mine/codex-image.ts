// mine/codex-image (Ops #1092): generate_codex_image. One request to ChatGPT's image endpoint with
// the openai-codex ChatGPT sign-in (no API key), the image saved inside the chat folder.
// Security checks C1-C8 (rm-40fbea49) are named where they apply. No pi imports: pi's auth
// calls come in through CodexImageHost, so plain node tests this file with a fake fetch.
// Ops #1093: optional reference `images` (fenced in codex-image-inputs.ts) go to /images/edits.
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { detectImageMime, inside, MAX_REFERENCE_IMAGES, readReferenceImages } from "./codex-image-inputs.ts";

export { detectImageMime } from "./codex-image-inputs.ts";

/** C2: two exact HTTPS constants; no setting, flag or variable can change host or path. */
export const CODEX_IMAGE_ENDPOINT = "https://chatgpt.com/backend-api/codex/images/generations";
/** Ops #1093: with reference images (openai/codex ImageEditRequest). */
export const CODEX_IMAGE_EDITS_ENDPOINT = "https://chatgpt.com/backend-api/codex/images/edits";
export const CODEX_IMAGE_PROVIDER = "openai-codex";
export const CODEX_IMAGE_TIMEOUT_MS = 180_000;
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_REPLY_BYTES = 48 * 1024 * 1024;
export const MAX_ERROR_BYTES = 4096;
export const MAX_PROMPT_CHARS = 32_000;
export const CODEX_IMAGE_MODELS = ["gpt-image-2", "gpt-image-2.6-sunburst", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare"] as const;
export const CODEX_IMAGE_SIZES = ["auto", "1024x1024", "1536x1024", "1024x1536"] as const;
export const CODEX_IMAGE_QUALITIES = ["auto", "low", "medium", "high"] as const;
export const CODEX_IMAGE_BACKGROUNDS = ["auto", "opaque", "transparent"] as const;
export const CODEX_IMAGE_FORMATS = ["png", "webp", "jpeg"] as const;
const DEFAULT_DIR = join(".pi", "generated-images");
const JWT_AUTH_CLAIM = "https://api.openai.com/auth";

export interface CodexImageParams {
	prompt: string;
	model?: string;
	size?: string;
	quality?: string;
	background?: string;
	outputFormat?: string;
	path?: string;
	/** 1-6 reference image paths inside the chat folder (PNG / JPEG / WebP). */
	images?: string[];
}

export interface CodexImageAuth {
	/** Stored credential type for openai-codex, read through pi's auth API ("oauth" | "api_key" | undefined). */
	credentialType(): string | undefined;
	/** Access token through pi's locked provider auth; force = one locked refresh after a 401. */
	token(force: boolean): Promise<string | undefined>;
}

export interface CodexImageHost {
	cwd: string;
	auth: CodexImageAuth;
	userAgent: string;
	fetch: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	now?: () => number;
}

export interface CodexImageResult {
	savedPath: string;
	displayPath: string;
	byteCount: number;
	mimeType: string;
	requestedModel: string;
	reportedModel?: string;
	size: string;
	quality: string;
	/** Number of reference images sent (0 = text-only). Never the images themselves (C6). */
	referenceCount: number;
}

function pick(name: string, value: string | undefined, allowed: readonly string[], fallback: string): string {
	const chosen = value ?? fallback;
	if (!allowed.includes(chosen)) throw new Error(`${name} must be one of ${allowed.join(", ")}.`);
	return chosen;
}

/** C1: no token, JWT, Bearer value, account id or long token-like run survives; capped at 4 KiB. */
export function scrubSecrets(text: string, secrets: (string | undefined)[] = []): string {
	let out = text;
	for (const secret of secrets) if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
	out = out.replace(/data:[A-Za-z0-9.+/-]*;base64,[A-Za-z0-9+/=_-]*/g, "[redacted]") // an echoed reference image
		.replace(/[A-Za-z0-9+/]{40,}={0,2}/g, "[redacted]")
		.replace(/Bearer\s+[^\s"',}]+/gi, "Bearer [redacted]")
		.replace(/eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)*/g, "[redacted]")
		.replace(/[A-Za-z0-9_-]{20,}/g, "[redacted]");
	const bytes = Buffer.from(out, "utf8");
	return bytes.length <= MAX_ERROR_BYTES ? out : `${bytes.subarray(0, MAX_ERROR_BYTES).toString("utf8")}...`;
}

/** C3: the ChatGPT account id from the access token, decoded in memory only. */
function accountIdOf(token: string): string | undefined {
	const parts = token.split(".");
	if (parts.length !== 3) return undefined;
	try {
		const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		const id = claims?.[JWT_AUTH_CLAIM]?.chatgpt_account_id;
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

const outsideError = () => new Error("Image path must be inside the chat's working folder.");

/** C4: the nearest existing folder of target, resolved through symlinks, must stay inside cwd. */
function checkRealParent(root: string, target: string): void {
	let dir = target;
	for (;;) {
		try {
			lstatSync(dir);
			break;
		} catch {
			const up = dirname(dir);
			if (up === dir) break;
			dir = up;
		}
	}
	if (!inside(root, realpathSync(dir))) throw outsideError();
}

interface SavePlan { dir: string; file?: string; root: string; }

function planSave(cwd: string, requested: string | undefined): SavePlan {
	const root = realpathSync(cwd);
	const wanted = requested?.trim() ? resolve(root, requested.trim()) : resolve(root, DEFAULT_DIR);
	if (!inside(root, wanted)) throw outsideError();
	const isFile = Boolean(requested?.trim()) && extname(wanted) !== "";
	const dir = isFile ? dirname(wanted) : wanted;
	checkRealParent(root, isFile ? wanted : dir);
	if (isFile) {
		let exists = true;
		try { lstatSync(wanted); } catch { exists = false; }
		if (exists) throw new Error(`${relative(root, wanted)} already exists; pick another name (nothing was overwritten).`);
	}
	return { dir, file: isFile ? wanted : undefined, root };
}

/** C4: create the folder 0700, re-check its real path, write with wx (O_EXCL: never follows or overwrites). */
function save(plan: SavePlan, bytes: Buffer, mime: string, stamp: number): string {
	mkdirSync(plan.dir, { recursive: true, mode: 0o700 });
	if (!inside(plan.root, realpathSync(plan.dir))) throw outsideError();
	if (plan.file) {
		try {
			writeFileSync(plan.file, bytes, { flag: "wx", mode: 0o600 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				throw new Error(`${relative(plan.root, plan.file)} already exists; pick another name (nothing was overwritten).`);
			}
			throw error;
		}
		return plan.file;
	}
	const base = `codex-image-${new Date(stamp).toISOString().replace(/[:.]/g, "-")}`;
	for (let n = 1; n <= 100; n++) {
		const file = join(plan.dir, `${base}${n === 1 ? "" : `-${n}`}.${EXTENSIONS[mime]}`);
		try {
			writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
			return file;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	throw new Error("Could not find a free file name in the image folder.");
}

/** C5: read a body chunk by chunk; stop the stream the moment it passes the cap. */
async function readCapped(response: Response, cap: number, truncate: boolean): Promise<Buffer> {
	if (!response.body) return Buffer.alloc(0);
	const reader = response.body.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(Buffer.from(value));
		total += value.byteLength;
		if (total > cap) {
			await reader.cancel().catch(() => {});
			if (truncate) return Buffer.concat(chunks).subarray(0, cap);
			throw new Error(`The image reply is too large (over ${cap / 1024 / 1024} MiB); nothing was saved.`);
		}
	}
	return Buffer.concat(chunks);
}

/** Generate one image. Every refusal happens before the request; after it is sent nothing is retried. */
export async function generateCodexImage(params: CodexImageParams, host: CodexImageHost): Promise<CodexImageResult> {
	const prompt = typeof params.prompt === "string" ? params.prompt : "";
	if (!prompt.trim()) throw new Error("prompt is required.");
	if (prompt.length > MAX_PROMPT_CHARS) throw new Error("prompt must be at most 32,000 characters.");
	const model = pick("model", params.model, CODEX_IMAGE_MODELS, "gpt-image-2");
	const size = pick("size", params.size, CODEX_IMAGE_SIZES, "auto");
	const quality = pick("quality", params.quality, CODEX_IMAGE_QUALITIES, "auto");
	const background = pick("background", params.background, CODEX_IMAGE_BACKGROUNDS, "auto");
	const outputFormat = pick("outputFormat", params.outputFormat, CODEX_IMAGE_FORMATS, "png");
	if (background === "transparent" && outputFormat === "jpeg") {
		throw new Error("background \"transparent\" needs png or webp; jpeg has no transparency.");
	}
	// Ops #1093 (C4-read, C5): every reference is fenced and read before the sign-in or any request.
	const references = readReferenceImages(host.cwd, params.images);
	const endpoint = references.length > 0 ? CODEX_IMAGE_EDITS_ENDPOINT : CODEX_IMAGE_ENDPOINT;
	if (host.signal?.aborted) throw new Error("Image request cancelled before it was sent.");
	// C3: the ChatGPT OAuth sign-in only. An API key is never used, so nothing is billed per call.
	if (host.auth.credentialType() !== "oauth") {
		throw new Error("generate_codex_image needs the openai-codex ChatGPT sign-in (OAuth); API keys are refused. Sign in with /login openai-codex.");
	}
	const plan = planSave(host.cwd, params.path);
	let token = await host.auth.token(false);
	if (!token) throw new Error("openai-codex is not signed in; sign in with /login openai-codex.");
	let accountId = accountIdOf(token);
	if (!accountId) throw new Error("The openai-codex sign-in has no ChatGPT account id; sign in again.");

	const body: Record<string, unknown> = { prompt, model };
	if (size !== "auto") body.size = size;
	if (quality !== "auto") body.quality = quality;
	if (background !== "auto") body.background = background;
	if (outputFormat !== "png") body.output_format = outputFormat;
	if (references.length > 0) body.images = references;
	const payload = JSON.stringify(body);
	const timeoutMs = host.timeoutMs ?? CODEX_IMAGE_TIMEOUT_MS;
	const timer = new AbortController();
	let timedOut = false;
	const clock = setTimeout(() => { timedOut = true; timer.abort(); }, timeoutMs);
	const signal = host.signal ? AbortSignal.any([timer.signal, host.signal]) : timer.signal;
	const secrets = () => [token, accountId];
	const send = (bearer: string, account: string) => host.fetch(endpoint, {
		method: "POST",
		redirect: "error", // C2: a 3xx can never carry the Bearer token to another host.
		signal,
		headers: {
			Authorization: `Bearer ${bearer}`,
			"chatgpt-account-id": account,
			originator: "pi",
			"User-Agent": host.userAgent,
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		body: payload,
	});
	const sentError = (error: unknown) => {
		if (timedOut) return new Error(`The image request timed out after ${Math.round(timeoutMs / 1000)} s (not retried, so quota is never drawn twice).`);
		if (host.signal?.aborted) return new Error("Image request cancelled (not retried).");
		const message = error instanceof Error ? `${error.message}${error.cause instanceof Error ? `: ${error.cause.message}` : ""}` : String(error);
		return new Error(`The image request failed (not retried, so quota is never drawn twice): ${scrubSecrets(message, secrets())}`);
	};
	try {
		let response: Response;
		try {
			response = await send(token, accountId);
			if (response.status === 401) {
				// Refused before any work: one refresh under pi's lock, then one more try (like subs-limits).
				await response.body?.cancel().catch(() => {});
				const fresh = await host.auth.token(true);
				const freshId = fresh ? accountIdOf(fresh) : undefined;
				if (!fresh || !freshId) throw new Error("The openai-codex sign-in could not be refreshed; sign in again with /login openai-codex.");
				token = fresh;
				accountId = freshId;
				response = await send(token, accountId);
			}
		} catch (error) {
			if (error instanceof Error && /could not be refreshed/.test(error.message)) throw error;
			throw sentError(error);
		}
		if (!response.ok) {
			let text = "";
			try { text = (await readCapped(response, MAX_ERROR_BYTES, true)).toString("utf8"); } catch { /* status alone */ }
			throw new Error(`ChatGPT image endpoint answered HTTP ${response.status}${text ? `: ${scrubSecrets(text, secrets())}` : ""}`);
		}
		let raw: Buffer;
		try {
			raw = await readCapped(response, MAX_REPLY_BYTES, false);
		} catch (error) {
			if (error instanceof Error && /too large/.test(error.message)) throw error;
			throw sentError(error);
		}
		let reply: any;
		try { reply = JSON.parse(raw.toString("utf8")); } catch { throw new Error("The image reply was not JSON; nothing was saved."); }
		const b64 = reply?.data?.[0]?.b64_json;
		if (typeof b64 !== "string" || !b64) throw new Error("The reply had no image (data[0].b64_json); nothing was saved.");
		if (Math.floor(b64.length * 3 / 4) > MAX_IMAGE_BYTES + 3) throw new Error("The image is larger than 32 MiB; nothing was saved.");
		const bytes = Buffer.from(b64, "base64");
		if (bytes.length > MAX_IMAGE_BYTES) throw new Error("The image is larger than 32 MiB; nothing was saved.");
		const mime = detectImageMime(bytes);
		if (!mime) throw new Error("The reply is not a PNG, WebP or JPEG image (unknown image format); nothing was saved.");
		const savedPath = save(plan, bytes, mime, (host.now ?? Date.now)());
		const reported = typeof reply?.model === "string" ? reply.model.slice(0, 80) : undefined;
		return {
			savedPath, displayPath: relative(plan.root, savedPath), byteCount: bytes.length, mimeType: mime,
			requestedModel: model, reportedModel: reported,
			size: typeof reply?.size === "string" ? reply.size.slice(0, 20) : size,
			quality: typeof reply?.quality === "string" ? reply.quality.slice(0, 20) : quality,
			referenceCount: references.length,
		};
	} finally {
		clearTimeout(clock);
	}
}

/** C6: metadata only; never the image bytes or the raw reply. */
export function formatCodexImageText(result: CodexImageResult): string {
	const served = result.reportedModel ? `, served by ${result.reportedModel}` : "";
	const refs = result.referenceCount > 0 ? `, ${result.referenceCount} reference image${result.referenceCount === 1 ? "" : "s"}` : "";
	return `Saved image to ${result.displayPath} (${result.byteCount} bytes, ${result.mimeType}, ${result.requestedModel}${served}, size ${result.size}, quality ${result.quality}${refs}).`;
}

interface TypeBuilder {
	Object(properties: Record<string, unknown>): unknown;
	Optional(schema: unknown): unknown;
	String(options?: Record<string, unknown>): unknown;
	Array(items: unknown, options?: Record<string, unknown>): unknown;
}

export type CodexImageToolHost = Omit<CodexImageHost, "cwd" | "signal"> & { quota?(signal?: AbortSignal): Promise<unknown> };

/** The pi tool. multi-sub.ts passes typebox's Type and a per-chat host built from pi's auth calls. */
export function codexImageTool(Type: TypeBuilder, hostFor: (ctx: any) => CodexImageToolHost) {
	const choice = (values: readonly string[], description: string) => Type.Optional(Type.String({ enum: [...values], description }));
	return {
		name: "generate_codex_image",
		label: "Generate Codex Image",
		description: "Generate one image with ChatGPT's image model (gpt-image-2) through the openai-codex ChatGPT sign-in (subscription quota, no API key). Saves under .pi/generated-images/ unless path is set; returns the saved path and size, not the image.",
		promptSnippet: "Generate an image with gpt-image-2 through the ChatGPT subscription",
		parameters: Type.Object({
			prompt: Type.String({ maxLength: MAX_PROMPT_CHARS, description: "Image description." }),
			model: choice(CODEX_IMAGE_MODELS, "Image model. Default gpt-image-2."),
			size: choice(CODEX_IMAGE_SIZES, "Image size, a hint: the subscription server normalizes it (often an auto aspect bucket such as 1199x1312); the result reports the size served. Default auto."),
			quality: choice(CODEX_IMAGE_QUALITIES, "Quality, a hint: the subscription server normalizes it (usually low or medium even when high is asked; only the paid API honors high); the result reports the quality served. Default auto."),
			background: choice(CODEX_IMAGE_BACKGROUNDS, "Background. transparent needs png or webp. Default auto."),
			outputFormat: choice(CODEX_IMAGE_FORMATS, "File format. Default png."),
			path: Type.Optional(Type.String({ description: "File or folder inside the working folder. A path with an extension is a file (never overwritten); otherwise a folder." })),
			images: Type.Optional(Type.Array(Type.String(), {
				minItems: 1,
				maxItems: MAX_REFERENCE_IMAGES,
				description: "Reference images to keep a character or scene consistent: 1-6 PNG, JPEG or WebP files inside the working folder (no symlinks; at most 20 MiB each, 50 MiB in all), in order. Sends an image edit instead of a new generation.",
			})),
		}),
		async execute(_toolCallId: string, params: CodexImageParams, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: any) {
			const { quota, ...host } = hostFor(ctx);
			const result = await generateCodexImage(params, { ...host, cwd: ctx.cwd, signal });
			let quotaReading: unknown;
			try {
				quotaReading = quota ? await quota(signal) : undefined;
			} catch {
				quotaReading = { status: "unavailable", note: "The openai-codex quota could not be read after the image." };
			}
			return {
				content: [{ type: "text" as const, text: formatCodexImageText(result) }],
				details: { ...result, provider: CODEX_IMAGE_PROVIDER, quota: quotaReading },
			};
		},
	};
}
