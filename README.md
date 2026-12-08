<div align="center">

<img src="./assets/hero.png" alt="Agy Pet — Floating Desktop Companion for Antigravity" width="840" />

# Agy Pet

**A lightweight, transparent floating desktop companion plugin for [Antigravity](https://antigravity.google).**

**English** | [简体中文](./README.zh-CN.md)

[![Node.js >= 22.12](https://img.shields.io/badge/Node.js-%3E%3D22.12.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/Code_License-MIT-blue.svg)](./LICENSE)
[![Art License: CC BY-NC-SA 4.0](https://img.shields.io/badge/Icon_%26_Hero_Art-CC_BY--NC--SA_4.0-purple.svg)](https://creativecommons.org/licenses/by-nc-sa/4.0/)
[![Platform: Windows | macOS](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-0078D6)](#quick-start)

</div>

---

**Agy Pet** turns your Antigravity agent lifecycle into a living desktop buddy. It floats unobtrusively over your screen with pixel-accurate click-through transparency, reacts in real time as your agents think, code, review, wait, succeed, or error across multiple concurrent conversations, and stays out of your way until you need it.

> **Zero bundled third-party pet packs**: This repository intentionally ships **no** third-party character assets. On first launch, the pet appears in a minimal placeholder badge — click it to open **Pet Manager**, drag-and-drop a local pack, or one-click install community pets from the online gallery.

---

## Highlights

- **Real-Time Multi-Session State Sync**
  - Hooks directly into Antigravity's `SessionStart`, `PreInvocation`, `PostInvocation`, `PostToolUse`, and `Stop` lifecycle events with fail-open non-blocking reporting.
  - Displays decoupled stacked status bubbles above or below the pet (auto-flipping near the top edge with zero flicker) for every active conversation.
  - Persists active sessions across plugin reloads and reconciles live `ListConversations` run states so your pet immediately reflects in-progress chats even after a restart.
- **Dual-Ecosystem Asset Compatibility** _(see [Pet Formats & Discovery Guide](./docs/PET_FORMATS.md))_
  - **Codex Pets (`v1` `8×9` & `v2` `8×11`)**: Crisp transparent `<canvas>` renderer with empty-frame skipping, horizontal drag-run animations, and `v2` **16-direction cursor look** (including virtual look targets for Computer Use clicks).
  - **`dsh-pet` Transparent Video Packs**: Asset-only playback for VP9+Alpha `.webm` (Windows/Linux) and HEVC+Alpha / ProRes `.mov` (macOS) using double-buffered GPU pre-decoding (`requestVideoFrameCallback`) and fast-out / logarithmic ease-in swaps for ghost-free transitions — without pulling in external chat, voice, todo, or physics engines.
- **Standalone Pet Manager & Community Gallery**
  - No Codex CLI or DSH installation required. Import local **folders**, **`.zip` archives** (with Zip-Slip and size guardrails), or **single `.webp` / `.png` spritesheets** into `${PLUGIN_DATA}/pets/`.
  - Browse and one-click install from **`codexpet.top` (`awesome-codex-pet`)** and **`codex-pets.net`** (sorted newest-first by default), with built-in zero-dependency **HTTP / HTTPS / SOCKS5 proxy** and OS system proxy fallback.
  - Optionally auto-discovers existing `~/.codex/pets` and `~/.dsh/dsh-pet` directories in strictly **read-only** mode.
- **Thoughtful Desktop Polish**
  - Pixel-accurate alpha hit-testing so transparent areas never steal clicks.
  - Smooth, DPI-drift-free manual dragging with persisted screen-clamped coordinates, plus optional position lock and always-on-top toggle.
  - Click any status bubble (or double-click the pet) to jump straight back to the Antigravity window; `done` bubbles can auto-dismiss when you focus the matching workspace.
  - **Optional Inline Bubble Reply** _(Antigravity App)_: Enable the bundled `Agy Pet Reply Bridge` Sidecar to reply directly to finished conversations from the floating bubble.
  - **4 Switchable App Icons & 4 UI Languages**: Switch live between 3 Gemini-chan icon variants + Classic SVG (synced across tray, manager window, favicon, and Antigravity plugin list) and `简体中文` / `繁體中文` / `English` / `日本語`.
  - Built-in `/pet` slash skill and `agy-pet_pet` MCP tools so your agent can manage your pet on command.

---

## Quick Start

**Prerequisite**: **Node.js `>= 22.12.0`** · Primary target: **Windows** & **macOS** (Antigravity App, CLI, and IDE all drive pet states; the Reply Bridge Sidecar is Antigravity App only).

### Option 1 — Install from a Release Zip

Download and extract `agy-pet-v*.zip`, then run the platform installer:

```powershell
# Windows (PowerShell)
.\install.ps1
# Or pre-install Electron non-interactively:
.\install.ps1 -Yes
```

```bash
# macOS / Linux
chmod +x ./install.sh
./install.sh
# Or pre-install Electron non-interactively:
./install.sh --yes
```

### Option 2 — Build & Install from Source

```powershell
# 1. Install dependencies (optional mirror for faster Electron download in CN)
# $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm install

# 2. Build bundles and run full checks (typecheck + lint + tests)
npm run check

# 3. Install into ~/.gemini/config/plugins/agy-pet (prompts to pre-install Electron if missing)
npm run install:local
```

Alternatively, install directly with the Antigravity CLI:

```bash
npm run build
agy plugin install .
```

Then open **Antigravity → Plugins** and enable (or reload) **Agy Pet**. The MCP server automatically starts the loopback daemon and floating Electron pet window, and hooks start syncing agent status right away.

### Standalone Dev Mode (without Antigravity)

```bash
npm run dev:pet
```

---

## Electron Runtime & Proxy Support

Agy Pet keeps its plugin bundle lightweight by resolving the Electron runtime outside the zip in this exact order:

1. `AGY_PET_ELECTRON_PATH` environment variable (explicit binary path)
2. `<pluginRoot>/node_modules/electron`
3. `~/.agy-pet/electron` (overridable via `AGY_PET_HOME`)
4. Existing `~/.dsh/electron` (reused read-only if already installed)
5. Automatic download to `~/.agy-pet/electron` — tries the **official GitHub release** first, then automatically falls back to **`npmmirror`** (customizable via `AGY_PET_ELECTRON_MIRROR` or `ELECTRON_MIRROR`)

Both Electron downloads and online Community Gallery requests use a built-in zero-dependency proxy client:

- Respects `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` (case-insensitive) for `http://`, `https://`, `socks5://`, and `socks5h://`.
- Automatically falls back to the **OS system proxy** (Windows WinINet registry / macOS `scutil --proxy`) when no proxy environment variable is set.

---

## Pet Discovery & Asset Format Specification

Want to know how Agy Pet discovers external packs, how Codex `v1`/`v2` spritesheet rows map to agent states, how `dsh-pet` directory shapes (`Shape A / B / C`) and `workStatus[0..5]` work, or what Zip security limits apply?

👉 Read the full specification in **[docs/PET_FORMATS.md](./docs/PET_FORMATS.md)** ([简体中文版](./docs/PET_FORMATS.zh-CN.md)).

---

## Optional Inline Bubble Replies (Antigravity App)

By default, status bubbles are non-intrusive notifications — clicking one brings Antigravity to the foreground.

To reply to a completed session right from the floating bubble:

1. In **Antigravity App**, enable the bundled **`Agy Pet Reply Bridge`** Sidecar (`sidecars/reply-bridge/sidecar.json`).
2. Agy Pet automatically detects the local bridge and displays a single-line input box inside reply-ready bubbles; press **Enter** to send your follow-up message directly via `agentapi send-message`.

> Note: Inline reply is designed for text follow-ups. When an agent pauses on a native command-approval dialog or `ask_question` picker, click the bubble to jump back to Antigravity.

---

## `/pet` Skill & MCP Tools

Once enabled, you can type `/pet` (or ask Antigravity in natural language, e.g. _"switch my pet to ..."_ or _"search the pet gallery for cat"_). The `agy-pet_pet` MCP server exposes:

| Tool                    | Purpose                                                                                       |
| :---------------------- | :-------------------------------------------------------------------------------------------- |
| `get_pet_status`        | Inspect active pet, current agent state, visibility, and Reply Bridge status                  |
| `list_pets`             | List all discovered pets across managed, built-in, Codex, and `dsh-pet` sources               |
| `switch_pet`            | Switch the active pet by ID, slug, or fuzzy name query                                        |
| `open_pet_manager`      | Open the desktop Pet Manager window                                                           |
| `import_pet`            | Import a local folder, `.zip` archive, or `.webp`/`.png` spritesheet                          |
| `search_gallery_pets`   | Search the online Codex Pets community gallery                                                |
| `install_gallery_pet`   | Download and install a pet from the community gallery into managed storage                    |
| `toggle_pet_visibility` | Show, hide, or toggle the floating pet window                                                 |
| `update_pet_settings`   | Adjust `scale`, `opacity`, `alwaysOnTop`, `lockPosition`, `showBubble`, or `bubbleDurationMs` |

---

## Architecture & Security

```text
Antigravity Hooks ──► hook-reporter.mjs ──┐
Antigravity MCP   ──► mcp-server.mjs    ──┼──► Local Daemon (127.0.0.1 + 32B token)
Reply Sidecar     ──► reply-bridge.mjs  ──┘        │  HTTP + SSE
                                                   ▼
                                         Electron Desktop Shell
                                   ┌───────────────┴───────────────┐
                            Floating Pet Window          Decoupled Bubble Window
                           (Canvas / Dual Video)         (Multi-Session Stack)
                                                   + On-demand Pet Manager
```

- **Strict local isolation**: Daemon binds strictly to `127.0.0.1`, requires a per-process 32-byte random `x-agy-pet-token` on write endpoints, and rejects cross-site `Sec-Fetch-Site` requests.
- **Hardened Electron renderer**: `contextIsolation: true`, `nodeIntegration: false`, strict CSP, and zero `innerHTML` / `outerHTML` / `document.write` sinks on untrusted content.
- **Safe process & file handling**: All child processes (`window-focus`, `reply-bridge`) use `execFile` with argument arrays; all asset reads, zip extractions, and deletes are confined via `path.resolve` prefix checks.

---

## AI Usage Disclosure

Full transparency: this entire repository is a **100% purebred, industrial-strength vibe-coding masterpiece** — conceived and steered by a human waving vaguely at ideas, and written **from the very first bracket to the very last semicolon by AI** (specifically **Gemini 4 Neon w/ Antigravity**).

The nominal human "developer" attached to this repo has **zero clue** how the architecture works, why the state machine behaves the way it does, or what half these TypeScript files even contain. If you spot a bug, have an architectural question, or want to debate Electron DPI hacks — **please do not interrogate the nominal developer**, because they will just stare blankly at you and hand the microphone back to Gemini. Instead, **feel free to duplicate yourself!**

---

## Contribution

This project was built **strictly for personal use**. Any pull requests, issues, or feature requests you open will very likely sit peacefully unread unless the author happens to personally crave the exact same feature at that exact moment.

Better yet: if you are among the first wave of people stumbling across this repository, congratulations — you have arrived right after the author **completely obliterated their entire weekly Gemini quota** building it, meaning the author is currently sitting at 0% capacity and literally cannot fix a typo even if they wanted to.

So please, by all means, **feel free under the license to fork this repo and craft your own Enhanced, Pro, ProMax, Ultra (or Ultra Max Ti) edition!**

---

## License & Credits

- **Source code**: Released under the **[MIT License](./LICENSE)** (all runtime and build dependencies are MIT / Apache-2.0; zero GPL code included).
- **Gemini-chan Icons & Hero Artwork** (`assets/icons/*.png`, `assets/hero.png`):
  - The Gemini-chan character design is created by Bilibili **`@ZipZipPipe`**, generated with **GPT Image 2.6 Sunburst** under the direction of **Gemini 4 Neon**. These image assets are licensed under **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)**.
- **Third-Party Format Ecosystem Credits**:
  - Compatible with the **[Codex Pets](https://github.com/legeling/awesome-codex-pet)** spritesheet standard and community catalogs (**[codexpet.top](https://codexpet.top)** / **[codex-pets.net](https://codex-pets.net)**).
  - Compatible with **[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)** transparent video asset packs. All third-party pet packs remain the property of their respective authors and are not bundled in this repository.
