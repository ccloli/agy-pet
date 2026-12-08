# AGENTS.md — Agy Pet Development Guide

This repository contains **Agy Pet** (`agy-pet`), an Antigravity plugin that provides a lightweight transparent floating desktop companion reacting in real time to Antigravity agent lifecycle events.

> Note: Antigravity plugins only inject rules placed under `rules/`. This root `AGENTS.md` is strictly contributor/agent documentation for this repository and is not injected into end-user conversations.

## Architecture Overview

Agy Pet is composed of four decoupled layers:

1. **Plugin Integration Layer**
   - `plugin.json`: Antigravity plugin manifest (`name: "agy-pet"`, `displayName: "Agy Pet"`).
   - `hooks.json` + `src/hook-reporter.ts` (`dist/hook-reporter.mjs`): Zero-dependency synchronous hook reporter reading stdin JSON, posting state events to the local daemon with a short timeout (fail-open `{}` on error), never blocking agent execution.
   - `mcp_config.json` + `src/mcp-server.ts` (`dist/mcp-server.mjs`): Stdio MCP server launched automatically when the plugin is enabled. Ensures the local daemon + Electron desktop pet are running and exposes pet-management MCP tools.
   - `skills/pet/SKILL.md`: `/pet` slash command workflow.
   - `sidecars/reply-bridge/sidecar.json` + `src/reply-bridge.ts` (`dist/reply-bridge.mjs`): Optional Antigravity App sidecar forwarding text replies from the pet bubble via `agentapi send-message <conversationId> <text>`.
2. **Core Domain Layer (`src/core/`)**
   - Pure TypeScript modules with no Electron dependency, fully covered by `node:test`.
   - Multi-session state machine (`state-machine.ts`), JSON/JSONC config loader (`config.ts`), unified pet registry & importers (`pet-registry.ts`), binary PNG/WebP dimension reader (`image-meta.ts`), and community gallery client (`gallery.ts`).
3. **Local Daemon Layer (`src/daemon/`)**
   - Loopback-only (`127.0.0.1`) HTTP + SSE server (`server.ts`) authenticated with a per-process 32-byte random token (`x-agy-pet-token`).
   - Discovered by hooks and UI via `~/.agy-pet/runtime.json` (overridable via `AGY_PET_HOME`).
   - Cross-platform Antigravity foreground window activation (`window-focus.ts`) and Electron binary discovery (`electron-runtime.ts`).
4. **Electron Desktop UI Layer (`src/electron/` + `src/renderer/`)**
   - Compact frameless transparent always-on-top floating pet window (`pet.html` / `pet.ts`): manual drag-to-move with persisted screen-clamped coordinates, dual renderer (`<canvas>` for Codex Pets v1/v2 spritesheets including 16-direction cursor look; `<video>` for `dsh-pet` `.webm` animations), speech bubble with click-to-focus and optional text reply input.
   - On-demand Pet Manager window (`manager.html` / `manager.ts`): installed pet cards with live previews, native folder/zip/spritesheet import, online community Codex Pets gallery, and settings.

## Tech Stack & Engineering Standards

- **Runtime**: Node.js `>= 22.12.0` (ESM `"type": "module"`), TypeScript (`strict: true`), esbuild bundler, Electron desktop shell.
- **Browser Support Policy (Renderer UI)**: Target modern Chromium shipped with Electron (`>= 130`). Baseline Newly Available features (`light-dark()`, `@starting-style`, `transition-behavior: allow-discrete`, `<dialog>`, `color-scheme`) are safe natively; keep minimal progressive fallbacks (`prefers-color-scheme`, `prefers-reduced-motion`) with zero external polyfill dependencies.
- **Security Rules**:
  - Never use `innerHTML`, `outerHTML`, or `document.write` with untrusted input; always use `textContent` and `document.createElement`.
  - Electron windows must keep `contextIsolation: true`, `nodeIntegration: false`, and strict CSP.
  - All HTTP endpoints listen strictly on `127.0.0.1`, require `x-agy-pet-token` for write operations, reject cross-site `Sec-Fetch-Site`, and confine all file paths via `path.resolve` + prefix checks (including Zip-Slip protection on zip extraction).
  - Never execute shell commands with interpolated user input; use `execFile` with argument arrays (especially in `reply-bridge.ts` and `window-focus.ts`).
- **Asset Licensing & Boundaries**:
  - Do not bundle third-party desktop pet packs in this repository. Only app icons and README banner (`assets/logo.svg`, `assets/icon.png`, `assets/tray-icon.png`, `assets/icons/*.png`, `assets/hero.png` — Gemini-chan character design by Bilibili `@ZipZipPipe`, generated with GPT Image 2.6 Sunburst under Gemini 4 Neon's guidance, licensed under CC BY-NC-SA 4.0) ship with the repo by default (optional future built-in pets placed under `assets/pets/` or `assets/default-pet/` are auto-discovered by the registry).
  - External directories (`~/.codex/pets`, `~/.dsh/dsh-pet`) are strictly read-only discovery sources; delete operations are only permitted inside `${PLUGIN_DATA}/pets/`.

## Commands

- `npm run build` — Build all bundles (`dist/`) and copy static renderer HTML/CSS.
- `npm run typecheck` — Run TypeScript type check (`tsc --noEmit`).
- `npm run lint` — Run ESLint across `src/` and `scripts/`.
- `npm test` — Run unit and integration tests via `node --test`.
- `npm run dev:pet` — Start daemon + Electron pet window directly in standalone dev mode.

## Commit Convention

Use Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `refactor:`) with concise, focused commits per logical milestone.
