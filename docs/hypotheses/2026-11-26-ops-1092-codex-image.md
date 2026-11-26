# Hypothesis: gpt-image-2 through the openai-codex sign-in (Ops #1092)

**Problem + evidence.** Design wants ChatGPT's included `gpt-image-2` image model for A/B against
Antigravity's `generate_image` (Shine 2026-11-26, via Design `rm-6e479c3a`: "Yes, ask Ops"), with no paid
API key. Chats have no tool for it. The `openai-codex` ChatGPT sign-in is already stored on spark and
authenticates to `chatgpt.com/backend-api/codex/*`; openai/codex's own client posts image requests to
`/backend-api/codex/images/generations` and reads `data[0].b64_json` (codex-rs `codex-api/src/images.rs`).
A chat on Claude also cannot read the `openai-codex` quota: `current_model_limits` only reads the chat's
own provider.

**One change + why.** Add a first-party `generate_codex_image` tool (pi-multi-pass patch `codex-image`)
that sends one request to that pinned endpoint with the stored OAuth sign-in (token only through pi's own
locked auth calls), saves the image inside the chat's folder, and an optional `provider` on
`current_model_limits` so any chat can read the `openai-codex` windows. No third-party package.

**Expected result + measurement.** Offline: `tests/codex-image-check.mjs` red before, green after, on
the eight Security checks (C1-C8, `rm-40fbea49`). Live: one Prompt 3 image saved (`PNG`/`WebP`/`JPEG`
magic bytes), 0 API keys used, 0 requests to `api.openai.com`, and
`current_model_limits({ provider: "openai-codex", refresh: true })` shows the Codex windows.

**What proves it wrong.** The endpoint refuses the subscription token (401/403 after one locked
refresh) or answers without `data[0].b64_json`; or the quota reading cannot be taken from a Claude chat.
Then the tool stays unregistered for live use and the miss is recorded in the proof.
