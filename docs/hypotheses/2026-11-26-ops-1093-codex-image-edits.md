# Hypothesis: reference images for generate_codex_image (Ops #1093)

**Problem + evidence.** Shine is testing comic character and page consistency (2026-11-26, via Design
`rm-d1277d6e`). `generate_codex_image` (Ops #1092, `76c2101`) only sends a text prompt to
`/backend-api/codex/images/generations`, so each panel redraws the character from scratch. openai/codex's
own client sends reference images to `/backend-api/codex/images/edits` as
`images: [{ image_url: "data:<mime>;base64,..." }]` (codex-rs `codex-api/src/images.rs`, commit
`1f41cc5d92722748e45cae9cecc6d883a4e7cbb1`). Design also asked why `quality: "high"` came back `medium`:
the subscription backend normalizes `quality` and `size` server-side (openai/codex#28723).

**One change + why.** Add optional `images` (1-6 local paths) to the tool. With images it posts to the
second pinned constant `/images/edits`; without, nothing changes. Every input is fenced before any
network: real path inside the chat folder, a regular non-symlink file, at most 20 MiB each and 50 MiB in
all, and genuine PNG/JPEG/WebP magic bytes, so `images` can never send a text or secret file. Document the
server-side `quality`/`size` normalization in the patch doc and the parameter descriptions.

**Expected result + measurement.** Offline: `tests/codex-image-check.mjs` red before, green after, on edits
routing and order, count limits, each input fence (refused with 0 requests) and no base64 in errors or
output. Live: one `gpt-image-2.6-sunburst` call with one reference PNG saves a new image, served from
`/images/edits` on the subscription (no API key).

**What proves it wrong.** The subscription refuses `/images/edits` (4xx after one locked refresh) or
answers without `data[0].b64_json`, or the output ignores the reference entirely. Then the proof records
the miss and the parameter is documented as not working on the subscription.
