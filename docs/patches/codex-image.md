[Patch contract and index](../../PATCHES.md). Source paths and commands are repository-root-relative.

### codex-image  ·  status: local
**Why:** Design wants ChatGPT's included image model (`gpt-image-2`) next to Antigravity's
`generate_image`, through the existing `openai-codex` ChatGPT sign-in and never a paid API key
(owner Shine 2026-11-26, `ask:toolu_014LFb65mSy4hTGoScwj7JoY`, via Design `rm-6e479c3a`; Ops #1092).
Using the subscription's backend outside OpenAI's own clients carries account / terms-of-service risk;
the owner accepted it with that answer (Security `rm-40fbea49`, check C8).
**Behavior:** adds the `generate_codex_image` tool: one `POST` to the fixed constant
`https://chatgpt.com/backend-api/codex/images/generations` (no setting or variable changes it; never
`api.openai.com`). Parameters: `prompt` (required, at most 32,000 characters), `model`
(`gpt-image-2` default, `gpt-image-2.6-sunburst`, `gpt-image-2.5-sunburst`, `gpt-image-2.5-flare`), `size`
(`auto`, `1024x1024`, `1536x1024`, `1024x1536`), `quality` (`auto`, `low`, `medium`, `high`), `background`
(`auto`, `opaque`, `transparent`), `outputFormat` (`png`, `webp`, `jpeg`), `path` (a file or folder inside
the chat's working folder; default: the generated-images folder under the chat's `.pi` folder). `auto` values are left out of the request.
**Reference images (Ops #1093, Design `rm-d1277d6e`, Shine's comic consistency test 2026-11-26):** optional
`images`, 1 to 6 paths in order (e.g. `images: ["refs/hero.png"]` with "same character, new pose"). With
them the one `POST` goes to the second fixed constant `https://chatgpt.com/backend-api/codex/images/edits`
as `images: [{ image_url: "data:<mime>;base64,..." }]` plus the same fields (openai/codex `ImageEditRequest`,
`codex-rs/codex-api/src/images.rs`; its own client stops at 5, the server's ceiling is noted in the Ops
#1093 proof). Without them nothing changes. Every input is checked before the sign-in is read or anything
is sent (C4-read): its real path (parent folder through symlinks) inside the working folder; a regular
file, not a symlink, folder, FIFO or device; at most 20 MiB each and 50 MiB in all, from the file's size
before reading; read through a no-follow handle that must still be the same file; and genuine PNG, JPEG
or WebP magic bytes, so a text or secret file renamed `.png` is refused. Errors name the input, never its
bytes; the result records only `referenceCount`.
**Quality and size are hints (openai/codex#28723):** the ChatGPT subscription backend normalizes both on
every subscription endpoint: `quality` usually comes back `low` or `medium` even when `high` is asked,
and `size` comes back as an aspect bucket such as `1199x1312` or `1536x1024`. There is no hidden `high`
subscription setting (only the paid per-call API honors `high`). Both are still passed through, and the
result always reports the size and quality the server actually served.
The result is text plus metadata only (saved path, bytes, type, requested and reported model, size,
quality, and the `openai-codex` quota read right after): never the image bytes or the raw reply.
`current_model_limits` gains optional `provider` (e.g. `"openai-codex"`), so a chat on Claude can read the
Codex windows; such a reading never repaints the chat's own footer and never moves the chat.

Security checks (C1-C8, `rm-40fbea49`):
- C1: the token goes only in the `Authorization` header. Error text is the HTTP status plus the body,
  read to at most 4 KiB, with the token, account id, `Bearer` values, `eyJ...` JWT shapes, echoed
  `data:...;base64,` images, base64 runs of 40 or more and any run of 20 or more token-like characters
  replaced by `[redacted]`.
- C2: `redirect: "error"` on both constants, so a redirect cannot carry the token to another host.
- C3: only a stored `oauth` credential for `openai-codex` (an API key is refused before any request),
  read and refreshed only through pi (`getProviderAuth`; one forced refresh under pi's lock after a 401,
  as the limits check does). The token's `chatgpt_account_id` is decoded in memory; missing = refused.
- C4: the target must resolve inside the real working folder (symlinked parents included); folders
  are created `0700`; files are written with `wx` (`O_EXCL`), so an existing file or a planted symlink
  is never followed or overwritten. A folder target gets a fresh name (`-2`, `-3` on a clash).
- C5: replies are read chunk by chunk and dropped past 48 MiB (reply) / 32 MiB (image); PNG, WebP or
  JPEG magic bytes are checked before writing; 180-second timeout joined with the caller's cancel;
  nothing is retried once a request was sent (a retry could draw quota twice).
- C6: metadata-only tool output. C7: the failing-first check below.
**Hooks in `extensions/multi-sub.ts`:** imports (`formatUserAgent`, `extensions/mine/codex-image.ts`,
`limitsTarget`); `codexImageHost()` (pi's auth calls and the quota reading); `multiSub()` registers
`generate_codex_image` after `current_model_limits`, whose parameters gain `provider`;
`PoolManager.getCurrentModelLimits()` takes `provider` (via `limitsTarget`).
**Files:** `extensions/mine/codex-image.ts`, `extensions/mine/codex-image-inputs.ts` (reference-image
fence and the one magic-byte reader), `extensions/mine/current-model-limits.ts` (`limitsTarget`),
`tests/codex-image-check.mjs`, `tests/current-model-limits-check.mjs`,
`docs/hypotheses/2026-11-26-ops-1092-codex-image.md`, `docs/hypotheses/2026-11-26-ops-1093-codex-image-edits.md`.
**Test:** `node tests/codex-image-check.mjs` and `node tests/current-model-limits-check.mjs` (fake fetch;
the real one throws). Red before the code, green after.
**Compat:** no configuration or stored-data change. Removing the patch removes the tool and the
`provider` parameter; Antigravity's `generate_image` is a separate add-on and is unaffected.
