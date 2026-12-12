/* Slide Remote – phone */
const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } },
  set: (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) {} },
  del: (k) => { try { sessionStorage.removeItem(k); } catch (e) {} }
};
const ROOM_RE = /^[A-Za-z0-9_-]{16,32}$/;
const socket = io();
let room = '';
let st = { page: 1, total: 0, scale: 1, aspect: 16 / 9, fileName: '' };
let mode = 'laser', color = '#ff5a4e';
const send = (m) => socket.emit('cmd', m);
const COLORS = ['#ff5a4e', '#ffd23f', '#3dd6c6', '#4da3ff', '#ffffff', '#111111'];

/* ---------- which screen? ---------- */
const fromUrl = new URLSearchParams(location.search).get('room') || '';
if (ROOM_RE.test(fromUrl)) {
  room = fromUrl; store.set('sr.rc', room);
  history.replaceState(null, '', '/remote.html'); // keep the token out of the address bar / history
} else room = store.get('sr.rc');

function showScan(msg) {
  $('ctl').classList.add('hidden'); $('scan').classList.remove('hidden');
  if (msg) setScanMsg(msg, true);
}
function showCtl() { stopScan(); $('scan').classList.add('hidden'); $('ctl').classList.remove('hidden'); }

/* ---------- join ---------- */
function join() {
  if (!ROOM_RE.test(room)) return showScan();
  socket.emit('join-room', { room }, (res) => {
    if (!res || !res.ok) {
      store.del('sr.rc'); room = '';
      return showScan((res && res.error) || 'Could not connect. Scan the QR code again.');
    }
    showCtl();
    applyState(res.state || {});
    if (!res.hostOnline) hostGone();
  });
}
socket.on('connect', join);
function hostGone() { $('dot').classList.remove('live'); $('fname').textContent = 'Laptop disconnected'; }
socket.on('host-left', hostGone);
socket.on('host-back', () => { $('dot').classList.add('live'); });
$('leave').onclick = () => { store.del('sr.rc'); room = ''; location.href = '/'; };

/* ---------- QR scanner ---------- */
let stream = null, scanning = false, detector = null;
function setScanMsg(t, err) { const m = $('scanMsg'); m.textContent = t || ''; m.className = err ? 'err' : 'muted'; }

function roomFromQr(text) {
  try {
    const u = new URL(text);
    const r = u.searchParams.get('room') || '';
    if (/remote(\.html)?$/.test(u.pathname) && ROOM_RE.test(r)) return r;
  } catch (e) {}
  return '';
}

async function startScan() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return setScanMsg('This browser cannot open the camera on this page. Scan the QR code with your phone\'s normal camera app instead.', true);
  }
  setScanMsg('');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  } catch (e) {
    return setScanMsg('Camera access was blocked. Allow the camera for this site in your browser settings, or scan with your phone\'s camera app.', true);
  }
  const v = $('video'); v.srcObject = stream; await v.play().catch(() => {});
  $('camOff').classList.add('hidden'); $('frame').hidden = false;
  $('scanBtn').textContent = 'Stop camera';
  if ('BarcodeDetector' in window) { try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { detector = null; } }
  scanning = true; setScanMsg('Looking for a QR code…');
  tickScan();
}
function stopScan() {
  scanning = false;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  $('video').srcObject = null; $('camOff').classList.remove('hidden'); $('frame').hidden = true;
  $('scanBtn').textContent = 'Start camera';
}
const canvas = document.createElement('canvas'), cctx = canvas.getContext('2d', { willReadFrequently: true });
async function tickScan() {
  if (!scanning) return;
  const v = $('video');
  if (v.readyState >= 2 && v.videoWidth) {
    let text = '';
    try {
      if (detector) {
        const codes = await detector.detect(v);
        if (codes[0]) text = codes[0].rawValue;
      } else if (window.jsQR) {
        const scale = Math.min(1, 640 / v.videoWidth);
        canvas.width = Math.round(v.videoWidth * scale); canvas.height = Math.round(v.videoHeight * scale);
        cctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        const img = cctx.getImageData(0, 0, canvas.width, canvas.height);
        const c = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (c) text = c.data;
      }
    } catch (e) {}
    if (text) {
      const r = roomFromQr(text);
      if (r) { room = r; store.set('sr.rc', r); stopScan(); setScanMsg('Connecting…'); if (navigator.vibrate) navigator.vibrate(30); return join(); }
      setScanMsg('That QR code is not from Slide Remote. Scan the one on your laptop screen.', true);
    }
  }
  setTimeout(() => requestAnimationFrame(tickScan), 120);
}
$('scanBtn').onclick = () => (scanning ? stopScan() : startScan());

/* ---------- state from laptop ---------- */
function applyState(s) {
  const pageChanged = s.page !== st.page || s.fileName !== st.fileName;
  st = { ...st, ...s };
  $('dot').classList.add('live');
  $('fname').textContent = st.hasPdf ? st.fileName : 'Waiting for a PDF…';
  $('cur').textContent = st.hasPdf ? st.page : '–'; $('tot').textContent = '/ ' + (st.hasPdf ? st.total : '–');
  $('pad').style.aspectRatio = st.aspect || 16 / 9;
  if (pageChanged) loadNotes();
  if (s.color && s.color !== color) setColor(s.color, false);
}
socket.on('state', applyState);

/* ---------- navigation ---------- */
const buzz = () => navigator.vibrate && navigator.vibrate(15);
$('next').onclick = () => { send({ type: 'NEXT_SLIDE' }); buzz(); autoStart(); };
$('prev').onclick = () => { send({ type: 'PREV_SLIDE' }); buzz(); };

/* ---------- notes (saved per file + slide on this phone) ---------- */
const nkey = () => `notes:${st.fileName}:${st.page}`;
function loadNotes() { try { $('notes').value = localStorage.getItem(nkey()) || ''; } catch (e) {} }
$('notes').addEventListener('input', () => { try { localStorage.setItem(nkey(), $('notes').value); } catch (e) {} });

/* ---------- timer ---------- */
let secs = +(store.get('sr.secs') || 0), running = false, tick;
const fmt = (s) => { const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0'); };
function paintTimer() { $('timer').textContent = fmt(secs); $('timerBtn').textContent = running ? 'Pause' : secs ? 'Resume' : 'Start'; }
function toggleTimer() {
  running = !running; clearInterval(tick);
  if (running) tick = setInterval(() => { secs++; store.set('sr.secs', secs); paintTimer(); }, 1000);
  paintTimer();
}
function autoStart() { if (!running && secs === 0) toggleTimer(); }
$('timerBtn').onclick = toggleTimer;
$('timer').ondblclick = () => { secs = 0; running = false; clearInterval(tick); store.set('sr.secs', 0); paintTimer(); };
paintTimer();

/* ---------- modes ---------- */
const hints = {
  laser: 'Drag to move the laser pointer on the screen',
  draw: 'Draw here. Ink appears on the slide',
  zoom: 'Pinch to zoom, drag to pan'
};
function setMode(m) {
  mode = m;
  document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  $('drawTools').classList.toggle('hidden', m !== 'draw'); $('zoomTools').classList.toggle('hidden', m !== 'zoom');
  $('hint').textContent = hints[m];
}
document.querySelectorAll('.seg button').forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
setMode('laser');

COLORS.forEach((c) => {
  const d = document.createElement('button'); d.className = 'swatch'; d.style.background = c; d.dataset.c = c;
  d.setAttribute('aria-label', 'Ink colour ' + c); d.onclick = () => setColor(c, true); $('swatches').appendChild(d);
});
function setColor(c, notify) { color = c; document.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('on', s.dataset.c === c)); if (notify) send({ type: 'SET_TOOL', color: c }); }
setColor(color, false);
$('undo').onclick = () => send({ type: 'UNDO_INK' });
$('clear').onclick = () => { send({ type: 'CLEAR_INK' }); buzz(); };
$('zin').onclick = () => send({ type: 'ZOOM_IN' }); $('zout').onclick = () => send({ type: 'ZOOM_OUT' });
$('zreset').onclick = () => send({ type: 'RESET_VIEW' });
$('black').onclick = () => send({ type: 'BLACKOUT' });

/* ---------- touch pad ---------- */
const pad = $('pad'), ptrs = new Map();
let pinch0 = null, last = null, queued = null, raf = 0, drawQ = [], panQ = [0, 0];
const rel = (e) => { const r = pad.getBoundingClientRect(); return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))]; };

// one animation frame flushes whatever is pending: laser/zoom (latest wins), ink points and pan (all kept)
function schedule() { if (!raf) raf = requestAnimationFrame(flush); }
function flush() {
  raf = 0;
  if (queued) { send(queued); queued = null; }
  if (drawQ.length) { drawQ.forEach(([a, b]) => send({ type: 'DRAW', phase: 'move', x: a, y: b })); drawQ = []; }
  if (panQ[0] || panQ[1]) { send({ type: 'PAN', dx: panQ[0], dy: panQ[1] }); panQ = [0, 0]; }
}
function startPinch() { const [a, b] = [...ptrs.values()]; pinch0 = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1, scale: st.scale || 1 }; }

pad.addEventListener('pointerdown', (e) => {
  pad.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, e); $('hint').style.display = 'none';
  const [x, y] = rel(e);
  if (mode === 'draw') send({ type: 'DRAW', phase: 'start', x, y, color, size: 0.004 });
  else if (mode === 'laser') send({ type: 'POINTER', x, y });
  else if (mode === 'zoom') { last = [e.clientX, e.clientY]; if (ptrs.size === 2) startPinch(); }
});
pad.addEventListener('pointermove', (e) => {
  if (!ptrs.has(e.pointerId)) return; ptrs.set(e.pointerId, e);
  const [x, y] = rel(e);
  if (mode === 'draw') { drawQ.push([x, y]); schedule(); }
  else if (mode === 'laser') { queued = { type: 'POINTER', x, y }; schedule(); }
  else if (mode === 'zoom') {
    const r = pad.getBoundingClientRect();
    if (ptrs.size === 2 && pinch0) {
      const [a, b] = [...ptrs.values()], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const cx = ((a.clientX + b.clientX) / 2 - r.left) / r.width, cy = ((a.clientY + b.clientY) / 2 - r.top) / r.height;
      queued = { type: 'ZOOM_SET', scale: pinch0.scale * d / pinch0.d, x: cx, y: cy }; schedule();
    } else if (ptrs.size === 1 && last) {
      panQ[0] += (e.clientX - last[0]) / r.width; panQ[1] += (e.clientY - last[1]) / r.height;
      last = [e.clientX, e.clientY]; schedule();
    }
  }
});
function endPtr(e) {
  if (!ptrs.has(e.pointerId)) return; ptrs.delete(e.pointerId);
  if (mode === 'draw') { flush(); send({ type: 'DRAW', phase: 'end' }); }
  if (ptrs.size < 2) pinch0 = null;
  if (ptrs.size === 1 && mode === 'zoom') { const p = [...ptrs.values()][0]; last = [p.clientX, p.clientY]; }
  if (ptrs.size === 0) { last = null; $('hint').style.display = ''; }
}
pad.addEventListener('pointerup', endPtr); pad.addEventListener('pointercancel', endPtr);

// keep the screen awake while presenting
if ('wakeLock' in navigator) {
  const wl = () => navigator.wakeLock.request('screen').catch(() => {});
  wl(); document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && wl());
}

// first paint: no room yet -> scanner. (If we have one, the socket 'connect' handler joins.)
if (!ROOM_RE.test(room)) showScan();
