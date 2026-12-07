---
name: pet
description: >-
  Manage the Agy Pet floating desktop companion: inspect status, list or switch
  installed pets, open the desktop Pet Manager window, import local Codex Pets
  or dsh-pet packs, search and install pets from the online community gallery,
  or toggle visibility and display settings.
---

# Agy Pet Management

Use the `agy-pet_pet` MCP server tools to fulfill the user's request concisely:

1. **Check status**: Call `get_pet_status` to report the active pet, current agent state, visibility, and whether the optional `reply-bridge` Sidecar is connected.
2. **List or switch pets**: Call `list_pets` to see all discovered pets (plugin-managed, `~/.codex/pets`, and `dsh-pet` packs), and `switch_pet` with a matching `query` to switch immediately.
3. **Open the desktop manager**: Call `open_pet_manager` when the user wants to visually preview pets, drag-and-drop import local packs, or adjust settings.
4. **Import a local pack**: Call `import_pet` with an absolute path to a folder, `.zip` archive, or `.webp`/`.png` spritesheet.
5. **Browse & install online Codex Pets**: Call `search_gallery_pets` with the user's keyword, show the top matches, and call `install_gallery_pet` once they pick one (or immediately if the user named a specific pet clearly).
6. **Display controls**: Call `toggle_pet_visibility` to show/hide the floating pet, or `update_pet_settings` to change `scale`, `opacity`, `alwaysOnTop`, `lockPosition`, `showBubble`, or `bubbleDurationMs`.
