# Pet Discovery & Asset Format Specification

> **English** | [简体中文](./PET_FORMATS.zh-CN.md)

Agy Pet is **format-first** and intentionally bundles **no third-party character packs** in this repository. Instead, it discovers pets from local directories, imports local packs/archives/spritesheets into its own managed storage, and optionally installs community Codex Pets directly from online galleries.

This document specifies:

1. [Discovery Roots, Priority & Read-Only Boundaries](#1-discovery-roots-priority--read-only-boundaries)
2. [Codex Pets Format (`codex-v1` / `codex-v2`)](#2-codex-pets-format-codex-v1--codex-v2)
3. [`dsh-pet` Video Pack Format (`dsh-webm`)](#3-dsh-pet-video-pack-format-dsh-webm)
4. [Local Import Rules & Security Limits](#4-local-import-rules--security-limits)
5. [Online Community Gallery Sources](#5-online-community-gallery-sources)

---

## 1. Discovery Roots, Priority & Read-Only Boundaries

When the daemon builds the pet registry (`discoverAllPets`), it scans up to four sources in strict order. Every pet receives a scoped ID `<source>:<slug>` (with `dsh-` prefixed to `dsh-pet` slugs); duplicate IDs encountered later are skipped.

| Priority | Source Tag  | Directory / Root                                                                      | Config Toggle                       | Writable / Deletable?                            |
| :------- | :---------- | :------------------------------------------------------------------------------------ | :---------------------------------- | :----------------------------------------------- |
| 1        | `builtin`   | `<pluginRoot>/assets/default-pet` and `<pluginRoot>/assets/pets/*` (optional)         | Always checked if present           | **Read-only**                                    |
| 2        | `managed`   | `${PLUGIN_DATA}/pets/*` (default `~/.agy-pet/pets/*`, overridable via `AGY_PET_HOME`) | Always enabled                      | **Read/Write** (import, gallery install, delete) |
| 3        | `codex-dir` | `$CODEX_HOME/pets/*` (default `~/.codex/pets/*`)                                      | `discoverCodexDir` (default `true`) | **Strictly read-only**                           |
| 4        | `dsh-dir`   | `$DSH_HOME/dsh-pet` (default `~/.dsh/dsh-pet`) + every path in `customDshPaths`       | `discoverDshDir` (default `true`)   | **Strictly read-only**                           |

### Safety Boundaries

- **External directories are never modified or deleted.** Deleting a pet in the UI or via API is strictly limited to `source === 'managed'` paths verified inside `${PLUGIN_DATA}/pets/` via `path.resolve` prefix checks.
- **No external installation required.** You do **not** need Codex CLI or DSH installed to use Codex Pets or `dsh-pet` packs — you can import them directly into `${PLUGIN_DATA}/pets/` or install Codex Pets from the built-in gallery.
- **Asset path confinement.** All renderer requests to `/assets/pet/:id/*` are resolved against the pet's `rootDir` (or `animationDirs` for `dsh-pet`) and rejected if any path traversal or null byte is detected.

---

## 2. Codex Pets Format (`codex-v1` / `codex-v2`)

Compatible with the community [Codex Pets](https://github.com/legeling/awesome-codex-pet) spritesheet standard. Rendered on a transparent `<canvas>` with pixel-accurate alpha hit-testing (transparent areas remain click-through).

### 2.1 Directory Layout

```text
my-codex-pet/
├── pet.json            # Optional metadata (JSON / JSONC supported)
└── spritesheet.webp    # Required: spritesheet.webp or spritesheet.png (or custom spritesheetPath)
```

> If `pet.json` is omitted, Agy Pet falls back to the directory name as both `slug` and `displayName`, checks `spritesheet.webp` then `spritesheet.png`, and automatically infers `v1` vs `v2` from the image height.

### 2.2 `pet.json` Schema

All fields are optional; JSONC comments and trailing commas are tolerated.

```jsonc
{
  // Unique slug (sanitized to [a-z0-9._-]); defaults to folder name
  "id": "my-pet",
  // Display name shown in Pet Manager (falls back to "name", then folder name)
  "displayName": "My Pet",
  // Optional short description
  "description": "A cozy floating coding buddy",
  // 1 = 8x9 grid (standard), 2 = 8x11 grid (adds 16-direction cursor look)
  // If omitted, inferred from image height: Math.round(height / 208) >= 11 ? 2 : 1
  "spriteVersionNumber": 2,
  // Relative path inside the pet folder (defaults to spritesheet.webp -> spritesheet.png)
  "spritesheetPath": "spritesheet.webp",
}
```

### 2.3 Spritesheet Grid & Row Mapping

- **Supported image formats**: PNG and WebP (dimensions are read directly from binary headers, including VP8, VP8L, and VP8X WebP chunks).
- **Grid dimensions**:
  - **v1 (`codex-v1`)**: `8 columns × 9 rows` (canonical size `1536 × 1872`, cell `192 × 208`).
  - **v2 (`codex-v2`)**: `8 columns × 11 rows` (canonical size `1536 × 2288`, cell `192 × 208`).
  - Non-standard resolutions are automatically scaled by `cellWidth = floor(imageWidth / 8)` and `cellHeight = floor(imageHeight / rows)`.
- **Empty frame skipping**: Completely transparent cells in a row are automatically skipped during playback, so rows may have fewer than 8 populated frames.

|      Row Index       | Semantic Animation       | When Agy Pet Plays It                                                                                                                                                                                                    |
| :------------------: | :----------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|         `0`          | Idle                     | No active Antigravity session (`idle`)                                                                                                                                                                                   |
|         `1`          | Run right                | Dragging the pet horizontally to the right                                                                                                                                                                               |
|         `2`          | Run left                 | Dragging the pet horizontally to the left                                                                                                                                                                                |
|         `3`          | Wave / greeting          | Clicking the pet, or on `SessionStart` greeting burst                                                                                                                                                                    |
|         `4`          | Done / celebrate         | Agent completes a turn (`done`)                                                                                                                                                                                          |
|         `5`          | Error / alert            | Session reports an error (`error`)                                                                                                                                                                                       |
|         `6`          | Waiting / attention      | Agent waits for user input or approval (`waiting`)                                                                                                                                                                       |
|         `7`          | Thinking / working       | Agent is reasoning or executing tools (`thinking`, `working`)                                                                                                                                                            |
|         `8`          | Review / inspect         | Agent is reading/searching files (`review`)                                                                                                                                                                              |
| `9`–`10` _(v2 only)_ | 16-direction cursor look | Smoothly tracks the mouse cursor (or virtual Computer Use click target) while `idle` when `cursorLook` is enabled; 16 clockwise sectors starting from `-π/2` (12 o'clock): row `9` cols `0..7` then row `10` cols `0..7` |

---

## 3. `dsh-pet` Video Pack Format (`dsh-webm`)

Asset-level compatibility with transparent video packs from the [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) ecosystem. Agy Pet consumes **only the animation configuration and video assets** — it does **not** load chat bots, voice modules, todo managers, or physics engines.

Playback uses a double-buffered `<video>` stack with GPU pre-decode (`requestVideoFrameCallback`), fast-out / logarithmic ease-in transitions to prevent ghosting or frame flash, and pixel-level alpha hit-testing.

### 3.1 Supported Directory Shapes

Agy Pet recognizes three directory layouts (both during external discovery and local folder/zip import):

#### Shape A — Package Layout

```text
my-dsh-pack/
└── assets/                  # Also supports nested dsh-pet/assets/
    ├── config.jsonc
    ├── logo.png             # Optional avatar (logo.png | avatar.webp | avatar.png | main-character.png)
    ├── webm/                # Transparent VP9+Alpha .webm clips (preferred on Windows/Linux)
    │   ├── idle.webm
    │   └── ...
    └── mov/                 # Transparent HEVC+Alpha / ProRes 4444 .mov clips (preferred on macOS)
        └── ...
```

#### Shape B — `$DSH_HOME/dsh-pet` User Root Layout

```text
~/.dsh/dsh-pet/
├── main-config.jsonc
├── main-animation/
│   ├── webm/                # Or mov/, or flat *.webm / *.mov directly inside main-animation/
│   └── ...
└── pet/
    ├── neko-config.jsonc    # Any <name>-config.json or <name>-config.jsonc
    ├── neko-avatar.png      # Optional <name>-avatar.{png,webp,jpg,jpeg,svg}
    └── neko-animation/
        ├── webm/
        └── ...
```

#### Shape C — Flat Pack Directory

```text
my-flat-dsh-pet/
├── config.jsonc             # Or <name>-config.json / <name>-config.jsonc
├── avatar.png               # Optional logo/avatar/*-avatar.{png,webp,jpg,jpeg,svg}
├── webm/                    # Also searches mov/, animation/, *-animation/, *-animation/webm/, and root dir
│   ├── standby.webm
│   └── ...
```

### 3.2 `config.jsonc` Fields Consumed by Agy Pet

Animation names are file **stems without extension** (e.g., `"thinking_01"` resolves to `thinking_01.webm` or `thinking_01.mov`). Unknown extra fields from full `dsh-pet` configs are safely ignored.

```jsonc
{
  // Optional display name (uses pets[0].name if present, otherwise folder/prefix name)
  "pets": [{ "id": "main", "name": "My Video Pet" }],
  "animations": {
    // Looping idle clips (string or string[]). If none exist on disk, falls back to the first available video.
    "idle": ["idle_01", "idle_02"],
    // One-shot clips played when clicking the pet
    "clicks": ["wave", "happy"],
    // Clips played while dragging the pet
    "drag": ["dangle"],
    // Optional weighted idle random actions (controlled by Settings -> dshRandomAnimations)
    "categories": [
      {
        "id": "relax",
        "weight": 10,
        "actions": ["yawn", "stretch"],
        "noMirror": true,
      },
    ],
    "events": {
      // Fixed 6-slot index array mapping Antigravity agent states (each slot: string or string[])
      "workStatus": [
        ["thinking_01"], // [0] thinking
        ["typing_01", "code_02"], // [1] working
        ["reading_01"], // [2] review
        ["waiting_01"], // [3] waiting
        ["celebrate_01"], // [4] done (one-shot, then returns to idle)
        ["panic_01"], // [5] error (one-shot, then returns to idle)
      ],
    },
  },
  "animationWeights": {
    // Base weight for returning to `idle` clips vs picking from `categories` (default: 20)
    "idle": 20,
  },
}
```

### 3.3 `workStatus` Slot Mapping & Platform Codec Selection

| `workStatus` Index | Agy Pet State | Playback Behavior                                     |
| :----------------: | :------------ | :---------------------------------------------------- |
|       `[0]`        | `thinking`    | Loops / rotates while agent is thinking               |
|       `[1]`        | `working`     | Loops / rotates while agent executes tools            |
|       `[2]`        | `review`      | Loops / rotates while agent reads/searches files      |
|       `[3]`        | `waiting`     | Loops / rotates while waiting for user action         |
|       `[4]`        | `done`        | Plays once when turn finishes, then returns to `idle` |
|       `[5]`        | `error`       | Plays once on error, then returns to `idle`           |

- Any missing or empty slot automatically falls back to `animations.idle`.
- **Codec priority**: On **Windows** and **Linux**, `.webm` is requested first with automatic `.mov` fallback; on **macOS**, `.mov` is requested first with `.webm` fallback.

---

## 4. Local Import Rules & Security Limits

You can import pets via the **Pet Manager** (drag-and-drop or native file/folder picker) or the `import_pet` MCP tool. Imported packs are copied into `${PLUGIN_DATA}/pets/<unique-slug>/` and become `managed` (removable) pets.

| Input Type                  | Behavior                                                                                                                                                                                          |
| :-------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Folder**                  | Validates that it contains either a Codex Pet or a `dsh-pet` pack (Shape A/B/C), then copies into `${PLUGIN_DATA}/pets/<slug>/`.                                                                  |
| **`.zip` archive**          | Extracts into `${PLUGIN_DATA}/pets/<slug>/` (automatically stripping a single shared top-level folder if present) and validates Codex or `dsh-pet` structure. Cleans up automatically on failure. |
| **Single `.webp` / `.png`** | Reads image dimensions, auto-infers Codex `v1` or `v2`, generates `pet.json`, and saves `spritesheet.<ext>` into `${PLUGIN_DATA}/pets/<slug>/`.                                                   |

### Zip Extraction Guardrails

- **Maximum entries**: `1,000` files per archive.
- **Maximum uncompressed size**: `150 MiB` total.
- **Zip-Slip protection**: Any entry with leading `/`, `..` traversal segments, Windows drive prefixes (`C:`), or resolved output outside the target directory is rejected immediately and temporary files are removed.

---

## 5. Online Community Gallery Sources

The **Community Gallery** tab in Pet Manager (and the `search_gallery_pets` / `install_gallery_pet` MCP tools) lets you browse and one-click install Codex Pets into `${PLUGIN_DATA}/pets/`.

| Source ID              | Name                               | Endpoint                                                                                                                                        |
| :--------------------- | :--------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| `codexpet` _(default)_ | `codexpet.top (awesome-codex-pet)` | Index: `https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main/pets.json` (fallback: GitHub raw); Stats: `https://codexpet.top/stats.json` |
| `codex-pets`           | `codex-pets.net`                   | API: `https://codex-pets.net/api/pets`                                                                                                          |

- **Sorting**: Defaults to `newest` (also supports `popular` and `name`).
- **Custom index URL**: Can be overridden via `galleryIndexUrl` in `${PLUGIN_DATA}/config.json`.
- **Proxy support**: Honors `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` (HTTP, HTTPS, SOCKS5/5h) and automatically falls back to OS system proxy settings (Windows WinINet / macOS `scutil`).
- **Offline / privacy switch**: Set `galleryEnabled: false` in **Settings → Advanced** to disable all gallery network requests completely.
