# Agy Pet Architecture

## Goals & Non-Goals

### Goals
- Provide a subtle, lightweight, draggable transparent floating desktop pet for **Windows** and **macOS** that reflects Antigravity agent states in real time.
- First-class compatibility with the **Codex Pets** asset standard (v1 `8×9` and v2 `8×11` with 16-direction cursor look).
- Asset-level compatibility with **`dsh-pet`** transparent `.webm` packs (`config.jsonc` / `pet/*-config.json` + `*.webm`), without bundling `dsh-pet`'s standalone chat/voice/todo/physics runtime.
- Self-contained internal pet management under `${PLUGIN_DATA}/pets/`, independent of whether Codex or DeepSeek Harness is installed, with optional read-only auto-discovery of `~/.codex/pets` and `~/.dsh/dsh-pet`.
- Click bubble / double-click pet to bring Antigravity back to the foreground.
- Optional progressive-enhancement text reply from the bubble via a tiny companion sidecar (`sidecars/reply-bridge/`).

### Non-Goals
- Full-screen physics roaming, throwing, or multi-pet collision simulation.
- Standalone LLM chat, TTS/ASR voice, todo lists, weather, or API balance tracking.
- Modifying Antigravity's main window DOM or internal application state.

---

## Process & Data Flow

```text
Antigravity (App / CLI / IDE)
  ├── hooks.json ─────────▶ dist/hook-reporter.mjs ──(HTTP POST, <150ms, fail-open)──┐
  ├── mcp_config.json ────▶ dist/mcp-server.mjs ─────(ensures daemon + MCP tools)────┼──▶ Local Daemon (127.0.0.1)
  └── sidecars/ (opt.) ───▶ dist/reply-bridge.mjs ◀──(POST /send → agentapi)─────────┤         │
                                                                                     │         ▼ (SSE /api/events + HTTP)
                                                                                     └──▶ Electron App (agy-pet)
                                                                                           ├── Pet Overlay Window
                                                                                           ├── Pet Manager Window (on-demand)
                                                                                           └── System Tray & Context Menu
```

### Runtime Discovery Files (`${AGY_PET_HOME:-~/.agy-pet}/`)
- `runtime.json`: `{ pid, port, token, dataDir, pluginRoot, startedAt }` written by the daemon with mode `0600` (best-effort on Windows) and cleaned up on shutdown.
- `reply-bridge.json`: `{ pid, port, token, startedAt }` written only when the optional `reply-bridge` sidecar is running.

---

## Unified State Machine

Antigravity hook events map to 7 canonical states, tracked per `conversationId` and reduced via priority arbitration:

| Priority | Canonical State | Antigravity Hook Source | Codex Atlas Row | `dsh-pet` `workStatus` Slot |
| --- | --- | --- | --- | --- |
| 60 | `waiting` | `PreToolUse` (`ask_question`) | Row 6 (`waiting`) | Slot 3 (`waiting`) |
| 50 | `error` | `PostToolUse` (`error` non-empty) or `Stop` (`ERROR` / `MAX_*`) | Row 5 (`failed`) | Slot 5 (`error`) |
| 45 | `done` | `Stop` (`NO_TOOL_CALL`) | Row 4 (`jumping`) | Slot 4 (`success`) |
| 40 | `working` | `PreToolUse` (general tools, e.g., `run_command`, `edit_file`) | Row 7 (`running`) | Slot 1 (`working`) |
| 35 | `review` | `PreToolUse` (`read_file`, `grep_search`, diff/review tools) | Row 8 (`review`) | Slot 2 (`result`) |
| 30 | `thinking` | `PreInvocation` / `PostInvocation` / `PostToolUse` (success) | Row 7 (`running`) | Slot 0 (`thinking`) |
| 10 | `idle` | `SessionStart` (brief `waving` then `idle`), `Stop` (`USER_CANCELED`), or auto-expiry | Row 0 (`idle`) + v2 Rows 9–10 (`look`) | `animations.idle` |

- `done` and `error` display a bubble and auto-expire back to `idle` after a configurable timeout (default `12s` for `done`, `15s` for `error`).
- Active sessions with no hook heartbeat for `10m` are automatically reaped so crashed sessions never stick permanently.

---

## Pet Package Standards & Internal Registry

### 1. Codex Pets (`codex-v1` / `codex-v2`)
- `pet.json`: `{ id, displayName, description?, spriteVersionNumber?, spritesheetPath? }`
- `spritesheet.webp` or `spritesheet.png`:
  - Cell size: `192 × 208` px, 8 columns
  - v1: 9 rows (`1536 × 1872`)
  - v2: 11 rows (`1536 × 2288`, rows 9–10 = 16 clockwise look directions)

### 2. `dsh-pet` Asset Packs (`dsh-webm`)
- Supports both standard `dsh-pet` root packages (`assets/config.jsonc` + `assets/webm/*.webm` or `main-config.jsonc` + `main-animation/webm/*.webm`) and `pet/` sub-packs (`<prefix>-config.json` + `<prefix>-animation/*.webm`).
- Reads only `animations.idle`, `animations.clicks`, and `animations.events.workStatus` (6 slots) + optional display name/avatar.

### 3. Managed Directory (`${PLUGIN_DATA}/pets/<id>/`)
- Every imported or gallery-installed pet is stored under `${PLUGIN_DATA}/pets/<slug>/`.
- Imports accept local folders, `.zip` archives (with strict Zip-Slip sanitization), or standalone spritesheet `.webp`/`.png` files (auto-generating `pet.json`).
