// ScareBooth operator console
(function () {
  'use strict';
  const { $, $$, api, esc, sleep } = SB;

  let payload = null, settings = null, status = null, profile = null, activeId = null, connected = false;
  const audio = new SBAudio();
  const renderer = new ScareRenderer($('#pvScare'), { audio });
  const pvCam = $('#pvCam'), pvStage = $('#pvStage'), pvScreen = $('#pvScreen');
  let pvStream = null, pvDemo = null, pvKey = '';

  // ------------------------------------------------------------------ helpers
  function toast(msg, good = false, ms = 5000) {
    const t = $('#toast'); t.textContent = msg; t.className = 'on' + (good ? ' good' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.className = ''), ms);
  }
  function log(msg) {
    const el = $('#log'); const line = document.createElement('div');
    line.innerHTML = `<b>${new Date().toLocaleTimeString()}</b> ${esc(msg)}`;
    el.prepend(line); while (el.children.length > 40) el.lastChild.remove();
  }
  const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  function nest(path, val) { const keys = path.split('.'); const out = {}; let cur = out; keys.forEach((k, i) => { if (i === keys.length - 1) cur[k] = val; else cur = cur[k] = {}; }); return out; }
  function fmt(v, path) { return typeof v === 'number' ? (path && /\.levels\./.test(path) ? String(Math.round(v)) : Math.abs(v) < 10 ? v.toFixed(2) : String(Math.round(v))) : String(v); }

  // ---- Phone-only confirmation guard (requires tapping Confirm before changes take effect)
  function isPhoneAdmin() {
    const isLocalHost = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    if (isLocalHost) return false;
    const ua = navigator.userAgent || '';
    if (/Android|iPhone|iPod|Mobile/i.test(ua)) return true;
    return !!(window.matchMedia && window.matchMedia('(max-width: 820px) and (pointer: coarse)').matches);
  }
  let lastServerPayload = null;
  let pendingPhonePatch = null;
  let pendingPhoneLabels = new Set();
  let pendingPhoneAction = null;

  function deepMergePatch(dst, src) {
    for (const k of Object.keys(src)) {
      const v = src[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (!dst[k] || typeof dst[k] !== 'object' || Array.isArray(dst[k])) dst[k] = {};
        deepMergePatch(dst[k], v);
      } else {
        dst[k] = Array.isArray(v) ? v.slice() : v;
      }
    }
    return dst;
  }
  function summarizePatchKeys(obj, prefix = '') {
    const out = [];
    for (const k of Object.keys(obj || {})) {
      const v = obj[k];
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...summarizePatchKeys(v, next));
      else out.push(next);
    }
    return out;
  }
  function prettyFieldName(path) {
    return path
      .replace(/^scares\.profiles\.[^.]+\./, 'scare.')
      .split('.')
      .map(s => s.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase()))
      .join(' → ');
  }
  function showPhoneConfirmBar(title, sub) {
    const bar = $('#phoneConfirmBar');
    if (!bar) return;
    if ($('#phoneConfirmTitle')) $('#phoneConfirmTitle').textContent = title;
    if ($('#phoneConfirmSub')) $('#phoneConfirmSub').textContent = sub;
    bar.hidden = false;
    document.body.classList.add('has-phone-confirm');
  }
  function hidePhoneConfirmBar() {
    const bar = $('#phoneConfirmBar');
    if (bar) bar.hidden = true;
    document.body.classList.remove('has-phone-confirm');
  }
  function guardPhoneAction(label, fn) {
    if (!isPhoneAdmin()) return fn();
    pendingPhoneAction = { label, fn };
    showPhoneConfirmBar(
      `Are you sure you want to "${label}"?`,
      'Tap Confirm to run this on the booth, or Cancel.'
    );
  }

  async function commitSavePatch(patch) {
    try {
      const r = await api('/api/settings', { json: patch });
      onSettings(r, true);
      return true;
    } catch (e) {
      toast('Couldn’t save: ' + e.message);
      return false;
    }
  }
  async function savePatch(patch) {
    if (!isPhoneAdmin()) {
      await commitSavePatch(patch);
      return;
    }
    pendingPhoneAction = null;
    if (!pendingPhonePatch) pendingPhonePatch = {};
    deepMergePatch(pendingPhonePatch, patch);
    for (const k of summarizePatchKeys(patch)) pendingPhoneLabels.add(prettyFieldName(k));
    const list = Array.from(pendingPhoneLabels);
    const summary = list.slice(0, 2).join(', ') + (list.length > 2 ? ` (+${list.length - 2} more)` : '');
    showPhoneConfirmBar(
      'Are you sure you want to change this?',
      (summary ? `Changed: ${summary} · ` : '') + 'Nothing changes on the booth until you tap Confirm.'
    );
  }
  const throttles = {};
  function throttledSave(key, fn, ms = 120) {
    clearTimeout(throttles[key]); throttles[key] = setTimeout(fn, ms);
  }

  // ------------------------------------------------------------------ settings → form
  function readInput(el) {
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'range' || el.type === 'number') { const n = parseFloat(el.value); return Number.isFinite(n) ? n : undefined; }
    return el.value;
  }
  function writeInput(el, v) {
    if (document.activeElement === el && el.type !== 'range' && el.type !== 'checkbox') return;
    if (el.type === 'checkbox') el.checked = !!v; else if (v !== undefined && v !== null) el.value = v;
  }

  let lastLocalEdit = 0;
  function applyConsoleTitle(s) {
    const romance = s.theme.name === 'romance';
    const title = s.strip.title || (romance ? 'Till Death Do Us Part' : 'ScareBooth');
    $('#consoleTitle').textContent = title;
    document.title = title + ' — Operator console';
    document.body.classList.toggle('theme-romance', romance);
  }
  function onSettings(p, forceApply = false) {
    lastServerPayload = p;
    if (!forceApply && pendingPhonePatch) return;
    applyConsoleTitle(p.settings);
    const keepLocal = !forceApply && (drag || performance.now() - lastLocalEdit < 700);
    const sameScare = p.scare && activeId === p.scare.id;
    payload = p; settings = p.settings;
    $('#stripsPerPrintRow').hidden = settings.print.layout !== '4x6-double';
    $('#askRows').hidden = !settings.print.askGuests;
    $('#tplNote').hidden = settings.strip.style !== 'template';
    renderWizSwatches();
    updateDnpNote();
    activeId = p.scare ? p.scare.id : null;
    if (!(keepLocal && sameScare && profile)) profile = p.scare ? p.scare.profile : null;
    else payload = { ...p, scare: { ...p.scare, profile } };
    for (const el of $$('[data-path]')) writeInput(el, getPath(settings, el.dataset.path));
    for (const o of $$('[data-for-path]')) o.textContent = fmt(getPath(settings, o.dataset.forPath), o.dataset.forPath);
    if (profile) {
      for (const el of $$('[data-profile]')) writeInput(el, getPath(profile, el.dataset.profile));
      for (const o of $$('output[data-for]')) o.textContent = fmt(getPath(profile, o.dataset.for));
    }
    // library
    $('#library').innerHTML = p.scares.map(s => `
      <div class="item ${s.id === activeId ? 'active' : ''}" data-id="${esc(s.id)}">
        <input type="radio" ${s.id === activeId ? 'checked' : ''}>
        <span class="name">${esc(s.name)}</span><span class="kind">${s.kind}</span>
        ${s.builtin ? '' : `<button title="Delete" data-del="${esc(s.id)}">🗑</button>`}
      </div>`).join('');
    // sting options
    const sel = $('#stingSelect');
    sel.innerHTML = `<option value="builtin">Built-in synthesized scream-sting</option><option value="none">None</option>` +
      p.sounds.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    sel.value = settings.sound.sting;
    // background music options
    const ms = $('#musicSelect');
    ms.innerHTML = `<option value="builtin">Built-in: music-box waltz (loops)</option>` +
      p.sounds.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    ms.value = p.sounds.some(s => s.id === settings.music.track) ? settings.music.track : 'builtin';
    renderer.setAudioOptions({ useVideoAudio: settings.sound.useVideoAudio, stingKind: ['builtin', 'none'].includes(settings.sound.sting) ? settings.sound.sting : 'file' });
    audio.setVolume(settings.sound.volume); audio.setScareVolume(settings.sound.scareVolume ?? 1);
    if (!['builtin', 'none'].includes(settings.sound.sting)) { const s = p.sounds.find(x => x.id === settings.sound.sting); if (s) audio.loadSting(s.url).catch(() => {}); }
    pvStage.classList.toggle('mirror', settings.camera.mirrorPreview);
    loadPreviewScare();
    startPreviewCamera(); sizePreview();
    renderCamSelect();
    if (status) renderMicHealth(status.micHealth, status.lastMicHealth);
  }

  async function loadPreviewScare() {
    if (!payload.scare) return;
    try {
      await renderer.load(payload.scare, profile);
      if (renderer.mode === 'hidden') renderer.setPreview(true, true);
      $('#stScare').innerHTML = `${esc(payload.scare.name)}<div class="muted small">${renderer.webglError ? esc(renderer.webglError) : 'Loaded'}</div>`;
    } catch (e) {
      $('#stScare').innerHTML = `<span style="color:#ff9a9a">${esc(e.message)}</span>`;
    }
  }

  // ------------------------------------------------------------------ form → settings
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset.profile) {
      const v = readInput(el); if (v === undefined) return;
      const local = JSON.parse(JSON.stringify(profile));
      const keys = el.dataset.profile.split('.'); let cur = local; keys.slice(0, -1).forEach(k => (cur = cur[k])); cur[keys[keys.length - 1]] = v;
      profile = local; renderer.setProfile(profile); lastLocalEdit = performance.now();
      const o = $(`output[data-for="${el.dataset.profile}"]`); if (o) o.textContent = fmt(v);
      if (el.type === 'range' || el.type === 'color' || el.type === 'checkbox') throttledSave('p:' + el.dataset.profile, () => saveProfile(el.dataset.profile, v));
    } else if (el.dataset.path) {
      const o = $(`output[data-for-path="${el.dataset.path}"]`); if (o) o.textContent = fmt(readInput(el), el.dataset.path);
      if (el.type === 'range') throttledSave(el.dataset.path, () => savePath(el));
      else if (el.tagName === 'TEXTAREA' || el.type === 'text') throttledSave(el.dataset.path, () => savePath(el), 700);
    }
  });
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.dataset.profile && !['range', 'color', 'checkbox'].includes(el.type)) { const v = readInput(el); if (v !== undefined) saveProfile(el.dataset.profile, v); }
    else if (el.dataset.path && el.type !== 'range') savePath(el);
  });
  function saveProfile(path, v) { if (activeId) savePatch({ scares: { profiles: { [activeId]: nest(path, v) } } }); }
  function savePath(el) {
    const p = el.dataset.path;
    // questions: save the whole list of five for that language
    for (const lang of ['en', 'zh']) {
      if (p.startsWith(`questions.${lang}.`)) return savePatch({ questions: { [lang]: [0, 1, 2, 3, 4].map(i => $(`[data-path="questions.${lang}.${i}"]`).value) } });
    }
    // per-question timing: save the whole list of five (question 1 has no countdown; its value is kept)
    for (const key of ['answerSecs', 'countdownSecs']) {
      if (p.startsWith(`timing.${key}.`)) return savePatch({ timing: { [key]: [0, 1, 2, 3, 4].map(i => { const el = $(`[data-path="timing.${key}.${i}"]`); return el ? Number(el.value) : settings.timing[key][i]; }) } });
    }
    const v = readInput(el); if (v === undefined) return;
    savePatch(nest(p, v));
  }

  // library actions
  $('#library').addEventListener('click', async (e) => {
    const del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      if (!confirm('Delete this scare file from the PC?')) return;
      try { onSettings(await api('/api/scares?id=' + encodeURIComponent(del.dataset.del), { method: 'DELETE' })); } catch (er) { toast(er.message); }
      return;
    }
    const item = e.target.closest('.item');
    if (item && item.dataset.id !== activeId) {
      if (isPhoneAdmin()) {
        $$('#library .item').forEach(el => {
          const on = el === item;
          el.classList.toggle('active', on);
          const r = $('input[type=radio]', el); if (r) r.checked = on;
        });
      }
      savePatch({ scares: { active: item.dataset.id } });
    }
  });

  function uploadFile(url, file) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest(); const bar = $('#upProgress');
      bar.classList.add('on');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) bar.firstElementChild.style.width = (e.loaded / e.total * 100) + '%'; };
      xhr.onload = () => { bar.classList.remove('on'); let d = {}; try { d = JSON.parse(xhr.responseText); } catch (_) {} xhr.status < 300 && d.ok !== false ? resolve(d) : reject(new Error(d.error || 'Upload failed (' + xhr.status + ')')); };
      xhr.onerror = () => { bar.classList.remove('on'); reject(new Error('Upload failed — is the server running?')); };
      xhr.open('POST', url); xhr.send(file);
    });
  }
  $('#scareFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      const r = await uploadFile('/api/scares?name=' + encodeURIComponent(f.name), f);
      onSettings(r);
      const isGreenGuess = f.type.startsWith('video/') && /\.(mp4|m4v|mov)$/i.test(f.name);
      toast(`Uploaded “${f.name}” and made it the active scare.` + (isGreenGuess ? ' MP4s have no transparency — if it has a green background, turn on Chroma key and press Auto-detect.' : ''), true, 8000);
    } catch (er) { toast(er.message); }
  });
  $('#musicFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try { onSettings(await uploadFile('/api/sounds?use=music&name=' + encodeURIComponent(f.name), f)); toast('Music uploaded and selected.', true); } catch (er) { toast(er.message); }
  });
  $('#soundFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try { onSettings(await uploadFile('/api/sounds?name=' + encodeURIComponent(f.name), f)); toast('Sound uploaded and selected.', true); } catch (er) { toast(er.message); }
  });

  $('#autoKey').addEventListener('click', () => {
    const c = renderer.sampleCornerColor();
    if (!c) return toast('Load a scare first.');
    const inp = $('[data-profile="chroma.color"]'); inp.value = c;
    profile.chroma.color = c; profile.chroma.enabled = true; renderer.setProfile(profile);
    savePatch({ scares: { profiles: { [activeId]: { chroma: { color: c, enabled: true } } } } });
    toast('Key colour set to ' + c + ' from the scare’s corners.', true);
  });
  $('#resetProfile').addEventListener('click', () => {
    if (!activeId) return;
    savePatch({ scares: { profiles: { [activeId]: { placement: { x: 0.5, y: 0.56, scale: 0.95, flip: false }, edgeFeather: 0 } } } });
  });

  // ------------------------------------------------------------------ camera select
  function renderCamSelect() {
    const sel = $('#camSelect');
    const devs = (status && status.camera && status.camera.devices) || [];
    const cur = settings ? settings.camera.deviceId : '';
    const html = `<option value="">Default camera</option>` + devs.map(d => `<option value="${esc(d.deviceId)}">${esc(d.label)}</option>`).join('') +
      (cur && !devs.some(d => d.deviceId === cur) ? `<option value="${esc(cur)}">${esc(settings.camera.label || 'Saved camera (not connected)')}</option>` : '');
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
    sel.value = cur;
  }
  $('#camSelect').addEventListener('change', (e) => {
    const opt = e.target.selectedOptions[0];
    savePatch({ camera: { deviceId: e.target.value, label: e.target.value ? opt.textContent : '' } });
  });

  // ------------------------------------------------------------------ preview stage
  async function startPreviewCamera() {
    const key = JSON.stringify([settings.camera.demoMode, settings.camera.deviceId, settings.camera.rotation]);
    if (key === pvKey) return; pvKey = key;
    if (pvStream) { pvStream.getTracks().forEach(t => t.stop()); pvStream = null; }
    let note = '';
    if (!settings.camera.demoMode && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        const v = { width: { ideal: 1280 }, height: { ideal: 720 } };
        if (settings.camera.deviceId) v.deviceId = { ideal: settings.camera.deviceId };
        pvStream = await navigator.mediaDevices.getUserMedia({ video: v, audio: false });
        if (pvDemo) { pvDemo.stop(); pvDemo = null; }
        pvCam.srcObject = pvStream; note = 'Preview uses the live webcam.';
      } catch (e) { note = 'Webcam unavailable here (' + (e.name || e.message) + ') — the booth display may be using it. Showing the demo feed; use “Show placement on booth screen” to check against the real camera.'; }
    } else note = settings.camera.demoMode ? 'Demo camera mode.' : '';
    if (!pvStream) { if (pvDemo) pvDemo.stop(); pvDemo = new DemoCamera(1280, 720, camRot()); pvCam.srcObject = pvDemo.stream; }
    pvCam.play().catch(() => {});
    $('#pvSource').textContent = note;
  }
  function camRot() { const r = settings ? +settings.camera.rotation : 0; return [90, 180, 270].includes(r) ? r : 0; }
  // Preview as a landscape or a portrait (tall) main display. Remembered in this browser.
  let pvOrient = null;
  try { pvOrient = localStorage.getItem('sb.pvOrient'); } catch (_) {}
  function orient() { return pvOrient || (camRot() === 90 || camRot() === 270 ? 'portrait' : 'landscape'); }
  $('#pvOrient').addEventListener('click', (e) => {
    const b = e.target.closest('[data-orient]'); if (!b) return;
    pvOrient = b.dataset.orient; try { localStorage.setItem('sb.pvOrient', pvOrient); } catch (_) {}
    sizePreview();
  });

  function sizePreview() {
    const raw = pvCam.videoWidth && pvCam.videoHeight ? pvCam.videoWidth / pvCam.videoHeight : 16 / 9;
    const side = camRot() === 90 || camRot() === 270, a = side ? 1 / raw : raw;
    const portraitView = orient() === 'portrait';
    $$('#pvOrient [data-orient]').forEach(b => b.classList.toggle('on', b.dataset.orient === orient()));
    pvScreen.classList.toggle('portrait', portraitView);
    if (portraitView) {
      // Lay the camera picture out exactly as the portrait main display does (see display.js layout()).
      const fw = Math.round(Math.min(pvScreen.parentElement.clientWidth, window.innerHeight * 0.72 * 9 / 16));
      const fh = Math.round(fw * 16 / 9);
      pvScreen.style.width = fw + 'px';
      const cover = !settings || settings.camera.fit !== 'contain';
      const windowed = a > 1 && (!settings || settings.camera.portraitLayout !== 'fill');
      let w, h, top;
      if (windowed) { w = fw; h = fw / a; top = Math.round(Math.min(fh * 0.36, fh - h - fh * 0.30)); }
      else { if ((fw / fh > a) === cover) { w = fw; h = fw / a; } else { h = fh; w = fh * a; } top = (fh - h) / 2; }
      Object.assign(pvStage.style, { aspectRatio: '', width: w + 'px', height: h + 'px', left: (fw - w) / 2 + 'px', top: top + 'px', margin: '' });
    } else {
      pvScreen.style.width = '';
      Object.assign(pvStage.style, { aspectRatio: a, height: '', left: '', top: '' });
      // a tall (sideways camera) preview is kept to a sensible height
      pvStage.style.width = side ? Math.round(Math.min(pvScreen.parentElement.clientWidth, window.innerHeight * 0.7 * a)) + 'px' : '';
      pvStage.style.margin = side ? '0 auto' : '';
    }
    const r = pvStage.getBoundingClientRect(); renderer.resize(r.width, r.height);
    const mirror = settings && settings.camera.mirrorPreview ? 'scaleX(-1) ' : '';
    if (side) Object.assign(pvCam.style, { width: r.height + 'px', height: r.width + 'px', left: (r.width - r.height) / 2 + 'px', top: (r.height - r.width) / 2 + 'px', right: 'auto', bottom: 'auto', transform: `${mirror}rotate(${camRot()}deg)` });
    else Object.assign(pvCam.style, { width: '', height: '', left: '', top: '', right: '', bottom: '', transform: `${mirror}rotate(${camRot()}deg)` });
  }
  pvCam.addEventListener('loadedmetadata', sizePreview);
  new ResizeObserver(sizePreview).observe(pvScreen.parentElement);

  // drag to place, wheel to resize
  let drag = null;
  pvStage.addEventListener('pointerdown', (e) => {
    if (!profile) return;
    pvStage.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, px: profile.placement.x, py: profile.placement.y };
  });
  pvStage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const r = pvStage.getBoundingClientRect();
    profile.placement.x = +(drag.px + (e.clientX - drag.x) / r.width).toFixed(4);
    profile.placement.y = +(drag.py + (e.clientY - drag.y) / r.height).toFixed(4);
    renderer.setProfile(profile); syncPlacementInputs(); lastLocalEdit = performance.now();
    throttledSave('drag', () => saveProfile('placement', { x: profile.placement.x, y: profile.placement.y }), 100);
  });
  pvStage.addEventListener('pointerup', () => { drag = null; });
  pvStage.addEventListener('wheel', (e) => {
    if (!profile) return; e.preventDefault();
    profile.placement.scale = +Math.min(2.5, Math.max(0.1, profile.placement.scale * (1 - e.deltaY * 0.001))).toFixed(3);
    renderer.setProfile(profile); syncPlacementInputs(); lastLocalEdit = performance.now();
    throttledSave('wheel', () => saveProfile('placement', { scale: profile.placement.scale }), 120);
  }, { passive: false });
  function syncPlacementInputs() {
    for (const k of ['x', 'y', 'scale']) {
      const el = $(`[data-profile="placement.${k}"]`); el.value = profile.placement[k];
      $(`output[data-for="placement.${k}"]`).textContent = fmt(profile.placement[k]);
    }
  }

  $('#playHere').addEventListener('click', async () => {
    if (!renderer.ready) return toast('The scare hasn’t loaded yet.');
    await audio.resume();
    renderer.setPreview(false);
    try { const { done } = await renderer.show(); await done; } finally { renderer.setPreview(true, true); }
  });

  // ------------------------------------------------------------------ booth commands
  async function cmd(body) {
    try { await api('/api/admin/command', { json: body }); return true; } catch (e) { toast(e.message); return false; }
  }
  for (const b of $$('[data-cmd]')) b.addEventListener('click', () => guardPhoneAction(b.textContent.trim() || b.dataset.cmd, () => cmd({ cmd: b.dataset.cmd }).then(ok => ok && log('Sent ' + b.dataset.cmd))));
  $('#testScare').addEventListener('click', () => guardPhoneAction('Test scare on booth', async () => { if (await cmd({ cmd: 'testScare', capture: true })) log('Test scare sent to booth…'); }));
  $('#pvOnDisplay').addEventListener('change', (e) => cmd({ cmd: 'previewOverlay', on: e.target.checked }));
  $('#openDisplay').addEventListener('click', () => window.open('/display', 'scarebooth-display', 'popup'));
  $('#cancelSession').addEventListener('click', async () => {
    const active = status && status.phase !== 'idle';
    if (active) {
      const c = status.currentCouple ? ` (Couple ${status.currentCouple})` : '';
      if (!confirm(`Cancel the session in progress${c}? Saved files stay on disk, and the next session will reuse${c || ' this number'}.`)) return;
      try {
        const r = await api('/api/admin/cancel', { json: {} });
        const msg = r.nextCouple ? `Session cancelled — next session will still be Couple ${r.nextCouple}.` : 'Session cancelled.';
        toast(msg, true); log(msg);
      } catch (e) { toast(e.message); }
    } else {
      const prev = status && status.nextCouple > 1 ? status.nextCouple - 1 : 1;
      if (!confirm(`No session is running right now. Mark the last session (Couple ${prev}) as cancelled/test so the next couple still gets Couple ${prev}? (Downloaded/saved files are kept.)`)) return;
      try {
        const r = await api('/api/admin/couple', { json: { action: 'cancelLast' } });
        const msg = `Next session set back to Couple ${r.nextCouple} (previous files kept).`;
        toast(msg, true); log(msg);
      } catch (e) { toast(e.message); }
    }
  });
  $('#rewindCouple').addEventListener('click', async () => {
    const active = status && status.phase !== 'idle';
    if (active) {
      const c = status.currentCouple ? `Couple ${status.currentCouple}` : 'this session';
      if (!confirm(`Cancel ${c} and reuse ${c} for the next guests? (Saved files stay on disk.)`)) return;
      try {
        const r = await api('/api/admin/cancel', { json: {} });
        toast(`Cancelled — next couple is still Couple ${r.nextCouple}.`, true);
      } catch (e) { toast(e.message); }
    } else {
      guardPhoneAction('Reuse previous Couple #', async () => {
        try {
          const r = await api('/api/admin/couple', { json: { action: 'cancelLast' } });
          toast(`Next couple set back to Couple ${r.nextCouple} (previous files kept).`, true);
        } catch (e) { toast(e.message); }
      });
    }
  });
  $('#setCoupleBtn').addEventListener('click', () => {
    const n = parseInt($('#nextCoupleInput').value, 10);
    if (!Number.isFinite(n) || n < 1) return toast('Enter a couple number of 1 or higher.');
    guardPhoneAction(`Set next Couple # to ${n}`, async () => {
      try {
        const r = await api('/api/admin/couple', { json: { next: n } });
        toast(`Next session will be Couple ${r.nextCouple}.`, true);
      } catch (e) { toast(e.message); }
    });
  });
  $('#resetAll').addEventListener('click', async () => {
    if (!confirm('Reset every setting (prompts, timing, placement…) to the defaults? Uploaded files are kept.')) return;
    try { onSettings(await api('/api/settings/reset', { json: {} })); toast('Settings reset.', true); } catch (e) { toast(e.message); }
  });

  $('#stripPreviewBtn').addEventListener('click', async () => {
    const vw = pvCam.videoWidth || 1280, vh = pvCam.videoHeight || 720, rot = camRot(), side = rot === 90 || rot === 270;
    const c = document.createElement('canvas'); c.width = side ? vh : vw; c.height = side ? vw : vh;
    const shots = [];
    for (let i = 0; i < 4; i++) {
      if (pvDemo) pvDemo.setPose(i); if (i === 3 && pvDemo) pvDemo.scare();
      await sleep(i === 3 ? 450 : 250);
      const x = c.getContext('2d'); x.save();
      if (settings.camera.mirrorSaved) { x.translate(c.width, 0); x.scale(-1, 1); }
      x.translate(c.width / 2, c.height / 2); x.rotate(rot * Math.PI / 180); x.drawImage(pvCam, -vw / 2, -vh / 2, vw, vh); x.restore();
      shots.push(c.toDataURL('image/jpeg', 0.85));
    }
    if (pvDemo) pvDemo.setPose(0);
    try {
      const { canvas } = await SBStrip.buildStrip({ photos: shots.slice(0, 3), reaction: shots[3], strip: { ...settings.strip, theme: settings.theme.name } });
      $('#stripPreview').src = canvas.toDataURL('image/jpeg', 0.8);
    } catch (e) { toast(e.message); }
  });

  // ------------------------------------------------------------------ status
  function pill(id, ok, warn) { const p = $(id); p.className = 'pill ' + (ok ? 'ok' : warn ? '' : 'bad'); }
  function onStatus(s) {
    status = s;
    if (s.lastScarePerf) showScarePerf(s.lastScarePerf);
    pill('#pDisplay', s.displayOnline);
    pill('#pCamera', s.displayOnline && s.camera.ok);
    pill('#pIpad', s.clients.controller > 0, true);
    pill('#pSound', s.displayOnline && s.camera.audio, !s.displayOnline);
    $('#pIpad').lastChild.textContent = s.clients.controller > 1 ? `iPad ×${s.clients.controller}` : 'iPad';
    $('#stPhase').textContent = s.phase;
    $('#stSession').textContent = s.sessionId || '';
    if ($('#stCouple')) {
      const nc = s.nextCouple || 1;
      $('#stCouple').textContent = s.currentCouple ? `Now: Couple ${s.currentCouple} · Next: ${nc}` : `Next: Couple ${nc}`;
      if (document.activeElement !== $('#nextCoupleInput')) $('#nextCoupleInput').value = nc;
      $('#rewindCouple').textContent = s.currentCouple ? `↩ Cancel & reuse #${s.currentCouple}` : nc > 1 ? `↩ Cancel test / reuse #${nc - 1}` : '↩ At #1';
      $('#rewindCouple').disabled = !s.currentCouple && nc <= 1;
    }
    const cam = s.camera;
    $('#stCamera').innerHTML = s.displayOnline
      ? `${esc(cam.label || '—')}${cam.width ? ` <span class="muted">${cam.width}×${cam.height}</span>` : ''}<div class="small ${cam.ok ? 'muted' : ''}" style="${cam.ok ? '' : 'color:#ff9a9a'}">${esc(cam.message || '')}</div>` +
        (cam.audio ? '' : '<div class="small" style="color:#f3d6a0">Sound is locked on the display — click the display window once (start-scarebooth.bat avoids this).</div>')
      : '<span style="color:#ff9a9a">Display window not open.</span> <span class="muted small">Click “Open display window”, or run start-scarebooth.bat.</span>';
    $('#stScareDisplay').textContent = cam.scareMessage ? 'Display: ' + cam.scareMessage : '';
    $('#stUrls').innerHTML = s.urls.length ? s.urls.map(u => `<a href="${esc(u.url)}" target="_blank">${esc(u.url)}</a>`).join('') : '<span class="muted">No network found — connect this PC to Wi-Fi.</span>';
    if ($('#stRemoteAdminWrap')) {
      const rt = s.remoteAdminTunnel || {};
      const showRemoteBox = !!(s.remoteAdminEnabled && (rt.status === 'online' || rt.status === 'starting' || rt.url || s.urls.length));
      $('#stRemoteAdminWrap').hidden = !showRemoteBox;
      if (showRemoteBox && $('#stRemoteAdmin')) {
        if (rt.url) {
          $('#stRemoteAdmin').innerHTML =
            `<a href="${esc(rt.url)}" target="_blank" style="word-break:break-all;font-size:15px">${esc(rt.url)}</a>` +
            `<div class="inline" style="margin-top:6px;gap:8px;flex-wrap:wrap">` +
            `<button type="button" class="btn small ghost" id="copyRemoteAdminBtn" data-url="${esc(rt.url)}" style="min-height:32px;padding:4px 12px;font-size:13px">📋 Copy Remote Admin Link</button>` +
            `</div>`;
          const cpBtn = $('#copyRemoteAdminBtn');
          if (cpBtn) cpBtn.onclick = async () => {
            try {
              await navigator.clipboard.writeText(rt.url);
              toast('Copied Remote Admin link: ' + rt.url, true);
              cpBtn.textContent = '✓ Copied!';
              setTimeout(() => { cpBtn.textContent = '📋 Copy Remote Admin Link'; }, 2000);
            } catch (_) {
              prompt('Copy this Remote Admin link:', rt.url);
            }
          };
        } else if (rt.status === 'starting') {
          $('#stRemoteAdmin').innerHTML = '<span class="muted small">Creating Cloudflare Remote Admin link… (~5 seconds)</span>';
        } else if (s.urls.length) {
          const lanAdmin = s.urls[0].url.replace(/\/controller$/, '/admin');
          $('#stRemoteAdmin').innerHTML = `<a href="${esc(lanAdmin)}" target="_blank" style="font-size:16px">${esc(lanAdmin)}</a><div class="muted small">Same Wi-Fi only</div>`;
        }
      }
    }
    renderCamSelect();
    // QR host choices
    const hs = $('#shareHost');
    const hostHtml = `<option value="">Automatic (${esc(s.shareHost)})</option>` + s.urls.map(u => `<option value="${esc(u.ip)}">${esc(u.ip)} — ${esc(u.iface)}</option>`).join('');
    if (hs.dataset.html !== hostHtml) { hs.innerHTML = hostHtml; hs.dataset.html = hostHtml; if (settings) hs.value = settings.share.host; }
    $('#printCount').textContent = `Sheets printed: ${s.prints}`;
    renderLights(s.lights); renderWiz(s.wiz); renderMicSelect();
    renderMicHealth(s.micHealth, s.lastMicHealth);
    renderRecoveryState(s);
    renderCloudQueue(s.cloudUpload);
    const t = s.tunnel || {};
    const label = { online: 'Internet link online', starting: 'Connecting…', offline: 'Internet link offline', missing: 'Tunnel tool not installed', off: 'Internet link off (booth Wi-Fi only)' }[t.status] || t.status;
    const ts = $('#tunnelStatus');
    ts.className = 'tunnel-status ' + (t.status || '');
    ts.innerHTML = `<b><span class="dot"></span>${esc(label)}</b>` +
      (t.status === 'online' ? `<div class="muted small">Guests can download from any phone. Current address: <a href="${esc(t.url)}/healthz" target="_blank">${esc(t.url)}</a></div>` : '') +
      (t.message ? `<div class="muted small">${esc(t.message)}</div>` : '');
  }
  // ---- lights
  async function loadLightPorts() {
    try {
      const r = await api('/api/lights/ports');
      const sel = $('#lightsPort'), cur = settings ? settings.lights.port : 'auto';
      sel.innerHTML = r.ports.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('') +
        (cur && !r.ports.some(p => p.id === cur) ? `<option value="${esc(cur)}">${esc(cur)} (not found)</option>` : '');
      sel.value = cur;
    } catch (e) { toast(e.message); }
  }
  $('#lightsRefresh').addEventListener('click', loadLightPorts);
  $('#lightsReconnect').addEventListener('click', () => api('/api/lights/reconnect', { json: {} }).then(() => toast('Reconnecting to the lights…', true)).catch(e => toast(e.message)));
  for (const b of $$('[data-light]')) b.addEventListener('click', () => {
    if (!settings.lights.enabled && !settings.wiz.enabled) return toast('Turn on the lights box or the WiZ bulb first.');
    guardPhoneAction(b.textContent.trim() || ('Test ' + b.dataset.light + ' lights'), async () => {
      const ms = b.dataset.light === 'scare' ? Math.round(settings.timing.burstDurationSec * 1000 + settings.lights.scareFlashExtraMs) : settings.timing.flashMs;
      try { await api('/api/lights/cue', { json: { cue: b.dataset.light, ms } }); } catch (e) { toast(e.message); }
      if (b.dataset.light === 'scare') setTimeout(() => api('/api/lights/cue', { json: { cue: 'session' } }).catch(() => {}), ms + settings.lights.revertDelayMs);
    });
  });
  setTimeout(loadLightPorts, 600);
  function renderLights(L) {
    if (!L) return;
    const st = $('#lightsStatus');
    st.className = 'tunnel-status ' + (!L.enabled ? 'off' : L.connected ? 'online' : 'offline');
    st.innerHTML = `<b><span class="dot"></span>${!L.enabled ? 'Lights control is off' : L.connected ? 'Connected — ' + esc(L.device || '') + ' on ' + esc(L.port || '') : 'Not connected'}</b>` + (L.message ? `<div class="muted small">${esc(L.message)}</div>` : '');
    const k = L.look || {};
    let room = (k.room || 0) / 255;
    const ls = (settings && settings.lights) || {};
    if (ls.relayInvert) room = 1 - room;
    const rc = ls.relayMode === 'scare' ? '255, 40, 50' : '255, 236, 200';
    $('#lpRoom span').textContent = ls.relayMode === 'scare' ? 'Scare relay (pin 10)' : 'Room light';
    $('#lpRoom i').style.background = `rgba(${rc}, ${0.08 + 0.92 * room})`;
    $('#lpRoom i').style.boxShadow = room ? `0 0 ${Math.round(24 * room)}px rgba(${rc},${room})` : 'none';
    const [r, g, b] = k.strip || [0, 0, 0];
    $('#lpStrip i').style.background = `rgb(${r},${g},${b})`;
    $('#lpStrip i').style.boxShadow = (r + g + b) ? `0 0 18px rgb(${r},${g},${b})` : 'none';
    $('#lpStrip').classList.toggle('breathe', k.stripMode === 'breathe');
    const f = (k.flash || 0) / 255;
    $('#lpFlash i').style.background = f ? `rgba(255,255,255,${0.3 + 0.7 * f})` : '#1a1112';
    $('#lpFlash i').style.boxShadow = f ? '0 0 30px #fff' : 'none';
    const nn = (k.neon || [0, 0, 0]).map(v => (v ? 255 : 0)), on = nn.some(Boolean);
    $('#lpNeon i').style.background = on ? `rgb(${nn.join(',')})` : '#1a1112';
    $('#lpNeon i').style.boxShadow = on ? `0 0 22px rgb(${nn.join(',')})` : 'none';
  }

  // ---- WiZ bulb colour choices: whites use the bulb's own white LEDs, colours use the colour LEDs
  const WIZ_WHITES = [['Candle', 2200], ['Warm white', 2700], ['Light warm', 3500], ['Neutral', 4200], ['Cool white', 6500]];
  const WIZ_COLOURS = { idle: [['Blush pink', '#ff6fa0'], ['Rose', '#ff2d6a']], session: [['Blush pink', '#ff6fa0'], ['Rose', '#ff2d6a']],
    scare: [['Blood red', '#ff0000'], ['Deep red', '#a80000'], ['Crimson', '#ff1240'], ['Purple', '#7a00ff'], ['Toxic green', '#00ff3c']] };
  const kHex = (k) => { const t = k / 100, c = v => Math.max(0, Math.min(255, Math.round(v)));
    const r = t <= 66 ? 255 : 329.7 * Math.pow(t - 60, -0.1332), g = t <= 66 ? 99.47 * Math.log(t) - 161.12 : 288.12 * Math.pow(t - 60, -0.0755), b = t >= 66 ? 255 : t <= 19 ? 0 : 138.52 * Math.log(t - 10) - 305.04;
    return `rgb(${c(r)},${c(g)},${c(b)})`; };
  function renderWizSwatches() {
    const W = settings.wiz;
    for (const key of ['idle', 'session', 'scare']) {
      const box = $(`.wiz-swatches[data-wiz-key="${key}"]`); if (!box) continue;
      const white = key !== 'scare' && W[key + 'Mode'] !== 'color', temp = W[key + 'Temp'], col = (W[key + 'Color'] || '').toLowerCase();
      const items = [];
      if (key !== 'scare') for (const [n, k] of WIZ_WHITES) items.push({ n, bg: kHex(k), on: white && Math.abs(temp - k) < 150, patch: { [key + 'Mode']: 'white', [key + 'Temp']: k } });
      for (const [n, c] of WIZ_COLOURS[key]) items.push({ n, bg: c, on: !white && col === c, patch: key === 'scare' ? { scareColor: c } : { [key + 'Mode']: 'color', [key + 'Color']: c } });
      const custom = !white && !items.some(i => i.on);
      box.innerHTML = items.map((i, x) => `<button type="button" class="wiz-sw${i.on ? ' on' : ''}" data-i="${x}"><i style="background:${i.bg}"></i>${esc(i.n)}</button>`).join('') +
        `<label class="wiz-sw custom${custom ? ' on' : ''}"><i style="background:${esc(W[key + 'Color'] || '#ffffff')}"></i>Custom<input type="color" value="${esc(W[key + 'Color'] || '#ffffff')}"></label>`;
      $$('button.wiz-sw', box).forEach(b => b.addEventListener('click', () => savePatch({ wiz: items[+b.dataset.i].patch })));
      $('input[type=color]', box).addEventListener('change', (e) => savePatch({ wiz: key === 'scare' ? { scareColor: e.target.value } : { [key + 'Mode']: 'color', [key + 'Color']: e.target.value } }));
      const fine = $(`.wiz-white[data-wiz-mode="${key}"]`); if (fine) fine.hidden = !white;
      const now = $(`[data-wiz-now="${key}"]`);
      if (now) now.textContent = white ? `— white ${temp} K` : `— colour ${W[key + 'Color']}`;
    }
  }

  // ---- WiZ bulb
  function renderWiz(W) {
    if (!W) return;
    const st = $('#wizStatus'), on = W.bulbs.filter(b => b.online).length;
    st.className = 'tunnel-status ' + (!W.enabled ? 'off' : on ? 'online' : 'offline');
    st.innerHTML = `<b><span class="dot"></span>${!W.enabled ? 'WiZ control is off' : !W.bulbs.length ? 'No bulb set' : on === W.bulbs.length ? 'Connected — ' + W.bulbs.map(b => esc(b.ip)).join(', ') : `${on} of ${W.bulbs.length} bulb(s) answering`}</b>` +
      (W.bulbs.length > 1 || (W.enabled && on < W.bulbs.length) ? `<div class="muted small">${W.bulbs.map(b => `${esc(b.ip)}: ${b.online ? 'online' : 'not answering'}`).join(' · ')}</div>` : '') +
      (W.message && !(W.enabled && W.bulbs.length && on) ? `<div class="muted small">${esc(W.message)}</div>` : '');
    const k = W.look || {}, i = $('#lpWiz i');
    if (k.on && W.enabled) { const a = 0.35 + 0.65 * (k.dimming || 0) / 100; i.style.background = k.color; i.style.opacity = a; i.style.boxShadow = `0 0 26px ${k.color}`; }
    else { i.style.background = '#1a1112'; i.style.opacity = 1; i.style.boxShadow = 'none'; }
  }
  $('#wizFind').addEventListener('click', async (e) => {
    const btn = e.currentTarget, box = $('#wizFound');
    btn.disabled = true; btn.textContent = 'Searching…';
    try {
      const r = await api('/api/wiz/discover', { json: {} });
      box.hidden = false;
      box.innerHTML = r.bulbs.length
        ? r.bulbs.map(b => `<div><b>${esc(b.ip)}</b> <span class="muted small">${esc(b.module || '')} ${esc(b.mac || '')}</span> <button class="btn small ghost" data-wiz-ip="${esc(b.ip)}">Use</button></div>`).join('')
        : '<span class="muted small">No WiZ bulbs answered. Check the bulb is on, set up in the WiZ app, and on the same router as this PC (not a guest network).</span>';
      for (const u of $$('[data-wiz-ip]', box)) u.addEventListener('click', () => {
        const cur = (settings.wiz.bulbs || '').split(/[\s,;]+/).filter(Boolean);
        if (!cur.includes(u.dataset.wizIp)) cur.push(u.dataset.wizIp);
        savePatch({ wiz: { bulbs: cur.join(', '), enabled: true } });
        toast('Bulb added — press “Test jump-scare lights”.', true);
      });
    } catch (err) { toast(err.message); }
    btn.disabled = false; btn.textContent = 'Find bulbs';
  });

  // ---- microphones (listed by the display page)
  function renderMicSelect() {
    const sel = $('#micSelect');
    const mics = (status && status.camera && status.camera.mics) || [];
    const cur = settings ? settings.record.micId : '';
    const html = `<option value="">Default microphone</option>` + mics.map(m => `<option value="${esc(m.deviceId)}">${esc(m.label)}</option>`).join('') +
      (cur && !mics.some(m => m.deviceId === cur) ? `<option value="${esc(cur)}">${esc(settings.record.micLabel || 'Saved microphone (not connected)')}</option>` : '');
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
    sel.value = cur;
  }
  $('#micSelect').addEventListener('change', (e) => {
    const opt = e.target.selectedOptions[0];
    savePatch({ record: { micId: e.target.value, micLabel: e.target.value ? opt.textContent : '' } });
  });

  $('#restartLink').addEventListener('click', async () => { try { await api('/api/admin/restart-link', { json: {} }); toast('Restarting the internet link…', true); } catch (e) { toast(e.message); } });
  $('#resetPrints').addEventListener('click', async () => { if (confirm('Reset the printed-sheets counter to 0?')) { try { await api('/api/admin/reset-prints', { json: {} }); } catch (e) { toast(e.message); } } });

  const MIC_REASON_LABELS = {
    ok: 'Audio OK',
    checking: 'Recording (summary on finish)',
    idle: 'Standby (waiting for session)',
    disabled: 'Mic recording off',
    no_audio_track: 'No mic / audio track missing',
    track_ended: 'Disconnected (track ended)',
    track_muted: 'Muted (hardware / OS mute)',
    silent_signal: 'Silent (near-zero signal)',
    context_suspended: 'Click display window to unlock audio',
  };
  let lastLoggedMicAlert = '';
  function renderMicHealth(mh, lastMh) {
    const recAudioOn = !!(settings ? (settings.record && settings.record.enabled && settings.record.audio) : true);
    const displayUp = !!(status && status.displayOnline);
    const m = mh || { micStatusReason: recAudioOn ? 'idle' : 'disabled', micAudioDetected: null, micPeakRms: 0, micCurrentRms: 0, micDeviceLabel: '' };
    const reason = !recAudioOn ? 'disabled' : (m.micStatusReason || 'idle');
    const bad = displayUp && recAudioOn && reason !== 'disabled' && (
      m.micAudioDetected === false ||
      m.micTrackEnded ||
      m.micPresent === false ||
      ['no_audio_track', 'track_ended', 'track_muted', 'silent_signal'].includes(reason)
    );
    const good = displayUp && recAudioOn && (m.micAudioDetected === true || reason === 'ok');
    const warn = !displayUp || !recAudioOn || ['idle', 'checking', 'context_suspended'].includes(reason);
    if ($('#pMic')) pill('#pMic', good, warn && !bad);

    const banner = $('#micAlertBanner'), bannerSub = $('#micAlertBannerSub');
    if (banner) {
      banner.hidden = !bad;
      if (bad && bannerSub) {
        const dev = m.micDeviceLabel || (settings && settings.record && settings.record.micLabel) || 'Default microphone';
        const hint = (reason === 'no_audio_track' || reason === 'track_ended' || m.micPresent === false)
          ? 'Microphone appears unplugged or unavailable — check USB/audio cable connection or wireless receiver power.'
          : 'Check mic cable connection, physical mute/power switch, or wireless receiver battery.';
        bannerSub.textContent = `${hint} (Reason: ${MIC_REASON_LABELS[reason] || reason} · Device: ${dev})`;
      }
    }
    const alertKey = bad ? `${m.sessionId || 'idle'}:${reason}` : '';
    if (alertKey && alertKey !== lastLoggedMicAlert) {
      lastLoggedMicAlert = alertKey;
      log(`⚠ No Mic Audio Detected (${MIC_REASON_LABELS[reason] || reason})`);
    } else if (!bad) {
      lastLoggedMicAlert = '';
    }

    const activeDev = m.micDeviceLabel || (settings && settings.record && settings.record.micLabel) || ((status && status.camera && status.camera.mics && status.camera.mics[0] && status.camera.mics[0].label) || 'Default microphone');
    const peakStr = typeof m.micPeakRms === 'number' ? m.micPeakRms.toFixed(4) : '0.0000';
    const badgeCls = good ? 'ok' : bad ? 'bad' : reason === 'checking' || reason === 'context_suspended' ? 'warn' : '';
    const badgeTxt = !displayUp ? 'Display offline' : (MIC_REASON_LABELS[reason] || reason);

    if ($('#stMic')) {
      if (!displayUp) {
        $('#stMic').innerHTML = '<span class="muted">Waiting for display…</span>';
      } else if (!recAudioOn) {
        $('#stMic').innerHTML = '<span class="muted">Off in Session video settings</span>';
      } else {
        $('#stMic').innerHTML = `<span class="mic-badge ${badgeCls}">${esc(badgeTxt)}</span>` +
          `<div class="small ${bad ? '' : 'muted'}" style="${bad ? 'color:#ff9a9a;margin-top:4px' : 'margin-top:4px'}">${esc(activeDev)} · Peak RMS ${peakStr}</div>`;
      }
    }

    if ($('#micDiagBadge')) {
      $('#micDiagBadge').className = 'mic-badge ' + badgeCls;
      $('#micDiagBadge').textContent = badgeTxt;
    }
    if ($('#micDiagRms')) {
      $('#micDiagRms').textContent = `Peak RMS: ${peakStr} (${reason})`;
    }
    if ($('#micDiagMeter')) {
      $('#micDiagMeter').classList.toggle('bad', bad);
      const bar = $('#micDiagMeter i');
      const pct = Math.max(0, Math.min(100, Math.round(Math.sqrt(Math.min(1, (m.micPeakRms || 0) / 0.18)) * 100)));
      if (bar) bar.style.width = (recAudioOn && displayUp ? pct : 0) + '%';
    }
    if ($('#micDiagDevice')) {
      $('#micDiagDevice').textContent = 'Active device: ' + (recAudioOn ? activeDev : 'Disabled');
    }
    if ($('#micDiagLast')) {
      const lm = lastMh || (status && status.lastMicHealth);
      if (!lm) {
        $('#micDiagLast').textContent = 'Last session: No recorded session yet';
      } else {
        const who = lm.coupleNo ? `Couple ${lm.coupleNo}` : (lm.sessionId || 'Previous');
        const det = lm.micAudioDetected === true
          ? `Audio detected ✓ (peak RMS ${(Number(lm.micPeakRms) || 0).toFixed(4)})`
          : lm.micAudioDetected === false
            ? `No mic audio ✕ (${lm.micStatusReason || 'silent'})`
            : `${lm.micStatusReason || 'n/a'}`;
        $('#micDiagLast').innerHTML = `Last session (<b>${esc(who)}</b>): <span style="color:${lm.micAudioDetected === false ? '#ff9a9a' : lm.micAudioDetected === true ? '#9fd8a2' : 'inherit'}">${esc(det)}</span>`;
      }
    }
  }

  let lastSseAt = 0;
  SB.connect('admin', {
    settings: (p) => { lastSseAt = Date.now(); onSettings(p); },
    status: (s) => { lastSseAt = Date.now(); onStatus(s); },
    testResult: (r) => {
      lastSseAt = Date.now();
      if (r.kind === 'print') { toast(r.message, r.ok !== false); log(r.message); return; }
      if (!r.ok) { toast('Test scare failed: ' + r.error); log('Test failed: ' + r.error); return; }
      const msg = `Test scare OK — visible ${r.scareStartToVisibleMs} ms after trigger; ${r.frames} reaction frames over ${(r.burstSpanMs / 1000).toFixed(2)} s` +
        (r.frames ? ` (saved in data\\tests\\${r.run})` : '') + (r.soundEnabled ? '' : ' — SOUND IS LOCKED on the display');
      toast(msg, r.soundEnabled, 9000); log(msg);
    },
    scarePerf: showScarePerf,
    connection: (on) => { connected = on; pill('#pServer', on); if (!on) toast('Lost connection to the ScareBooth server. Is its window still open?'); },
  });

  // Immediate HTTP bootstrap + remote tunnel fallback (Cloudflare / mobile Safari can buffer EventSource frames)
  function syncAdminSnapshot(includeSettings) {
    if (includeSettings || !settings) {
      api('/api/settings').then(p => { pill('#pServer', true); onSettings(p); }).catch(() => {});
    }
    api('/api/status').then(s => { pill('#pServer', true); onStatus(s); }).catch(() => {});
  }
  syncAdminSnapshot(true);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncAdminSnapshot(true);
    });
    setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - lastSseAt > 6000) {
        syncAdminSnapshot(!settings);
      }
    }, 6000);
  }

  /** How smoothly the last scare played on the booth screen, with a plain-language reason if it lagged. */
  function showScarePerf(p) {
    const el = $('#scarePerf'); if (!p || !p.at) return;
    const smooth = p.fps >= 45 && p.stalls <= 2, ok = p.fps >= 28 && p.stalls <= 6;
    const tips = [];
    if (p.software) tips.push('<b>Graphics acceleration is OFF in the browser</b>, so the processor draws everything. In Chrome or Edge: Settings → System → turn on <i>Use graphics acceleration when available</i>, then restart ScareBooth.');
    if (!p.software && p.dropped > 3) tips.push(`The scare clip itself is hard to decode (${p.dropped} frames dropped${p.clip && p.clip !== 'image' ? ', clip ' + esc(p.clip) : ''}). Use a smaller clip (720p–1080p, 30 fps) or a green-screen MP4 with chroma key.`);
    if (!ok && !p.software && p.recording) tips.push('The PC is busy during the scare. Set <i>Session video size</i> to 720p (Session video card), plug the laptop into power, close other apps, and set Windows power mode to <i>Best performance</i>.');
    if (!ok && !tips.length) tips.push('The PC is struggling to draw the screen. Plug the laptop into power, close other apps, and set Windows power mode to <i>Best performance</i>.');
    el.hidden = false;
    el.className = 'scare-perf ' + (smooth ? 'good' : ok ? '' : 'bad');
    el.innerHTML = `<b>Last ${p.test ? 'test ' : ''}scare: ${smooth ? 'smooth' : ok ? 'a little uneven' : 'laggy'}</b> — screen ${Math.round(p.fps)} fps, ` +
      `clip ${Math.round(p.videoFps)} fps, longest pause ${Math.round(p.worstMs)} ms.<br><span class="muted">Graphics: ${esc(p.gpu || 'unknown')}</span>` +
      (smooth ? '' : '<br>' + tips.join('<br>'));
  }

  let lastPrinters = null;
  function updateDnpNote() {
    const name = (settings && settings.print.printerName) || (lastPrinters && lastPrinters.default) || '';
    const el = $('#dnpNote'); if (el) el.hidden = !/dnp|ds-?rx1|ds-?620|ds-?40|ds-?820/i.test(name);
  }
  async function loadPrinters() {
    const sel = $('#printerSelect'), note = $('#printerNote');
    note.textContent = 'Looking for printers…';
    try {
      const r = await api('/api/printers');
      const cur = settings ? settings.print.printerName : '';
      sel.innerHTML = `<option value="">Windows default printer${r.default ? ' (' + esc(r.default) + ')' : ''}</option>` +
        r.printers.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('') +
        (cur && !r.printers.includes(cur) ? `<option value="${esc(cur)}">${esc(cur)} (not found)</option>` : '');
      sel.value = cur;
      const pdfDefault = !cur && /pdf|xps|onenote|fax/i.test(r.default || '');
      lastPrinters = r;
      updateDnpNote();
      note.innerHTML = pdfDefault ? '<span style="color:#f3d6a0">The Windows default is a PDF/virtual printer — pick your photo printer above.</span>' : `${r.printers.length} printer(s) found.`;
    } catch (e) {
      sel.innerHTML = `<option value="${esc(settings ? settings.print.printerName : '')}">${esc((settings && settings.print.printerName) || 'Windows default printer')}</option>`;
      note.textContent = e.message;
    }
  }
  $('#refreshPrinters').addEventListener('click', () => { loadPrinters(); loadPrintQueue(); });
  setTimeout(loadPrinters, 800);

  // ---- live Windows Print Queue viewer & delete controls
  let pqBusy = false;
  async function loadPrintQueue() {
    if (pqBusy || document.hidden) return;
    const info = $('#pqPrinterInfo'), box = $('#pqList'), clearBtn = $('#pqClear');
    if (!box) return;
    try {
      const r = await api('/api/print-queue');
      if (!r.ok) { box.textContent = r.error || 'Could not read print queue.'; return; }
      const jobs = Array.isArray(r.jobs) ? r.jobs : [];
      if (info) {
        const stColor = r.offline ? '#f3d6a0' : '#9fd8a2';
        info.innerHTML = r.printer ? `— <b>${esc(r.printer)}</b> (<span style="color:${stColor}">${esc(r.printerState || 'Ready')}</span>)` : '';
      }
      if (clearBtn) {
        clearBtn.hidden = jobs.length === 0;
        clearBtn.textContent = `🗑 Clear all (${jobs.length})`;
      }
      if (!jobs.length) {
        box.innerHTML = '<span style="color:#9fd8a2">Queue is empty (0 jobs waiting).</span>';
      } else {
        box.innerHTML = jobs.map(j => `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 10px;margin-top:5px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);border-radius:8px">
            <div>
              <b style="color:#ffd0d4">#${j.id} · ${esc(j.document || 'Strip')}</b>
              <span class="muted"> · ${esc(j.status || 'Queued')}${j.submitted ? ' · ' + esc(j.submitted) : ''}</span>
            </div>
            <button type="button" class="btn small ghost" data-pq-del="${j.id}" style="padding:4px 10px;min-height:0;color:#ffb3bc">✕ Delete</button>
          </div>`).join('');
      }
    } catch (_) {}
  }
  if ($('#pqRefresh')) $('#pqRefresh').addEventListener('click', loadPrintQueue);
  if ($('#pqClear')) $('#pqClear').addEventListener('click', async () => {
    if (!confirm('Delete ALL waiting print jobs from the Windows Print Queue?')) return;
    pqBusy = true;
    try {
      await api('/api/print-queue', { json: { action: 'clear' } });
      toast('Cleared all jobs from the print queue.', true);
    } catch (e) { toast(e.message); }
    pqBusy = false;
    loadPrintQueue();
  });
  if ($('#pqList')) $('#pqList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-pq-del]');
    if (!b) return;
    const jobId = Number(b.dataset.pqDel);
    b.disabled = true;
    pqBusy = true;
    try {
      await api('/api/print-queue', { json: { action: 'delete', jobId } });
      toast(`Removed print job #${jobId} from queue.`, true);
    } catch (er) { toast(er.message); }
    pqBusy = false;
    loadPrintQueue();
  });
  $('#printerSelect').addEventListener('change', () => setTimeout(loadPrintQueue, 300));
  setTimeout(loadPrintQueue, 1000);
  setInterval(loadPrintQueue, 5000);

  // ---- Quick Recovery (guarded, rate-limited staff actions) & Remote Lock
  let forceResetTimer = null;
  function showRecoveryMsg(msg, kind = '') {
    const el = $('#recoveryFeedback');
    if (!el) return;
    el.hidden = !msg;
    el.className = 'recovery-feedback' + (kind ? ' ' + kind : '');
    el.textContent = msg || '';
  }
  function hideForceReset() {
    clearTimeout(forceResetTimer);
    if ($('#recForceRow')) $('#recForceRow').hidden = true;
  }
  function startCooldown(btn, subEl, sec, defaultSub) {
    if (!btn) return;
    let left = Math.max(1, Math.round(sec));
    btn.disabled = true;
    const tick = () => {
      if (subEl) subEl.textContent = `Cooldown: wait ${left}s…`;
      if (left <= 0) {
        clearInterval(iv);
        btn.disabled = false;
        if (subEl) subEl.textContent = defaultSub;
        if (status) renderRecoveryState(status);
      }
      left--;
    };
    const iv = setInterval(tick, 1000);
    tick();
  }
  function renderRecoveryState(s) {
    if (!s) return;
    const isRemoteHost = !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    if ($('#adminLogoutBtn')) $('#adminLogoutBtn').hidden = !(s.remoteAdminEnabled && isRemoteHost);
    const activeGuest = !['idle', 'done'].includes(s.phase);
    const notIdle = s.phase !== 'idle';
    if ($('#recPhaseHint')) {
      $('#recPhaseHint').textContent = notIdle
        ? `Session active (${s.phase}${s.currentCouple ? ' · Couple ' + s.currentCouple : ''}) — destructive tests paused`
        : 'Booth is idle — all recovery actions ready';
    }
    if (!notIdle) hideForceReset();
    const testBtn = $('#recTestBtn'), testSub = $('#recTestSub');
    if (testBtn && !testBtn.dataset.cooling) {
      testBtn.disabled = notIdle;
      if (testSub) testSub.textContent = notIdle ? `Paused during "${s.phase}"` : 'Short light pulse + mic check (idle only)';
    }
    const repBtn = $('#recReprintBtn'), repSub = $('#recReprintSub');
    if (repBtn && !repBtn.dataset.cooling) {
      repBtn.disabled = activeGuest;
      if (repSub) repSub.textContent = activeGuest ? `Paused during "${s.phase}"` : 'Reprint latest finished strip · 10s cooldown';
    }
  }
  if ($('#recReprintBtn')) $('#recReprintBtn').addEventListener('click', () => guardPhoneAction('Reprint Last Strip', async () => {
    const btn = $('#recReprintBtn'), sub = $('#recReprintSub');
    btn.disabled = true;
    try {
      const r = await api('/api/admin/recovery/reprint-last', { json: {} });
      toast(r.message || 'Reprinting last strip…', true);
      showRecoveryMsg(r.message || 'Reprint sent.', 'good');
      log(r.message || 'Recovery reprint sent.');
      btn.dataset.cooling = '1';
      startCooldown(btn, sub, r.cooldownSec || 10, 'Reprint latest finished strip · 10s cooldown');
      setTimeout(() => { delete btn.dataset.cooling; if (status) renderRecoveryState(status); }, ((r.cooldownSec || 10) + 1) * 1000);
    } catch (e) {
      showRecoveryMsg(e.message, 'bad');
      toast(e.message);
      const wait = e.data && e.data.retryAfterSec;
      if (wait) {
        btn.dataset.cooling = '1';
        startCooldown(btn, sub, wait, 'Reprint latest finished strip · 10s cooldown');
        setTimeout(() => { delete btn.dataset.cooling; if (status) renderRecoveryState(status); }, (wait + 1) * 1000);
      } else {
        btn.disabled = false;
        if (status) renderRecoveryState(status);
      }
    }
  }));
  async function sendRecoveryReset(force) {
    const btn = $('#recResetBtn'), sub = $('#recResetSub');
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/admin/recovery/reset-session', { json: { force: !!force } });
      hideForceReset();
      toast(r.message || 'Session reset.', true);
      showRecoveryMsg(r.message || 'Session reset to idle.', 'good');
      log(r.message || 'Recovery session reset.');
      startCooldown(btn, sub, 3, 'Clears hung state · guarded if active');
    } catch (e) {
      if (btn) btn.disabled = false;
      if (e.status === 409 && e.data && e.data.requiresForce) {
        if ($('#recForceMsg')) $('#recForceMsg').textContent = '⚠ ' + e.message;
        if ($('#recForceRow')) $('#recForceRow').hidden = false;
        showRecoveryMsg(e.message, 'bad');
        clearTimeout(forceResetTimer);
        forceResetTimer = setTimeout(hideForceReset, 12000);
        return;
      }
      showRecoveryMsg(e.message, 'bad');
      toast(e.message);
    }
  }
  if ($('#recResetBtn')) $('#recResetBtn').addEventListener('click', () => {
    if (status && status.phase !== 'idle') return sendRecoveryReset(false); // active session already triggers two-step Force Reset row
    guardPhoneAction('Reset Stuck Session', () => sendRecoveryReset(false));
  });
  if ($('#recForceConfirmBtn')) $('#recForceConfirmBtn').addEventListener('click', () => sendRecoveryReset(true));
  if ($('#recForceCancelBtn')) $('#recForceCancelBtn').addEventListener('click', () => { hideForceReset(); showRecoveryMsg('Session kept running.', ''); });

  if ($('#recTestBtn')) $('#recTestBtn').addEventListener('click', () => guardPhoneAction('Test Lights & Mic', async () => {
    const btn = $('#recTestBtn'), sub = $('#recTestSub');
    btn.disabled = true;
    try {
      const r = await api('/api/admin/recovery/test-lights-mic', { json: {} });
      toast('Lights & Mic check complete.', true);
      showRecoveryMsg(r.message || 'Lights & Mic check OK.', 'good');
      log('Lights & Mic check: ' + (r.message || 'OK'));
      btn.dataset.cooling = '1';
      startCooldown(btn, sub, r.cooldownSec || 5, 'Short light pulse + mic check (idle only)');
      setTimeout(() => { delete btn.dataset.cooling; if (status) renderRecoveryState(status); }, ((r.cooldownSec || 5) + 1) * 1000);
    } catch (e) {
      showRecoveryMsg(e.message, 'bad');
      toast(e.message);
      const wait = e.data && e.data.retryAfterSec;
      if (wait) {
        btn.dataset.cooling = '1';
        startCooldown(btn, sub, wait, 'Short light pulse + mic check (idle only)');
        setTimeout(() => { delete btn.dataset.cooling; if (status) renderRecoveryState(status); }, (wait + 1) * 1000);
      } else {
        btn.disabled = false;
        if (status) renderRecoveryState(status);
      }
    }
  }));

  if ($('#phoneConfirmYes')) $('#phoneConfirmYes').addEventListener('click', async () => {
    const yesBtn = $('#phoneConfirmYes');
    if (pendingPhoneAction) {
      const act = pendingPhoneAction;
      pendingPhoneAction = null;
      if (!pendingPhonePatch) hidePhoneConfirmBar();
      await act.fn();
      return;
    }
    if (!pendingPhonePatch) { hidePhoneConfirmBar(); return; }
    const patchToSend = pendingPhonePatch;
    pendingPhonePatch = null;
    pendingPhoneLabels.clear();
    yesBtn.disabled = true;
    yesBtn.textContent = 'Saving…';
    const ok = await commitSavePatch(patchToSend);
    yesBtn.disabled = false;
    yesBtn.textContent = '✓ Confirm';
    hidePhoneConfirmBar();
    if (ok) toast('Change confirmed & saved!', true, 3000);
    else if (lastServerPayload) onSettings(lastServerPayload, true);
  });

  if ($('#phoneConfirmNo')) $('#phoneConfirmNo').addEventListener('click', () => {
    for (const k of Object.keys(throttles)) clearTimeout(throttles[k]);
    pendingPhoneAction = null;
    const hadPatch = !!pendingPhonePatch;
    pendingPhonePatch = null;
    pendingPhoneLabels.clear();
    lastLocalEdit = 0;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    hidePhoneConfirmBar();
    if (hadPatch && lastServerPayload) {
      onSettings(lastServerPayload, true);
      if (status) onStatus(status);
      if ($('#printerSelect') && settings) $('#printerSelect').value = settings.print.printerName || '';
      if ($('#lightsPort') && settings) $('#lightsPort').value = settings.lights.port || 'auto';
      toast('Change cancelled — reverted to booth settings.', false, 2500);
    }
  });
  if ($('#adminLogoutBtn')) $('#adminLogoutBtn').addEventListener('click', async () => {
    try { await api('/api/admin/logout', { json: {} }); } catch (_) {}
    window.location.href = '/admin';
  });

  // ---- Cloud Upload Queue (Google Drive) rendering & controls
  function renderCloudQueue(c) {
    if (!$('#cloudCard')) return;
    const q = c || { configured: false, mode: 'disabled', stateLabel: 'Unconfigured', counts: { uploaded: 0, pending: 0, failed: 0 }, pausedByOperator: false, pausedBySession: false, activeItem: null, lastError: '', folderUrl: null };
    const counts = q.counts || { uploaded: 0, pending: 0, failed: 0 };
    if ($('#cloudCntUploaded')) $('#cloudCntUploaded').textContent = String(counts.uploaded || 0);
    if ($('#cloudCntPending')) $('#cloudCntPending').textContent = String(counts.pending || 0);
    if ($('#cloudCntFailed')) $('#cloudCntFailed').textContent = String(counts.failed || 0);

    const badge = $('#cloudBadge');
    if (badge) {
      const cls = !q.configured ? '' : q.uploading ? 'ok' : counts.failed > 0 ? 'bad' : (q.pausedByOperator || q.pausedBySession || counts.pending > 0) ? 'warn' : 'ok';
      badge.className = 'mic-badge' + (cls ? ' ' + cls : '');
      badge.textContent = q.stateLabel || (q.configured ? 'Ready' : 'Unconfigured');
    }

    const link = $('#cloudFolderLink');
    if (link) {
      link.hidden = !q.folderUrl;
      if (q.folderUrl) link.href = q.folderUrl;
    }

    const info = $('#cloudActiveInfo');
    if (info) {
      if (!q.configured) {
        info.innerHTML = 'Drive upload is currently off — set <code>GDRIVE_CLIENT_ID</code> + <code>GDRIVE_CLIENT_SECRET</code> + <code>GDRIVE_REFRESH_TOKEN</code> (or <code>GDRIVE_RCLONE_REMOTE</code>) to enable post-session strip &amp; video uploads.';
      } else if (q.uploading && q.activeItem) {
        const a = q.activeItem;
        const who = a.coupleNo ? `Couple ${a.coupleNo}` : a.sessionId;
        info.textContent = `Uploading ${a.kind} (${a.remoteName || a.fileName}) for ${who} · mode: ${q.mode} · sequential (1 at a time)`;
      } else if (q.pausedByOperator) {
        info.textContent = `Queue paused by operator (${counts.pending || 0} waiting) · mode: ${q.mode}`;
      } else if (q.pausedBySession) {
        info.textContent = `Auto-paused while guest session / recording is active — resumes automatically once idle/done · mode: ${q.mode}`;
      } else {
        info.textContent = `Mode: ${q.mode} · uploads newest session first (strip first, then session video) whenever booth is idle/done.`;
      }
    }

    const errBox = $('#cloudErrorBox');
    if (errBox) {
      errBox.hidden = !q.lastError;
      errBox.textContent = q.lastError ? `Last upload error: ${q.lastError}` : '';
    }

    const pauseBtn = $('#cloudPauseBtn');
    if (pauseBtn) {
      pauseBtn.disabled = !q.configured;
      pauseBtn.textContent = q.pausedByOperator ? '▶ Resume Queue' : '⏸ Pause Queue';
      pauseBtn.dataset.paused = q.pausedByOperator ? '1' : '0';
    }
    const retryBtn = $('#cloudRetryBtn');
    if (retryBtn) {
      retryBtn.disabled = !q.configured || !(counts.failed > 0);
      retryBtn.textContent = counts.failed > 0 ? `↻ Retry Failed (${counts.failed})` : '↻ Retry Failed';
    }
  }

  if ($('#cloudPauseBtn')) $('#cloudPauseBtn').addEventListener('click', async () => {
    const btn = $('#cloudPauseBtn');
    const wantPaused = btn.dataset.paused !== '1';
    btn.disabled = true;
    try {
      const r = await api('/api/admin/cloud/pause', { json: { paused: wantPaused } });
      if (r.cloudUpload) renderCloudQueue(r.cloudUpload);
      toast(wantPaused ? 'Cloud upload queue paused.' : 'Cloud upload queue resumed.', true);
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
    }
  });
  if ($('#cloudRetryBtn')) $('#cloudRetryBtn').addEventListener('click', async () => {
    const btn = $('#cloudRetryBtn');
    btn.disabled = true;
    try {
      const r = await api('/api/admin/cloud/retry', { json: {} });
      if (r.cloudUpload) renderCloudQueue(r.cloudUpload);
      toast(`Queued ${r.retried || 0} failed session(s) for retry.`, true);
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
    }
  });

  api('/api/sessions').then(r => { $('#dataDir').textContent = 'Photos are stored in: ' + r.sessionsDir; }).catch(() => {});
  window.__admin = { renderer };
})();
