import './bridge-types.ts';
import { getAppIconMeta, isAppIconId } from '../core/app-icons.ts';
import { isAppLanguage, resolveLocale, t, type MessageKey } from '../core/i18n.ts';
import type {
  AppConfig,
  AppIconId,
  AppLanguage,
  DaemonSnapshot,
  GalleryEntry,
  GallerySortMode,
  GallerySourceId,
  Locale,
  PetRecord,
} from '../core/types.ts';

let daemonUrl = '';
let daemonToken = '';
let platform: NodeJS.Platform = 'win32';
let snapshot: DaemonSnapshot | null = null;
let currentLocale: Locale = resolveLocale('auto', navigator.language);
let galleryLoaded = false;
let pendingDeletePet: PetRecord | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const toastEl = document.getElementById('toast') as HTMLElement;
const petGridEl = document.getElementById('pet-grid') as HTMLElement;
const petsEmptyEl = document.getElementById('pets-empty') as HTMLElement;
const dropzoneEl = document.getElementById('dropzone') as HTMLElement;

const tabGalleryEl = document.getElementById('tab-gallery') as HTMLButtonElement;
const gallerySearchEl = document.getElementById('gallery-search') as HTMLInputElement;
const gallerySourceEl = document.getElementById('gallery-source') as HTMLSelectElement;
const gallerySortEl = document.getElementById('gallery-sort') as HTMLSelectElement;
const gallerySourceNoteEl = document.getElementById('gallery-source-note') as HTMLElement;
const galleryGridEl = document.getElementById('gallery-grid') as HTMLElement;
const galleryStatusEl = document.getElementById('gallery-status') as HTMLElement;

const brandLogoEl = document.getElementById('brand-logo') as HTMLImageElement | null;
const appFaviconEl = document.getElementById('app-favicon') as HTMLLinkElement | null;
const cfgAppIconEl = document.getElementById('cfg-app-icon') as HTMLElement;
const cfgLanguageEl = document.getElementById('cfg-language') as HTMLSelectElement;
const cfgScaleEl = document.getElementById('cfg-scale') as HTMLInputElement;
const valScaleEl = document.getElementById('val-scale') as HTMLElement;
const cfgOpacityEl = document.getElementById('cfg-opacity') as HTMLInputElement;
const valOpacityEl = document.getElementById('val-opacity') as HTMLElement;
const cfgBubbleSecEl = document.getElementById('cfg-bubble-sec') as HTMLInputElement;
const valBubbleSecEl = document.getElementById('val-bubble-sec') as HTMLElement;
const cfgVisibleEl = document.getElementById('cfg-visible') as HTMLInputElement;
const cfgShowTrayEl = document.getElementById('cfg-show-tray') as HTMLInputElement;
const cfgTopEl = document.getElementById('cfg-top') as HTMLInputElement;
const cfgLockEl = document.getElementById('cfg-lock') as HTMLInputElement;
const cfgBubbleEl = document.getElementById('cfg-bubble') as HTMLInputElement;
const cfgAutoHideDoneEl = document.getElementById('cfg-auto-hide-done') as HTMLInputElement;
const cfgDismissOnFocusEl = document.getElementById('cfg-dismiss-on-focus') as HTMLInputElement;
const cfgCursorLookEl = document.getElementById('cfg-cursor-look') as HTMLInputElement;
const cfgDshRandomEl = document.getElementById('cfg-dsh-random') as HTMLInputElement;
const cfgDiscoverCodexEl = document.getElementById('cfg-discover-codex') as HTMLInputElement;
const cfgDiscoverDshEl = document.getElementById('cfg-discover-dsh') as HTMLInputElement;
const cfgGalleryEnabledEl = document.getElementById('cfg-gallery-enabled') as HTMLInputElement;
const cfgGallerySourceEl = document.getElementById('cfg-gallery-source') as HTMLSelectElement;
const customDshListEl = document.getElementById('custom-dsh-list') as HTMLUListElement;
const replyBridgeStatusEl = document.getElementById('reply-bridge-status') as HTMLElement;
const updateVersionPillEl = document.getElementById('update-version-pill') as HTMLElement;
const updateStatusTextEl = document.getElementById('update-status-text') as HTMLElement;
const btnCheckUpdateEl = document.getElementById('btn-check-update') as HTMLButtonElement;
const btnApplyUpdateEl = document.getElementById('btn-apply-update') as HTMLButtonElement;

interface UpdateCheckApiResponse {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  canSelfUpdate: boolean;
  releaseUrl: string;
  assetName: string;
  assetUrl: string;
}

let pendingUpdateAssetUrl = '';

const deleteDialog = document.getElementById('confirm-delete-dialog') as HTMLDialogElement;
const deleteDescEl = document.getElementById('confirm-delete-desc') as HTMLElement;

const SOURCE_LABEL_KEYS: Record<PetRecord['source'], MessageKey> = {
  builtin: 'pets.source.builtin',
  managed: 'pets.source.managed',
  'codex-dir': 'pets.source.codex-dir',
  'dsh-dir': 'pets.source.dsh-dir',
};

const FORMAT_LABELS: Record<PetRecord['format'], string> = {
  'codex-v1': 'Codex v1',
  'codex-v2': 'Codex v2',
  'dsh-webm': 'dsh-pet WebM',
};

function tr(key: MessageKey, vars?: Record<string, string | number>): string {
  return t(currentLocale, key, vars);
}

function applyTranslations(locale: Locale): void {
  currentLocale = locale;
  document.documentElement.lang = locale;
  document.title = tr('app.managerTitle');

  for (const el of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
    const key = el.dataset.i18n as MessageKey | undefined;
    if (key) el.textContent = tr(key);
  }
  for (const el of document.querySelectorAll<HTMLInputElement>('[data-i18n-placeholder]')) {
    const key = el.dataset.i18nPlaceholder as MessageKey | undefined;
    if (key) el.placeholder = tr(key);
  }
  for (const el of document.querySelectorAll<HTMLElement>('[data-i18n-aria]')) {
    const key = el.dataset.i18nAria as MessageKey | undefined;
    if (key) el.setAttribute('aria-label', tr(key));
  }
}

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 3000);
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('x-agy-pet-token', daemonToken);
  if (init.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const resp = await fetch(`${daemonUrl}${path}`, { ...init, headers });
  const data = (await resp.json()) as T & { ok?: boolean; error?: string };
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || tr('common.requestFailed', { status: resp.status }));
  }
  return data;
}

function assetUrl(petId: string, relPath: string): string {
  const encodedId = encodeURIComponent(petId);
  const encodedRel = relPath
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
  return `${daemonUrl}/assets/pet/${encodedId}/${encodedRel}?token=${encodeURIComponent(daemonToken)}`;
}

function createBadge(text: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'badge';
  span.textContent = text;
  return span;
}

function buildPetPreview(pet: PetRecord): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'pet-preview';

  if (pet.codex) {
    const canvas = document.createElement('canvas');
    canvas.width = pet.codex.cellWidth;
    canvas.height = pet.codex.cellHeight;
    const context = canvas.getContext('2d');
    const img = new Image();
    img.onload = () => {
      context?.drawImage(
        img,
        0,
        0,
        pet.codex!.cellWidth,
        pet.codex!.cellHeight,
        0,
        0,
        canvas.width,
        canvas.height,
      );
    };
    img.src = assetUrl(pet.id, pet.codex.spritesheetFile);
    wrap.appendChild(canvas);
    return wrap;
  }

  if (pet.dsh) {
    if (pet.dsh.avatarFile) {
      const img = document.createElement('img');
      img.alt = pet.name;
      img.src = assetUrl(pet.id, pet.dsh.avatarFile);
      wrap.appendChild(img);
      return wrap;
    }
    const firstIdle = pet.dsh.idle[0];
    if (firstIdle) {
      const video = document.createElement('video');
      video.muted = true;
      video.loop = true;
      video.autoplay = true;
      video.playsInline = true;
      const ext = platform === 'darwin' ? '.mov' : '.webm';
      video.src = assetUrl(pet.id, `anim/${firstIdle}${ext}`);
      wrap.appendChild(video);
      return wrap;
    }
  }

  const fallback = document.createElement('span');
  fallback.className = 'muted';
  fallback.textContent = tr('pets.noPreview');
  wrap.appendChild(fallback);
  return wrap;
}

function renderMyPets(snap: DaemonSnapshot): void {
  petGridEl.replaceChildren();
  petsEmptyEl.hidden = snap.pets.length > 0;

  for (const pet of snap.pets) {
    const isActive = pet.id === snap.config.activePetId;
    const card = document.createElement('article');
    card.className = isActive ? 'pet-card is-active' : 'pet-card';

    card.appendChild(buildPetPreview(pet));

    const meta = document.createElement('div');
    meta.className = 'pet-meta';

    const nameEl = document.createElement('div');
    nameEl.className = 'pet-name';
    nameEl.textContent = pet.name;
    nameEl.title = pet.name;
    meta.appendChild(nameEl);

    const descEl = document.createElement('div');
    descEl.className = 'pet-desc';
    descEl.textContent = pet.description || pet.id;
    descEl.title = pet.description || pet.id;
    meta.appendChild(descEl);

    const badges = document.createElement('div');
    badges.className = 'badges';
    badges.appendChild(createBadge(FORMAT_LABELS[pet.format]));
    badges.appendChild(createBadge(tr(SOURCE_LABEL_KEYS[pet.source])));
    meta.appendChild(badges);

    card.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const useBtn = document.createElement('button');
    useBtn.type = 'button';
    useBtn.className = isActive ? 'btn' : 'btn primary';
    useBtn.textContent = isActive ? tr('pets.inUse') : tr('pets.use');
    useBtn.disabled = isActive;
    useBtn.addEventListener('click', async () => {
      try {
        await apiFetch('/api/pets/select', {
          method: 'POST',
          body: JSON.stringify({ petId: pet.id }),
        });
        showToast(tr('pets.switched', { name: pet.name }));
      } catch (err) {
        showToast(err instanceof Error ? err.message : tr('pets.switchFailed'));
      }
    });
    actions.appendChild(useBtn);

    if (pet.removable) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn';
      delBtn.textContent = tr('pets.delete');
      delBtn.addEventListener('click', () => {
        pendingDeletePet = pet;
        deleteDescEl.textContent = tr('dialog.deleteDesc', { name: pet.name });
        deleteDialog.showModal();
      });
      actions.appendChild(delBtn);
    }

    card.appendChild(actions);
    petGridEl.appendChild(card);
  }
}

function syncRangeVisual(el: HTMLInputElement, valueText: string): void {
  el.style.setProperty('--attr-min', el.min || '0');
  el.style.setProperty('--attr-max', el.max || '100');
  el.style.setProperty('--control-value', el.value);
  el.setAttribute('aria-valuetext', valueText);
}

function applyAppIconChrome(iconId: AppIconId): void {
  const meta = getAppIconMeta(iconId);
  if (brandLogoEl && brandLogoEl.getAttribute('src') !== meta.rendererSrc) {
    brandLogoEl.src = meta.rendererSrc;
  }
  if (appFaviconEl) {
    appFaviconEl.type = meta.mimeType;
    if (appFaviconEl.getAttribute('href') !== meta.rendererSrc) {
      appFaviconEl.href = meta.rendererSrc;
    }
  }
  for (const input of cfgAppIconEl.querySelectorAll<HTMLInputElement>('input[name="appIcon"]')) {
    input.checked = input.value === meta.id;
  }
}

function renderSettings(snap: DaemonSnapshot): void {
  const c = snap.config;
  applyAppIconChrome(c.appIcon);
  cfgLanguageEl.value = c.language ?? 'auto';
  const scaleText = `${Math.round(c.scale * 100)}%`;
  cfgScaleEl.value = String(c.scale);
  valScaleEl.textContent = scaleText;
  syncRangeVisual(cfgScaleEl, scaleText);

  const opacityText = `${Math.round(c.opacity * 100)}%`;
  cfgOpacityEl.value = String(c.opacity);
  valOpacityEl.textContent = opacityText;
  syncRangeVisual(cfgOpacityEl, opacityText);

  const sec = Math.round(c.bubbleDurationMs / 1000);
  const secText = `${sec}s`;
  cfgBubbleSecEl.value = String(sec);
  valBubbleSecEl.textContent = secText;
  syncRangeVisual(cfgBubbleSecEl, secText);

  cfgVisibleEl.checked = c.visible;
  cfgShowTrayEl.checked = c.showTrayIcon;
  cfgTopEl.checked = c.alwaysOnTop;
  cfgLockEl.checked = c.lockPosition;
  cfgBubbleEl.checked = c.showBubble;
  cfgAutoHideDoneEl.checked = c.autoHideDoneBubble;
  cfgDismissOnFocusEl.checked = c.dismissDoneOnHostFocus;
  cfgCursorLookEl.checked = c.cursorLook;
  cfgDshRandomEl.checked = c.dshRandomAnimations;
  cfgDiscoverCodexEl.checked = c.discoverCodexDir;
  cfgDiscoverDshEl.checked = c.discoverDshDir;
  cfgGalleryEnabledEl.checked = c.galleryEnabled;
  cfgGallerySourceEl.value = c.gallerySource;
  cfgGallerySourceEl.disabled = !c.galleryEnabled;
  gallerySourceEl.value = c.gallerySource;
  gallerySortEl.value = c.gallerySort;
  tabGalleryEl.hidden = !c.galleryEnabled;
  if (!c.galleryEnabled) {
    galleryLoaded = false;
    if (tabGalleryEl.classList.contains('is-active')) {
      activateTab('pets');
    }
  }

  customDshListEl.replaceChildren();
  if (c.customDshPaths.length === 0) {
    const emptyLi = document.createElement('li');
    emptyLi.className = 'path-item is-empty';
    emptyLi.textContent = tr('settings.noCustomDirs');
    customDshListEl.appendChild(emptyLi);
  }
  for (const dirPath of c.customDshPaths) {
    const li = document.createElement('li');
    li.className = 'path-item';
    const text = document.createElement('span');
    text.className = 'path-text';
    text.textContent = dirPath;
    text.title = dirPath;
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'btn small';
    rmBtn.textContent = tr('settings.remove');
    rmBtn.addEventListener('click', () => {
      const nextPaths = (snapshot?.config.customDshPaths ?? []).filter((p) => p !== dirPath);
      void patchConfig({ customDshPaths: nextPaths });
    });
    li.appendChild(text);
    li.appendChild(rmBtn);
    customDshListEl.appendChild(li);
  }

  replyBridgeStatusEl.textContent = snap.replyBridgeAvailable
    ? tr('settings.replyConnected')
    : tr('settings.replyDisabled');
  replyBridgeStatusEl.className = snap.replyBridgeAvailable
    ? 'status-pill status-ok'
    : 'status-pill';
}

async function patchConfig(patch: Partial<AppConfig>): Promise<void> {
  try {
    await apiFetch('/api/config', { method: 'PATCH', body: JSON.stringify(patch) });
  } catch (err) {
    showToast(err instanceof Error ? err.message : tr('settings.saveFailed'));
  }
}

async function importLocalPath(path: string): Promise<void> {
  try {
    const res = await apiFetch<{ pet: PetRecord }>('/api/pets/import', {
      method: 'POST',
      body: JSON.stringify({ path, activate: true }),
    });
    showToast(tr('pets.imported', { name: res.pet.name }));
  } catch (err) {
    showToast(err instanceof Error ? err.message : tr('pets.importFailed'));
  }
}

function buildGalleryPreview(item: GalleryEntry): HTMLElement {
  const preview = document.createElement('div');
  preview.className = 'pet-preview';

  // Prefer lightweight single-frame poster image when available (e.g. codex-pets.net)
  if (item.posterUrl) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = item.name;
    img.draggable = false;
    img.onerror = () => {
      preview.replaceChildren();
      const fallback = document.createElement('span');
      fallback.className = 'muted';
      fallback.textContent = tr('gallery.previewFailed');
      preview.appendChild(fallback);
    };
    img.src = item.posterUrl;
    preview.appendChild(img);
    return preview;
  }

  const canvas = document.createElement('canvas');
  canvas.width = 192;
  canvas.height = 208;
  canvas.setAttribute('aria-label', item.name);
  preview.appendChild(canvas);

  const loadIntoCanvas = (): void => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const rows = item.version === 2 ? 11 : 9;
      const cellW = Math.max(1, Math.floor(img.naturalWidth / 8));
      const cellH = Math.max(1, Math.floor(img.naturalHeight / rows));
      canvas.width = cellW;
      canvas.height = cellH;
      const context = canvas.getContext('2d');
      context?.drawImage(img, 0, 0, cellW, cellH, 0, 0, cellW, cellH);
    };
    img.onerror = () => {
      preview.replaceChildren();
      const fallback = document.createElement('span');
      fallback.className = 'muted';
      fallback.textContent = tr('gallery.previewFailed');
      preview.appendChild(fallback);
    };
    img.src = item.spritesheetUrl;
  };

  if ('IntersectionObserver' in window) {
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          obs.disconnect();
          loadIntoCanvas();
        }
      },
      { rootMargin: '120px' },
    );
    obs.observe(preview);
  } else {
    loadIntoCanvas();
  }

  return preview;
}

interface GalleryApiResponse {
  items: GalleryEntry[];
  total?: number;
  sourceInfo?: { attribution: string; name: string; homepageUrl: string };
}

async function loadGallery(query: string): Promise<void> {
  galleryGridEl.replaceChildren();
  if (snapshot && !snapshot.config.galleryEnabled) {
    gallerySourceNoteEl.hidden = true;
    galleryStatusEl.textContent = tr('gallery.disabledNotice');
    galleryStatusEl.hidden = false;
    return;
  }
  galleryStatusEl.textContent = tr('gallery.loading');
  galleryStatusEl.hidden = false;

  const source = (gallerySourceEl.value ||
    snapshot?.config.gallerySource ||
    'codexpet') as GallerySourceId;
  const sort = (gallerySortEl.value || snapshot?.config.gallerySort || 'newest') as GallerySortMode;

  try {
    const params = new URLSearchParams({ q: query, source, sort });
    const data = await apiFetch<GalleryApiResponse>(`/api/gallery?${params.toString()}`);
    galleryLoaded = true;
    if (data.sourceInfo) {
      gallerySourceNoteEl.textContent = tr('gallery.sourceLine', {
        source: data.sourceInfo.attribution,
        total: data.total ?? data.items.length,
      });
      gallerySourceNoteEl.hidden = false;
    } else {
      gallerySourceNoteEl.hidden = true;
    }
    const list = data.items.slice(0, 60);
    if (list.length === 0) {
      galleryStatusEl.textContent = tr('gallery.empty');
      return;
    }
    galleryStatusEl.hidden = true;

    for (const item of list) {
      const card = document.createElement('article');
      card.className = 'pet-card';

      card.appendChild(buildGalleryPreview(item));

      const meta = document.createElement('div');
      meta.className = 'pet-meta';

      const nameEl = document.createElement('div');
      nameEl.className = 'pet-name';
      nameEl.textContent = item.localizedName ? `${item.localizedName} · ${item.name}` : item.name;
      meta.appendChild(nameEl);

      const descEl = document.createElement('div');
      descEl.className = 'pet-desc';
      descEl.textContent = `by ${item.author}`;
      meta.appendChild(descEl);

      const badges = document.createElement('div');
      badges.className = 'badges';
      badges.appendChild(createBadge(`Codex v${item.version}`));
      if (typeof item.installs === 'number' && item.installs > 0) {
        badges.appendChild(createBadge(`↓ ${item.installs}`));
      }
      if (typeof item.likes === 'number' && item.likes > 0) {
        badges.appendChild(createBadge(`♥ ${item.likes}`));
      }
      meta.appendChild(badges);
      card.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'card-actions';
      const installBtn = document.createElement('button');
      installBtn.type = 'button';
      installBtn.className = item.installed ? 'btn' : 'btn primary';
      installBtn.textContent = item.installed ? tr('gallery.reinstall') : tr('gallery.install');
      installBtn.addEventListener('click', async () => {
        installBtn.disabled = true;
        installBtn.textContent = tr('gallery.downloading');
        try {
          const res = await apiFetch<{ pet: PetRecord }>('/api/gallery/install', {
            method: 'POST',
            body: JSON.stringify({ entry: item, activate: true }),
          });
          showToast(tr('gallery.installedToast', { name: res.pet.name }));
          installBtn.textContent = tr('gallery.installed');
          installBtn.className = 'btn';
        } catch (err) {
          showToast(err instanceof Error ? err.message : tr('gallery.installFailed'));
          installBtn.textContent = tr('gallery.retryInstall');
        } finally {
          installBtn.disabled = false;
        }
      });
      actions.appendChild(installBtn);
      card.appendChild(actions);

      galleryGridEl.appendChild(card);
    }
  } catch (err) {
    galleryStatusEl.textContent =
      err instanceof Error
        ? tr('gallery.loadFailed', { error: err.message })
        : tr('gallery.loadError');
  }
}

function applySnapshot(next: DaemonSnapshot): void {
  const prevLocale = currentLocale;
  snapshot = next;
  const nextLocale = resolveLocale(next.config.language, navigator.language);
  applyTranslations(nextLocale);
  if (next.pluginVersion) {
    updateVersionPillEl.textContent = `v${next.pluginVersion}`;
  }
  renderMyPets(next);
  renderSettings(next);
  if (galleryLoaded && prevLocale !== nextLocale) {
    void loadGallery(gallerySearchEl.value);
  }
}

function connectSse(): void {
  const es = new EventSource(`${daemonUrl}/api/events?token=${encodeURIComponent(daemonToken)}`);
  es.addEventListener('snapshot', (e) => {
    try {
      applySnapshot(JSON.parse((e as MessageEvent<string>).data) as DaemonSnapshot);
    } catch {
      // ignore
    }
  });
  es.onerror = () => {
    es.close();
    setTimeout(connectSse, 1500);
  };
}

// Tab switching
function activateTab(target: string): void {
  for (const other of document.querySelectorAll<HTMLButtonElement>('.tab')) {
    const active = other.dataset.tab === target;
    other.classList.toggle('is-active', active);
    other.setAttribute('aria-selected', String(active));
  }
  for (const panel of document.querySelectorAll<HTMLElement>('.panel')) {
    panel.hidden = panel.id !== `panel-${target}`;
  }
  if (target === 'gallery' && !galleryLoaded) {
    void loadGallery(gallerySearchEl.value);
  }
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('.tab')) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    if (target) activateTab(target);
  });
}

// Toolbar buttons
document.getElementById('btn-import-folder')?.addEventListener('click', async () => {
  const path = await window.agyPetBridge.pickImportPath('folder');
  if (path) await importLocalPath(path);
});

document.getElementById('btn-import-file')?.addEventListener('click', async () => {
  const path = await window.agyPetBridge.pickImportPath('file');
  if (path) await importLocalPath(path);
});

document.getElementById('btn-open-folder')?.addEventListener('click', () => {
  void window.agyPetBridge.openPetsFolder();
});

document.getElementById('btn-rescan')?.addEventListener('click', async () => {
  try {
    await apiFetch('/api/pets/rescan', { method: 'POST' });
    showToast(tr('pets.rescanned'));
  } catch (err) {
    showToast(err instanceof Error ? err.message : tr('pets.rescanFailed'));
  }
});

// Drag & drop import
dropzoneEl.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzoneEl.classList.add('is-over');
});
dropzoneEl.addEventListener('dragleave', () => {
  dropzoneEl.classList.remove('is-over');
});
dropzoneEl.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropzoneEl.classList.remove('is-over');
  const file = e.dataTransfer?.files?.[0];
  const filePath = file ? window.agyPetBridge.getPathForFile(file) : '';
  if (filePath) {
    await importLocalPath(filePath);
  } else {
    showToast(tr('pets.dropNoPath'));
  }
});

// Gallery search, source & sort controls
document.getElementById('btn-gallery-search')?.addEventListener('click', () => {
  void loadGallery(gallerySearchEl.value);
});
gallerySearchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    void loadGallery(gallerySearchEl.value);
  }
});
gallerySourceEl.addEventListener('change', () => {
  const nextSource: GallerySourceId =
    gallerySourceEl.value === 'codex-pets' ? 'codex-pets' : 'codexpet';
  void patchConfig({ gallerySource: nextSource });
  void loadGallery(gallerySearchEl.value);
});
gallerySortEl.addEventListener('change', () => {
  const nextSort: GallerySortMode =
    gallerySortEl.value === 'popular' || gallerySortEl.value === 'name'
      ? gallerySortEl.value
      : 'newest';
  void patchConfig({ gallerySort: nextSort });
  void loadGallery(gallerySearchEl.value);
});

// Delete confirmation dialog (Modern Web Guidance native <dialog> pattern)
deleteDialog.addEventListener('close', async () => {
  const choice = deleteDialog.returnValue;
  deleteDialog.returnValue = '';
  const target = pendingDeletePet;
  pendingDeletePet = null;
  if (choice !== 'delete' || !target) return;
  try {
    await apiFetch(`/api/pets/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
    showToast(tr('pets.deleted', { name: target.name }));
  } catch (err) {
    showToast(err instanceof Error ? err.message : tr('pets.deleteFailed'));
  }
});

// Settings inputs
cfgAppIconEl.addEventListener('change', (e) => {
  const target = e.target as HTMLInputElement | null;
  if (!target || target.name !== 'appIcon' || !isAppIconId(target.value)) return;
  applyAppIconChrome(target.value);
  void patchConfig({ appIcon: target.value });
});
cfgLanguageEl.addEventListener('change', () => {
  const nextLang: AppLanguage = isAppLanguage(cfgLanguageEl.value) ? cfgLanguageEl.value : 'auto';
  void patchConfig({ language: nextLang });
});
cfgScaleEl.addEventListener('input', () => {
  const text = `${Math.round(Number(cfgScaleEl.value) * 100)}%`;
  valScaleEl.textContent = text;
  syncRangeVisual(cfgScaleEl, text);
});
cfgScaleEl.addEventListener('change', () => {
  void patchConfig({ scale: Number(cfgScaleEl.value) });
});

cfgOpacityEl.addEventListener('input', () => {
  const text = `${Math.round(Number(cfgOpacityEl.value) * 100)}%`;
  valOpacityEl.textContent = text;
  syncRangeVisual(cfgOpacityEl, text);
});
cfgOpacityEl.addEventListener('change', () => {
  void patchConfig({ opacity: Number(cfgOpacityEl.value) });
});

cfgBubbleSecEl.addEventListener('input', () => {
  const text = `${cfgBubbleSecEl.value}s`;
  valBubbleSecEl.textContent = text;
  syncRangeVisual(cfgBubbleSecEl, text);
});
cfgBubbleSecEl.addEventListener('change', () => {
  void patchConfig({ bubbleDurationMs: Number(cfgBubbleSecEl.value) * 1000 });
});

cfgVisibleEl.addEventListener('change', () => void patchConfig({ visible: cfgVisibleEl.checked }));
cfgShowTrayEl.addEventListener(
  'change',
  () => void patchConfig({ showTrayIcon: cfgShowTrayEl.checked }),
);
cfgTopEl.addEventListener('change', () => void patchConfig({ alwaysOnTop: cfgTopEl.checked }));
cfgLockEl.addEventListener('change', () => void patchConfig({ lockPosition: cfgLockEl.checked }));
cfgBubbleEl.addEventListener('change', () => void patchConfig({ showBubble: cfgBubbleEl.checked }));
cfgAutoHideDoneEl.addEventListener(
  'change',
  () => void patchConfig({ autoHideDoneBubble: cfgAutoHideDoneEl.checked }),
);
cfgDismissOnFocusEl.addEventListener(
  'change',
  () => void patchConfig({ dismissDoneOnHostFocus: cfgDismissOnFocusEl.checked }),
);
cfgCursorLookEl.addEventListener(
  'change',
  () => void patchConfig({ cursorLook: cfgCursorLookEl.checked }),
);
cfgDshRandomEl.addEventListener(
  'change',
  () => void patchConfig({ dshRandomAnimations: cfgDshRandomEl.checked }),
);
cfgDiscoverCodexEl.addEventListener(
  'change',
  () => void patchConfig({ discoverCodexDir: cfgDiscoverCodexEl.checked }),
);
cfgDiscoverDshEl.addEventListener(
  'change',
  () => void patchConfig({ discoverDshDir: cfgDiscoverDshEl.checked }),
);
cfgGalleryEnabledEl.addEventListener('change', () => {
  const enabled = cfgGalleryEnabledEl.checked;
  galleryLoaded = false;
  void patchConfig({ galleryEnabled: enabled });
});
cfgGallerySourceEl.addEventListener('change', () => {
  const nextSource: GallerySourceId =
    cfgGallerySourceEl.value === 'codex-pets' ? 'codex-pets' : 'codexpet';
  galleryLoaded = false;
  void patchConfig({ gallerySource: nextSource });
});

document.getElementById('btn-add-dsh-dir')?.addEventListener('click', async () => {
  const picked = await window.agyPetBridge.pickImportPath('folder');
  if (!picked) return;
  const existing = snapshot?.config.customDshPaths ?? [];
  if (existing.includes(picked)) return;
  await patchConfig({ customDshPaths: [...existing, picked] });
  showToast(tr('settings.addedDshDir'));
});

btnCheckUpdateEl.addEventListener('click', async () => {
  btnCheckUpdateEl.disabled = true;
  btnApplyUpdateEl.hidden = true;
  pendingUpdateAssetUrl = '';
  btnCheckUpdateEl.textContent = tr('settings.updateChecking');
  try {
    const res = await apiFetch<UpdateCheckApiResponse>('/api/update/check');
    updateVersionPillEl.textContent = `v${res.currentVersion}`;
    if (res.hasUpdate) {
      if (res.canSelfUpdate) {
        pendingUpdateAssetUrl = res.assetUrl;
        updateStatusTextEl.textContent = tr('settings.updateAvailable', {
          latest: res.latestVersion,
          current: res.currentVersion,
          asset: res.assetName,
        });
        btnApplyUpdateEl.hidden = false;
      } else {
        updateStatusTextEl.textContent = tr('settings.updateGitRepoHint', {
          latest: res.latestVersion,
        });
      }
    } else {
      updateStatusTextEl.textContent = tr('settings.updateUpToDate', {
        version: res.currentVersion,
      });
      showToast(tr('settings.updateUpToDate', { version: res.currentVersion }));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : tr('settings.updateFailed');
    updateStatusTextEl.textContent = msg;
    showToast(msg);
  } finally {
    btnCheckUpdateEl.disabled = false;
    btnCheckUpdateEl.textContent = tr('settings.updateCheck');
  }
});

btnApplyUpdateEl.addEventListener('click', async () => {
  if (!pendingUpdateAssetUrl) return;
  btnCheckUpdateEl.disabled = true;
  btnApplyUpdateEl.disabled = true;
  btnApplyUpdateEl.textContent = tr('settings.updateInstalling');
  try {
    const res = await apiFetch<{ updatedVersion: string }>('/api/update/apply', {
      method: 'POST',
      body: JSON.stringify({ assetUrl: pendingUpdateAssetUrl }),
    });
    pendingUpdateAssetUrl = '';
    btnApplyUpdateEl.hidden = true;
    updateVersionPillEl.textContent = `v${res.updatedVersion}`;
    const doneMsg = tr('settings.updateInstalled', { version: res.updatedVersion });
    updateStatusTextEl.textContent = doneMsg;
    showToast(doneMsg);
  } catch (err) {
    const msg = err instanceof Error ? err.message : tr('settings.updateFailed');
    updateStatusTextEl.textContent = msg;
    showToast(msg);
  } finally {
    btnCheckUpdateEl.disabled = false;
    btnApplyUpdateEl.disabled = false;
    btnApplyUpdateEl.textContent = tr('settings.updateInstall');
  }
});

async function boot(): Promise<void> {
  applyTranslations(currentLocale);
  const conn = await window.agyPetBridge.getConnection();
  daemonUrl = conn.daemonUrl;
  daemonToken = conn.daemonToken;
  platform = conn.platform;
  if (daemonUrl && daemonToken) {
    connectSse();
  }
}

void boot();
