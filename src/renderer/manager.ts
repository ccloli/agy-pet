import './bridge-types.ts';
import type { AppConfig, DaemonSnapshot, GalleryEntry, PetRecord } from '../core/types.ts';

let daemonUrl = '';
let daemonToken = '';
let platform: NodeJS.Platform = 'win32';
let snapshot: DaemonSnapshot | null = null;
let galleryLoaded = false;
let pendingDeletePet: PetRecord | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const toastEl = document.getElementById('toast') as HTMLElement;
const petGridEl = document.getElementById('pet-grid') as HTMLElement;
const petsEmptyEl = document.getElementById('pets-empty') as HTMLElement;
const dropzoneEl = document.getElementById('dropzone') as HTMLElement;

const gallerySearchEl = document.getElementById('gallery-search') as HTMLInputElement;
const galleryGridEl = document.getElementById('gallery-grid') as HTMLElement;
const galleryStatusEl = document.getElementById('gallery-status') as HTMLElement;

const cfgScaleEl = document.getElementById('cfg-scale') as HTMLInputElement;
const valScaleEl = document.getElementById('val-scale') as HTMLElement;
const cfgOpacityEl = document.getElementById('cfg-opacity') as HTMLInputElement;
const valOpacityEl = document.getElementById('val-opacity') as HTMLElement;
const cfgBubbleSecEl = document.getElementById('cfg-bubble-sec') as HTMLInputElement;
const valBubbleSecEl = document.getElementById('val-bubble-sec') as HTMLElement;
const cfgVisibleEl = document.getElementById('cfg-visible') as HTMLInputElement;
const cfgTopEl = document.getElementById('cfg-top') as HTMLInputElement;
const cfgLockEl = document.getElementById('cfg-lock') as HTMLInputElement;
const cfgBubbleEl = document.getElementById('cfg-bubble') as HTMLInputElement;
const cfgAutoHideDoneEl = document.getElementById('cfg-auto-hide-done') as HTMLInputElement;
const cfgCursorLookEl = document.getElementById('cfg-cursor-look') as HTMLInputElement;
const cfgDshRandomEl = document.getElementById('cfg-dsh-random') as HTMLInputElement;
const cfgDiscoverCodexEl = document.getElementById('cfg-discover-codex') as HTMLInputElement;
const cfgDiscoverDshEl = document.getElementById('cfg-discover-dsh') as HTMLInputElement;
const customDshListEl = document.getElementById('custom-dsh-list') as HTMLUListElement;
const replyBridgeStatusEl = document.getElementById('reply-bridge-status') as HTMLElement;

const deleteDialog = document.getElementById('confirm-delete-dialog') as HTMLDialogElement;
const deleteDescEl = document.getElementById('confirm-delete-desc') as HTMLElement;

const SOURCE_LABELS: Record<PetRecord['source'], string> = {
  builtin: '内置',
  managed: '插件托管',
  'codex-dir': 'Codex 目录',
  'dsh-dir': 'DSH 目录',
};

const FORMAT_LABELS: Record<PetRecord['format'], string> = {
  'codex-v1': 'Codex v1',
  'codex-v2': 'Codex v2',
  'dsh-webm': 'dsh-pet WebM',
};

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
    throw new Error(data.error || `请求失败 (${resp.status})`);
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
  fallback.textContent = '无预览';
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
    badges.appendChild(createBadge(SOURCE_LABELS[pet.source]));
    meta.appendChild(badges);

    card.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const useBtn = document.createElement('button');
    useBtn.type = 'button';
    useBtn.className = isActive ? 'btn' : 'btn primary';
    useBtn.textContent = isActive ? '当前使用' : '切换使用';
    useBtn.disabled = isActive;
    useBtn.addEventListener('click', async () => {
      try {
        await apiFetch('/api/pets/select', {
          method: 'POST',
          body: JSON.stringify({ petId: pet.id }),
        });
        showToast(`已切换到 ${pet.name}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '切换失败');
      }
    });
    actions.appendChild(useBtn);

    if (pet.removable) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => {
        pendingDeletePet = pet;
        deleteDescEl.textContent = `确认从插件托管目录永久删除「${pet.name}」吗？此操作无法撤销。`;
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

function renderSettings(snap: DaemonSnapshot): void {
  const c = snap.config;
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
  cfgTopEl.checked = c.alwaysOnTop;
  cfgLockEl.checked = c.lockPosition;
  cfgBubbleEl.checked = c.showBubble;
  cfgAutoHideDoneEl.checked = c.autoHideDoneBubble;
  cfgCursorLookEl.checked = c.cursorLook;
  cfgDshRandomEl.checked = c.dshRandomAnimations;
  cfgDiscoverCodexEl.checked = c.discoverCodexDir;
  cfgDiscoverDshEl.checked = c.discoverDshDir;

  customDshListEl.replaceChildren();
  if (c.customDshPaths.length === 0) {
    const emptyLi = document.createElement('li');
    emptyLi.className = 'path-item is-empty';
    emptyLi.textContent = '暂未添加额外外部目录';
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
    rmBtn.textContent = '移除';
    rmBtn.addEventListener('click', () => {
      const nextPaths = (snapshot?.config.customDshPaths ?? []).filter((p) => p !== dirPath);
      void patchConfig({ customDshPaths: nextPaths });
    });
    li.appendChild(text);
    li.appendChild(rmBtn);
    customDshListEl.appendChild(li);
  }

  replyBridgeStatusEl.textContent = snap.replyBridgeAvailable
    ? '已连接（气泡可输入回复）'
    : '未启用';
  replyBridgeStatusEl.className = snap.replyBridgeAvailable
    ? 'status-pill status-ok'
    : 'status-pill';
}

async function patchConfig(patch: Partial<AppConfig>): Promise<void> {
  try {
    await apiFetch('/api/config', { method: 'PATCH', body: JSON.stringify(patch) });
  } catch (err) {
    showToast(err instanceof Error ? err.message : '保存设置失败');
  }
}

async function importLocalPath(path: string): Promise<void> {
  try {
    const res = await apiFetch<{ pet: PetRecord }>('/api/pets/import', {
      method: 'POST',
      body: JSON.stringify({ path, activate: true }),
    });
    showToast(`已导入并启用：${res.pet.name}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '导入失败');
  }
}

function buildGalleryPreview(item: GalleryEntry): HTMLElement {
  const preview = document.createElement('div');
  preview.className = 'pet-preview';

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
      fallback.textContent = '预览加载失败';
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

async function loadGallery(query: string): Promise<void> {
  galleryGridEl.replaceChildren();
  galleryStatusEl.textContent = '正在加载社区宠物清单…';
  galleryStatusEl.hidden = false;

  try {
    const data = await apiFetch<{ items: GalleryEntry[] }>(
      `/api/gallery?q=${encodeURIComponent(query)}`,
    );
    galleryLoaded = true;
    const list = data.items.slice(0, 60);
    if (list.length === 0) {
      galleryStatusEl.textContent = '未找到匹配的社区宠物。';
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
      meta.appendChild(badges);
      card.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'card-actions';
      const installBtn = document.createElement('button');
      installBtn.type = 'button';
      installBtn.className = item.installed ? 'btn' : 'btn primary';
      installBtn.textContent = item.installed ? '已安装（重装）' : '一键安装';
      installBtn.addEventListener('click', async () => {
        installBtn.disabled = true;
        installBtn.textContent = '下载中…';
        try {
          const res = await apiFetch<{ pet: PetRecord }>('/api/gallery/install', {
            method: 'POST',
            body: JSON.stringify({ entry: item, activate: true }),
          });
          showToast(`已安装并启用：${res.pet.name}`);
          installBtn.textContent = '已安装';
          installBtn.className = 'btn';
        } catch (err) {
          showToast(err instanceof Error ? err.message : '安装失败');
          installBtn.textContent = '重试安装';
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
      err instanceof Error ? `加载失败：${err.message}` : '加载社区画廊失败';
  }
}

function applySnapshot(next: DaemonSnapshot): void {
  snapshot = next;
  renderMyPets(next);
  renderSettings(next);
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
for (const btn of document.querySelectorAll<HTMLButtonElement>('.tab')) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    for (const other of document.querySelectorAll<HTMLButtonElement>('.tab')) {
      const active = other === btn;
      other.classList.toggle('is-active', active);
      other.setAttribute('aria-selected', String(active));
    }
    for (const panel of document.querySelectorAll<HTMLElement>('.panel')) {
      panel.hidden = panel.id !== `panel-${target}`;
    }
    if (target === 'gallery' && !galleryLoaded) {
      void loadGallery(gallerySearchEl.value);
    }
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
    showToast('已重新扫描宠物目录');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '扫描失败');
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
    showToast('无法获取拖入路径，请使用上方「导入文件夹 / 导入文件」按钮');
  }
});

// Gallery search
document.getElementById('btn-gallery-search')?.addEventListener('click', () => {
  void loadGallery(gallerySearchEl.value);
});
gallerySearchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    void loadGallery(gallerySearchEl.value);
  }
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
    showToast(`已删除：${target.name}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '删除失败');
  }
});

// Settings inputs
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
cfgTopEl.addEventListener('change', () => void patchConfig({ alwaysOnTop: cfgTopEl.checked }));
cfgLockEl.addEventListener('change', () => void patchConfig({ lockPosition: cfgLockEl.checked }));
cfgBubbleEl.addEventListener('change', () => void patchConfig({ showBubble: cfgBubbleEl.checked }));
cfgAutoHideDoneEl.addEventListener(
  'change',
  () => void patchConfig({ autoHideDoneBubble: cfgAutoHideDoneEl.checked }),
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

document.getElementById('btn-add-dsh-dir')?.addEventListener('click', async () => {
  const picked = await window.agyPetBridge.pickImportPath('folder');
  if (!picked) return;
  const existing = snapshot?.config.customDshPaths ?? [];
  if (existing.includes(picked)) return;
  await patchConfig({ customDshPaths: [...existing, picked] });
  showToast('已添加外部 dsh-pet 目录');
});

async function boot(): Promise<void> {
  const conn = await window.agyPetBridge.getConnection();
  daemonUrl = conn.daemonUrl;
  daemonToken = conn.daemonToken;
  platform = conn.platform;
  if (daemonUrl && daemonToken) {
    connectSse();
  }
}

void boot();
