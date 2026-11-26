// mine/codex-image-inputs (Ops #1093): reference images for generate_codex_image. Every input is fenced
// before any sign-in read or request (Security rm-40fbea49 C4-read, C5): real path inside the chat
// folder, a regular non-symlink file, size caps from stat, then genuine PNG / JPEG / WebP magic bytes,
// so `images` can never send a text or secret file. Errors name the input, never its contents.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_REFERENCE_IMAGES = 6;
export const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
export const MAX_REFERENCE_TOTAL_BYTES = 50 * 1024 * 1024;

/** The one magic-byte reader for both directions (reference inputs and the saved reply). */
export function detectImageMime(bytes: Uint8Array): string | undefined {
	const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
	if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
	return undefined;
}

/** True when target is root or below it (lexically; callers resolve symlinks first). */
export function inside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

export interface ReferenceImage {
	/** `{ image_url }` as openai/codex's ImageEditRequest sends it (codex-rs codex-api/src/images.rs). */
	image_url: string;
}

interface Checked { label: string; file: string; size: number; dev: number; ino: number; }

const MiB = 1024 * 1024;

function checkOne(root: string, value: unknown, index: number): Checked {
	if (typeof value !== "string" || !value.trim()) throw new Error(`images[${index}] must be a file path.`);
	const file = resolve(root, value.trim());
	const label = `images[${index}] (${inside(root, file) ? relative(root, file) : "outside path"})`;
	if (!inside(root, file)) throw new Error(`${label}: reference images must be inside the chat's working folder.`);
	let parent: string;
	try {
		parent = realpathSync(dirname(file));
	} catch {
		throw new Error(`${label}: file not found.`);
	}
	if (!inside(root, parent)) throw new Error(`${label}: reference images must be inside the chat's working folder.`);
	let st;
	try {
		st = lstatSync(file);
	} catch {
		throw new Error(`${label}: file not found.`);
	}
	if (st.isSymbolicLink()) throw new Error(`${label}: symlinks are refused; pass the real file.`);
	if (!st.isFile()) throw new Error(`${label}: must be a regular file.`);
	if (st.size > MAX_REFERENCE_BYTES) throw new Error(`${label}: larger than 20 MiB (${(st.size / MiB).toFixed(1)} MiB).`);
	return { label, file, size: st.size, dev: st.dev, ino: st.ino };
}

/** Read one checked file through a no-follow, non-blocking descriptor that must still be the same file. */
function readChecked(item: Checked): Buffer {
	const fd = openSync(item.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.dev !== item.dev || st.ino !== item.ino || st.size > MAX_REFERENCE_BYTES) {
			throw new Error(`${item.label}: changed while being read; nothing was sent.`);
		}
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}

/**
 * Fence and encode `images` (1-6 paths, caller order). undefined -> [] (text-only request).
 * Every path and size is checked before any file is read; nothing is sent if one input fails.
 */
export function readReferenceImages(cwd: string, images: unknown): ReferenceImage[] {
	if (images === undefined) return [];
	if (!Array.isArray(images)) throw new Error("images must be a list of 1 to 6 file paths.");
	if (images.length < 1 || images.length > MAX_REFERENCE_IMAGES) {
		throw new Error(`images must hold 1 to 6 file paths (got ${images.length}); at most 6 reference images.`);
	}
	const root = realpathSync(cwd);
	const checked = images.map((value, index) => checkOne(root, value, index));
	const total = checked.reduce((sum, item) => sum + item.size, 0);
	if (total > MAX_REFERENCE_TOTAL_BYTES) {
		throw new Error(`Reference images total ${(total / MiB).toFixed(1)} MiB; the limit is 50 MiB in all.`);
	}
	return checked.map((item) => {
		const bytes = readChecked(item);
		const mime = detectImageMime(bytes);
		if (!mime) throw new Error(`${item.label}: not a PNG, JPEG or WebP image (checked by its magic bytes); nothing was sent.`);
		return { image_url: `data:${mime};base64,${bytes.toString("base64")}` };
	});
}
