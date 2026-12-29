const invoke = window.__TAURI__.core.invoke;
const $ = id => document.getElementById(id);

const stage = $('stage');
const vsrImg = $('vsr-img');
const origImg = $('orig-img');
const origMask = $('orig-mask');
const splitEl = $('split');
const emptyEl = $('empty');

const state = {
  source: null,
  kind: null,
  name: '',
  w: 0,
  h: 0,
  outW: 0,
  outH: 0,
  scale: 2,
  quality: 4,
  format: 'png',
  jpegQuality: 98,
  suffixManual: false,
  origUrl: null,
  vsrUrl: null,
  zoom: 1,
  fit: 1,
  panX: 0,
  panY: 0,
  splitX: null,
  view: 'quick',
  quickOriginal: false,
  busy: false,
  request: 0,
  dragging: null,
  vsrReady: false,
  /* Cache: keyed by `${sourceId}|${scale}|${quality}`. Survives scale/quality
   * toggling so switching back is instant (no second VSR inference). Cleared
   * whenever the source itself changes. */
  sourceId: null,
  cacheOrig: new Map(),
  cacheVsr: new Map(),
};

/* ---------------- helpers ---------------- */

function setStatus(text, isError = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

function toUrl(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return URL.createObjectURL(new Blob([arr], { type: 'image/png' }));
}

function deferRevoke(url) {
  if (url) setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function blobToDataUri(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function currentSuffix() {
  return $('suffix').value.trim();
}

function defaultSuffix() {
  return `_vsr_x${state.scale}`;
}

function hasImage() {
  return Boolean(state.source && state.vsrUrl);
}

/* Source id is the cache identity for a loaded image. Path-style sources use
 * the file path; data-URI sources (clipboard, dropped) hash the data so two
 * identical pastes share cache entries. */
function computeSourceId() {
  const s = state.source;
  if (!s) return null;
  if (s.kind === 'path') return `p:${s.path}`;
  // FNV-1a over the data URI is plenty for in-memory cache disambiguation.
  let h = 0x811c9dc5;
  const str = s.data;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `d:${(h >>> 0).toString(16)}`;
}

function clearAllCache() {
  for (const url of state.cacheOrig.values()) deferRevoke(url);
  for (const url of state.cacheVsr.values()) deferRevoke(url);
  state.cacheOrig.clear();
  state.cacheVsr.clear();
}

/* ---------------- sizing / transform ---------------- */

function applyTransform() {
  const m = `translate(${state.panX}px,${state.panY}px) scale(${state.zoom})`;
  vsrImg.style.transform = m;
  origImg.style.transform = m;
}

function resetFit() {
  const w = vsrImg.naturalWidth || origImg.naturalWidth || 1;
  const h = vsrImg.naturalHeight || origImg.naturalHeight || 1;
  const vw = stage.clientWidth;
  const vh = stage.clientHeight;
  state.fit = Math.min(vw / w, vh / h, 1);
  state.zoom = state.fit;
  state.panX = (vw - w * state.zoom) / 2;
  state.panY = (vh - h * state.zoom) / 2;
  applyTransform();
}

// Keep the current view when the output resolution changes (scale switch),
// instead of snapping back to "fit whole image".
//
// Zoom is scaled by 1/ratio so the same region of the SOURCE picture keeps
// the same on-screen size - switching X2 -> X4 then reveals finer detail in
// place rather than blowing the image up and losing your position.
function preserveViewAcrossResize(oldW, oldH, newW, newH) {
  if (!oldW || !oldH || !newW || !newH) { resetFit(); return; }
  const vw = stage.clientWidth;
  const vh = stage.clientHeight;
  const rx = newW / oldW;
  // Centre of the viewport as a fraction of the current output image.
  const fx = ((vw / 2 - state.panX) / state.zoom) / oldW;
  const fy = ((vh / 2 - state.panY) / state.zoom) / oldH;
  state.zoom = state.zoom / rx;
  state.fit = Math.min(vw / newW, vh / newH, 1);
  state.panX = vw / 2 - fx * newW * state.zoom;
  state.panY = vh / 2 - fy * newH * state.zoom;
  applyTransform();
}

function fitWhenReady(img) {
  if (img.complete && img.naturalWidth) resetFit();
  else img.addEventListener('load', resetFit, { once: true });
}

function updateSplit() {
  const x = Math.max(0, Math.min(stage.clientWidth, state.splitX ?? stage.clientWidth / 2));
  splitEl.style.left = `${x}px`;
  origMask.style.width = `${x}px`;
}

/* ---------------- view modes ----------------
 * Both image layers are loaded once; the CSS class on #stage picks which
 * one is visible via opacity. No src swapping on hold/release, so the
 * browser never re-decodes - this is what makes 8K preview responsive.
 */
function applyView() {
  const hasImg = hasImage();
  const inSplit = state.view === 'split' && hasImg;

  stage.classList.toggle('mode-quick', state.view === 'quick' && hasImg);
  stage.classList.toggle('mode-split', inSplit);
  stage.classList.toggle('mode-empty', !hasImg);
  stage.classList.toggle('holding-orig', state.quickOriginal && state.view === 'quick' && hasImg);

  splitEl.style.display = inSplit ? 'block' : 'none';
  origMask.style.display = hasImg ? 'block' : 'none';
  emptyEl.style.display = hasImg ? 'none' : 'flex';

  if (hasImg) {
    if (vsrImg.src !== state.vsrUrl) vsrImg.src = state.vsrUrl;
    if (origImg.src !== state.origUrl) origImg.src = state.origUrl;
    vsrImg.classList.add('ready');
    origImg.classList.add('ready');
  } else {
    vsrImg.classList.remove('ready');
    origImg.classList.remove('ready');
    if (vsrImg.src) vsrImg.removeAttribute('src');
    if (origImg.src) origImg.removeAttribute('src');
  }
  if (!hasImg) {
    $('tag-l').style.display = 'none';
    $('tag-r').style.display = 'none';
    return;
  }
  $('tag-l').style.display = 'block';
  if (inSplit) {
    $('tag-l').textContent = '原图';
    $('tag-r').textContent = 'VSR';
    $('tag-r').style.display = 'block';
    updateSplit();
  } else {
    // Leaving split mode must undo the clip, or the original stays cropped to
    // the last split position and the right half goes black on hold.
    origMask.style.width = '100%';
    $('tag-l').textContent = state.quickOriginal ? '原图' : 'VSR';
    $('tag-r').style.display = 'none';
  }
}

function syncViewThumb() {
  const active = document.querySelector('.view-opt.active');
  const thumb = $('view-thumb');
  if (!active) return;
  thumb.style.left = `${active.offsetLeft}px`;
  thumb.style.width = `${active.offsetWidth}px`;
}

document.querySelectorAll('.view-opt').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.view-opt').forEach(b => b.classList.toggle('active', b === btn));
    state.view = btn.dataset.view;
    syncViewThumb();
    $('hint').textContent = state.view === 'split'
      ? '分屏对比 · 左键拖动分割线 · 滚轮缩放 · 中键 / 右键拖动'
      : '快速预览 · 按住左键查看原图 · 滚轮缩放 · 中键 / 右键拖动';
    applyView();
  };
});

/* ---------------- info panel ---------------- */

function updateDestPreview() {
  const el = $('dest-preview');
  if (state.kind === 'path' && state.name) {
    const stem = state.name.replace(/\.[^.]+$/, '');
    const ext = state.format === 'jpg' ? 'jpg' : 'png';
    el.textContent = `${stem}${currentSuffix()}.${ext}`;
  } else if (state.kind === 'data') {
    el.textContent = '导出时选择保存位置';
  } else {
    el.textContent = '—';
  }
}

function updateSizeInfo() {
  $('out-size').textContent = state.w
    ? `${state.w}×${state.h}  →  ${state.outW}×${state.outH}`
    : '';
}

/* ---------------- preview refresh ---------------- */

let refreshTimer = null;

function refresh(opts = {}) {
  const { wantOriginal = true, wantVsr = true, fit = false } = opts;
  clearTimeout(refreshTimer);
  const req = ++state.request;
  return new Promise(resolve => {
    refreshTimer = setTimeout(async () => {
      if (!state.source || state.busy) return resolve();
      state.busy = true;
      try {
        const vsrKey = `${state.sourceId}|x${state.scale}|q${state.quality}`;
        const origKey = `${state.sourceId}|x${state.scale}`;

        if (wantOriginal) {
          const cachedOrig = state.cacheOrig.get(origKey);
          if (cachedOrig) {
            state.origUrl = cachedOrig;
          } else {
            setStatus('正在生成原图对比…');
            const bytes = await invoke('preview_original', {
              source: state.source,
              scale: state.scale,
            });
            if (req !== state.request) return resolve();
            const url = toUrl(bytes);
            state.cacheOrig.set(origKey, url);
            state.origUrl = url;
          }
        }

        if (wantVsr) {
          const cachedVsr = state.cacheVsr.get(vsrKey);
          if (cachedVsr) {
            setStatus(`已缓存 · x${state.scale} 质量 ${state.quality}`);
            state.vsrUrl = cachedVsr;
          } else {
            setStatus(`正在运行 RTX VSR（${state.outW}×${state.outH}）…`);
            const bytes = await invoke('preview_vsr', {
              source: state.source,
              scale: state.scale,
              quality: state.quality,
            });
            if (req !== state.request) return resolve();
            const url = toUrl(bytes);
            state.cacheVsr.set(vsrKey, url);
            state.vsrUrl = url;
          }
        }
        applyView();
        if (state.view === 'split' && state.splitX == null) {
          state.splitX = stage.clientWidth / 2;
        }
        // After src is assigned we need a microtask for the browser to start
        // decoding. fitWhenReady listens for the load event.
        if (fit) fitWhenReady(vsrImg); else applyTransform();
        $('export').disabled = !state.vsrReady;
        setStatus('就绪');
      } catch (e) {
        if (req === state.request) setStatus(String(e), true);
      } finally {
        state.busy = false;
        resolve();
      }
    }, 220);
  });
}

/* ---------------- loading sources ---------------- */

async function loadPath(path) {
  if (!path) return;
  stopDropFlash();
  state.kind = 'path';
  state.name = path.split(/[\\/]/).pop();
  state.source = { kind: 'path', path };
  state.sourceId = computeSourceId();
  clearAllCache();
  $('source-name').textContent = state.name;
  try {
    const info = await invoke('media_info', { path, scale: state.scale });
    state.w = info.width;
    state.h = info.height;
    state.outW = info.outWidth;
    state.outH = info.outHeight;
  } catch (e) {
    setStatus(String(e), true);
    return;
  }
  updateSizeInfo();
  syncSuffix();
  updateDestPreview();
  state.splitX = null;
  $('clear').disabled = false;
  await refresh({ fit: true });
}

async function loadClipboard(blob) {
  stopDropFlash();
  const data = await blobToDataUri(blob);
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = data; });
  state.kind = 'data';
  state.name = '剪贴板图片';
  state.source = { kind: 'data', data };
  state.sourceId = computeSourceId();
  clearAllCache();
  $('source-name').textContent = '剪贴板图片';
  state.w = img.naturalWidth;
  state.h = img.naturalHeight;
  [state.outW, state.outH] = scaledSize(state.w, state.h);
  updateSizeInfo();
  syncSuffix();
  updateDestPreview();
  state.splitX = null;
  $('clear').disabled = false;
  await refresh({ fit: true });
}

function clearCurrent() {
  if (state.busy || !state.source) return;
  clearTimeout(refreshTimer);
  state.request++;
  state.source = null;
  state.sourceId = null;
  state.kind = null;
  state.name = '';
  state.w = 0; state.h = 0;
  state.outW = 0; state.outH = 0;
  state.splitX = null;
  state.zoom = 1; state.fit = 1;
  state.panX = 0; state.panY = 0;
  if (state.origUrl) URL.revokeObjectURL(state.origUrl);
  if (state.vsrUrl) URL.revokeObjectURL(state.vsrUrl);
  state.origUrl = null;
  state.vsrUrl = null;
  clearAllCache();
  $('source-name').textContent = '未选择';
  $('source-size').textContent = '';
  $('out-size').textContent = '';
  $('dest-preview').textContent = '—';
  $('export').disabled = true;
  $('clear').disabled = true;
  applyView();
  setStatus('已清除');
}

function scaledSize(w, h) {
  const MAX = 8192;
  let tw = w * state.scale;
  let th = h * state.scale;
  const longest = Math.max(tw, th);
  if (longest > MAX) {
    const f = MAX / longest;
    tw = Math.max(1, Math.round(tw * f));
    th = Math.max(1, Math.round(th * f));
  }
  return [tw, th];
}

function stopDropFlash() {
  stage.classList.remove('drop-active');
  lastDropMs = 0;
}

/* ---------------- controls ---------------- */

function syncSuffix() {
  if (state.suffixManual) return;
  $('suffix').value = defaultSuffix();
}

document.querySelectorAll('#scale-seg .seg-btn').forEach(btn => {
  btn.onclick = async () => {
    if (btn.classList.contains('active')) return;
    document.querySelectorAll('#scale-seg .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    const prev = { w: state.outW, h: state.outH };
    state.scale = Number(btn.dataset.scale);
    [state.outW, state.outH] = scaledSize(state.w, state.h);
    updateSizeInfo();
    syncSuffix();
    updateDestPreview();
    await refresh({ fit: false });
    // Re-anchor after the new frame decodes, otherwise we'd be measuring the
    // previous image's dimensions.
    const anchor = () => preserveViewAcrossResize(prev.w, prev.h, state.outW, state.outH);
    if (vsrImg.naturalWidth === state.outW && vsrImg.complete) anchor();
    else vsrImg.addEventListener('load', anchor, { once: true });
  };
});

$('quality').onchange = e => {
  state.quality = Number(e.target.value);
  // Output dimensions are unchanged, so keep the current zoom and pan.
  refresh({ wantOriginal: false, fit: false });
};

document.querySelectorAll('#format-seg .seg-btn').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('#format-seg .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    state.format = btn.dataset.format;
    $('jpeg-wrap').hidden = state.format !== 'jpg';
    updateDestPreview();
  };
});

$('jpeg-quality').oninput = e => {
  state.jpegQuality = Number(e.target.value);
  $('jpeg-quality-val').textContent = state.jpegQuality;
};

$('suffix').oninput = () => {
  state.suffixManual = true;
  updateDestPreview();
};

$('open').onclick = async () => {
  try {
    const path = await invoke('choose_image');
    if (path) await loadPath(path);
  } catch (e) { setStatus(String(e), true); }
};

$('paste').onclick = async () => {
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find(t => t.startsWith('image/'));
      if (type) {
        await loadClipboard(await item.getType(type));
        return;
      }
    }
    setStatus('剪贴板中没有图片，也可以直接按 Ctrl+V');
  } catch (e) {
    setStatus('读取剪贴板失败，请直接按 Ctrl+V');
  }
};

$('clear').onclick = clearCurrent;

document.addEventListener('paste', async e => {
  const items = e.clipboardData?.items || [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) { await loadClipboard(file); break; }
    }
  }
});

/* ---------------- export ---------------- */

$('export').onclick = async () => {
  if (!state.source || state.busy) return;
  let destination = null;
  if (state.kind === 'data') {
    const stem = 'clipboard';
    destination = await invoke('choose_destination', {
      defaultName: `${stem}${currentSuffix()}.${state.format === 'jpg' ? 'jpg' : 'png'}`,
    });
    if (!destination) return;
  }
  setStatus('正在导出…');
  try {
    const saved = await invoke('export', {
      args: {
        source: state.source,
        scale: state.scale,
        quality: state.quality,
        format: state.format,
        suffix: currentSuffix(),
        destination,
        jpegQuality: state.jpegQuality,
      },
    });
    setStatus(`已保存：${saved}`);
  } catch (e) {
    setStatus(String(e), true);
  }
};

/* ---------------- pointer interaction ---------------- */

function stagePoint(e) {
  const r = stage.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(stage.clientWidth, e.clientX - r.left)),
    y: Math.max(0, Math.min(stage.clientHeight, e.clientY - r.top)),
  };
}

// Track the last internal pointer event so we can ignore the spurious
// "Enter" that some webviews send when the user starts a left-button hold
// inside the window - otherwise the dashed drop border flashes on every
// quick-compare hold.
let lastInternalMs = 0;
function markInternal() { lastInternalMs = Date.now(); }

stage.addEventListener('pointerdown', e => {
  markInternal();
  if (!hasImage()) return;
  if (e.button === 0 && state.view === 'split') {
    state.splitX = stagePoint(e).x;
    state.dragging = { kind: 'split' };
    stage.setPointerCapture(e.pointerId);
    updateSplit();
    return;
  }
  if (e.button === 0 && state.view === 'quick') {
    state.quickOriginal = true;
    stage.classList.add('holding-orig');
    $('tag-l').textContent = '原图';
    state.dragging = { kind: 'quick' };
    stage.setPointerCapture(e.pointerId);
    return;
  }
  if (e.button === 1 || e.button === 2) {
    state.dragging = { kind: 'pan', x: e.clientX, y: e.clientY, px: state.panX, py: state.panY };
    stage.setPointerCapture(e.pointerId);
  }
});

stage.addEventListener('pointermove', e => {
  if (state.dragging?.kind === 'split') {
    state.splitX = stagePoint(e).x;
    updateSplit();
  } else if (state.dragging?.kind === 'pan') {
    state.panX = state.dragging.px + e.clientX - state.dragging.x;
    state.panY = state.dragging.py + e.clientY - state.dragging.y;
    applyTransform();
  }
});

['pointerup', 'pointercancel'].forEach(evt => {
  stage.addEventListener(evt, e => {
    if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
    if (state.dragging?.kind === 'quick') {
      state.quickOriginal = false;
      stage.classList.remove('holding-orig');
      $('tag-l').textContent = 'VSR';
    }
    state.dragging = null;
  });
});

stage.addEventListener('wheel', e => {
  if (!state.source) return;
  e.preventDefault();
  const old = state.zoom;
  const zoom = Math.max(0.05, Math.min(8, old * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
  const p = stagePoint(e);
  state.panX = p.x - (p.x - state.panX) * (zoom / old);
  state.panY = p.y - (p.y - state.panY) * (zoom / old);
  state.zoom = zoom;
  applyTransform();
}, { passive: false });

stage.oncontextmenu = e => e.preventDefault();

new ResizeObserver(() => {
  if (state.source && Math.abs(state.zoom - state.fit) < 0.01) resetFit();
  if (state.view === 'split' && hasImage()) updateSplit();
}).observe(stage);

/* ---------------- drag & drop polling ----------------
 * poll_drop returns the latest DragDrop event from the OS. We suppress the
 * dashed-border flash for ~250ms after any internal pointerdown to avoid
 * the webview's spurious Enter events being shown as a file-drop hint.
 */
let dropBusy = false;
let lastDropMs = 0;
setInterval(async () => {
  if (dropBusy) return;
  dropBusy = true;
  try {
    const r = await invoke('poll_drop');
    const recent = Date.now() - lastInternalMs < 250;
    const showDrop = Boolean(r.active) && !recent;
    stage.classList.toggle('drop-active', showDrop);
    if (showDrop) lastDropMs = Date.now();
    if (r.paths && r.paths[0]) await loadPath(r.paths[0]);
  } catch (_) { /* keep polling */ }
  finally { dropBusy = false; }
}, 120);

/* ---------------- boot ---------------- */

window.addEventListener('resize', syncViewThumb);

(async () => {
  syncViewThumb();
  applyView();
  try {
    const status = await invoke('vsr_probe');
    const badge = $('gpu');
    state.vsrReady = status.ready;
    if (status.ready) {
      badge.textContent = 'VSR 就绪';
      badge.className = 'badge badge-ok';
      setStatus('就绪 · 拖入、粘贴或导入图片');
    } else {
      badge.textContent = 'VSR 不可用';
      badge.className = 'badge badge-bad';
      badge.title = status.reason || '';
      setStatus(status.reason || 'RTX VSR 不可用', true);
      $('open').disabled = true;
      $('paste').disabled = true;
    }
  } catch (e) {
    $('gpu').textContent = 'VSR 不可用';
    $('gpu').className = 'badge badge-bad';
    setStatus(String(e), true);
  }
})();