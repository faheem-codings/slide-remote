/* Slide Remote – laptop display */
pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.js';

const $ = (id) => document.getElementById(id);
const fileInput = $('fileInput'), stage = $('stage'), slide = $('slide');
const pdfCanvas = $('pdf'), ink = $('ink'), pctx = pdfCanvas.getContext('2d'), ictx = ink.getContext('2d');

/* ---------------- state ---------------- */
let pdfDoc = null, fileName = '', page = 1, total = 0, renderTask = null, renderToken = 0;
let fitW = 0, fitH = 0, pageAspect = 16 / 9;
const view = { scale: 1, tx: 0, ty: 0 };            // CSS transform (zoom/pan)
const strokes = {};                                  // page -> [{color,size,pts:[[x,y]...]}] (normalized 0..1)
let penOn = false, color = '#ff5a4e', size = 0.004, current = null;
const COLORS = ['#ff5a4e', '#ffd23f', '#3dd6c6', '#4da3ff', '#ffffff', '#111111'];

/* ---------------- socket / pairing ---------------- */
const socket = io();
const store = {
  get: (k) => { try { return sessionStorage.getItem(k) || undefined; } catch (e) { return undefined; } },
  set: (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) {} }
};
let roomId = store.get('sr.room'), roomKey = store.get('sr.key');

function host() {
  socket.emit('host-room', { room: roomId, key: roomKey }, async (res) => {
    if (!res || !res.ok) { $('qr').innerHTML = '<div class="ph">' + ((res && res.error) || 'Could not connect') + '</div>'; return; }
    roomId = res.room; roomKey = res.key;
    store.set('sr.room', roomId); store.set('sr.key', roomKey);
    setStatus(res.remotes);
    try {
      const r = await fetch('/api/join-info?room=' + encodeURIComponent(roomId)).then((x) => x.json());
      $('qr').innerHTML = r.qr;
      $('joinurl').textContent = r.url.replace(/^https?:\/\//, '').replace(/\?.*$/, '');
    } catch (e) { $('qr').innerHTML = '<div class="ph">Could not create QR code</div>'; }
    broadcast();
  });
}
socket.on('connect', host);
socket.on('replaced', () => $('notice').classList.add('show'));
socket.on('remote-count', (n) => { setStatus(n); broadcast(); });
function setStatus(n) {
  const s = $('status');
  s.textContent = n ? `${n} phone${n > 1 ? 's' : ''} connected` : 'Waiting for phone…';
  s.classList.toggle('live', !!n);
  // Once a phone is paired and slides are showing, get the QR out of the way
  if (n && pdfDoc) document.body.classList.add('idle');
}
function broadcast() {
  socket.emit('state', { page, total, fileName, scale: view.scale, pen: penOn, color, hasPdf: !!pdfDoc, aspect: pageAspect });
}

/* ---------------- PDF load / render ---------------- */
async function loadPdf(file) {
  const buf = await file.arrayBuffer();
  try {
    pdfDoc = await pdfjsLib.getDocument({ data: buf }).promise;
  } catch (e) { alert('Could not open that PDF.'); return; }
  fileName = file.name; total = pdfDoc.numPages; page = 1;
  for (const k in strokes) delete strokes[k];
  $('welcome').style.display = 'none'; slide.style.display = 'block';
  resetView(); await renderPage();
  wake();
}

async function renderPage() {
  if (!pdfDoc) return;
  const token = ++renderToken;
  const pg = await pdfDoc.getPage(page);
  const base = pg.getViewport({ scale: 1 });
  pageAspect = base.width / base.height;
  layout();
  // render at 2x device pixels so zooming in stays crisp
  const dpr = Math.min(window.devicePixelRatio || 1, 2) * 2;
  const vp = pg.getViewport({ scale: (fitW / base.width) * dpr });
  if (renderTask) { try { renderTask.cancel(); } catch (e) {} }
  const off = document.createElement('canvas');
  off.width = Math.floor(vp.width); off.height = Math.floor(vp.height);
  renderTask = pg.render({ canvasContext: off.getContext('2d'), viewport: vp });
  try { await renderTask.promise; } catch (e) { return; }
  if (token !== renderToken) return;
  pdfCanvas.width = off.width; pdfCanvas.height = off.height; pctx.drawImage(off, 0, 0);
  ink.width = off.width; ink.height = off.height;
  redrawInk();
  $('pageLbl').textContent = `${page} / ${total}`;
  broadcast();
}

function layout() {
  const W = window.innerWidth, H = window.innerHeight;
  fitW = Math.min(W, H * pageAspect); fitH = fitW / pageAspect;
  slide.style.width = fitW + 'px'; slide.style.height = fitH + 'px';
  applyView();
}
let resizeT;
window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (pdfDoc) renderPage(); }, 150); });

function go(n) {
  if (!pdfDoc) return;
  const np = Math.max(1, Math.min(total, n));
  if (np === page) return;
  page = np; resetView(); renderPage();
}

/* ---------------- zoom & pan (CSS transform) ---------------- */
function baseOffset() { return [(window.innerWidth - fitW) / 2, (window.innerHeight - fitH) / 2]; }
function applyView() {
  clampView();
  const [ox, oy] = baseOffset();
  slide.style.transform = `translate(${ox + view.tx}px, ${oy + view.ty}px) scale(${view.scale})`;
}
function clampView() {
  const s = view.scale;
  if (s <= 1) { view.tx = 0; view.ty = 0; return; }
  const minX = -(fitW * s - fitW), minY = -(fitH * s - fitH);
  view.tx = Math.max(minX, Math.min(0, view.tx));
  view.ty = Math.max(minY, Math.min(0, view.ty));
}
// zoom about a normalized point (nx,ny) of the slide
function zoomAt(newScale, nx = 0.5, ny = 0.5) {
  newScale = Math.max(1, Math.min(6, newScale));
  const s0 = view.scale;
  const px = nx * fitW, py = ny * fitH;
  const sx = view.tx + px * s0, sy = view.ty + py * s0;
  view.scale = newScale;
  view.tx = sx - px * newScale; view.ty = sy - py * newScale;
  applyView(); broadcast();
}
function resetView() { view.scale = 1; view.tx = 0; view.ty = 0; applyView(); }

/* ---------------- ink ---------------- */
function drawStroke(s) {
  if (!s.pts.length) return;
  const w = ink.width, lw = Math.max(2, s.size * w);
  ictx.strokeStyle = s.color; ictx.fillStyle = s.color; ictx.lineWidth = lw; ictx.lineCap = 'round'; ictx.lineJoin = 'round';
  ictx.beginPath();
  s.pts.forEach(([x, y], i) => (i ? ictx.lineTo(x * w, y * ink.height) : ictx.moveTo(x * w, y * ink.height)));
  if (s.pts.length === 1) { ictx.arc(s.pts[0][0] * w, s.pts[0][1] * ink.height, lw / 2, 0, 7); ictx.fill(); } else ictx.stroke();
}
function redrawInk() {
  ictx.clearRect(0, 0, ink.width, ink.height);
  (strokes[page] || []).forEach(drawStroke);
  if (current) drawStroke(current);
}
function inkStart(x, y, c, sz) {
  const okColor = typeof c === 'string' && /^#[0-9a-f]{3,8}$/i.test(c) ? c : color;
  const okSize = typeof sz === 'number' && sz > 0 && sz < 0.05 ? sz : size;
  current = { color: okColor, size: okSize, pts: [[x, y]] }; redrawInk();
}
function inkMove(x, y) { if (!current) return; current.pts.push([x, y]); redrawInk(); }
function inkEnd() {
  if (!current) return;
  (strokes[page] = strokes[page] || []).push(current); current = null; redrawInk();
}
const clearInk = () => { strokes[page] = []; current = null; redrawInk(); };
const undoInk = () => { (strokes[page] || []).pop(); redrawInk(); };

// mouse / touch drawing directly on the laptop
function norm(e) {
  const r = ink.getBoundingClientRect();
  return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
}
ink.addEventListener('pointerdown', (e) => { if (!penOn) return; ink.setPointerCapture(e.pointerId); inkStart(...norm(e)); });
ink.addEventListener('pointermove', (e) => { if (current && penOn) inkMove(...norm(e)); });
ink.addEventListener('pointerup', inkEnd); ink.addEventListener('pointercancel', inkEnd);

/* ---------------- laser pointer ---------------- */
let laserTimer;
function laser(nx, ny) {
  const r = slide.getBoundingClientRect();
  const l = $('laser');
  l.style.display = 'block'; l.style.left = r.left + nx * r.width + 'px'; l.style.top = r.top + ny * r.height + 'px';
  clearTimeout(laserTimer); laserTimer = setTimeout(() => (l.style.display = 'none'), 1500);
}

/* ---------------- tools / UI ---------------- */
function setPen(on) { penOn = on; document.body.classList.toggle('pen', on); $('penBtn').classList.toggle('on', on); broadcast(); }
function setColor(c) {
  color = c; document.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('on', s.dataset.c === c)); broadcast();
}
COLORS.forEach((c) => {
  const s = document.createElement('button'); s.className = 'swatch'; s.style.background = c; s.dataset.c = c; s.setAttribute('aria-label', 'Ink colour ' + c);
  s.onclick = () => setColor(c); $('swatches').appendChild(s);
});
setColor(color);

$('penBtn').onclick = () => setPen(!penOn);
$('clearBtn').onclick = clearInk; $('undoBtn').onclick = undoInk; $('resetBtn').onclick = () => { resetView(); broadcast(); };
$('prev').onclick = () => go(page - 1); $('next').onclick = () => go(page + 1);
$('fsBtn').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
$('pairBtn').onclick = () => { const p = $('pair'); p.style.display = p.style.display === 'none' ? '' : 'none'; };
$('chooseBtn').onclick = () => fileInput.click(); $('openBtn').onclick = () => fileInput.click();
fileInput.onchange = () => { if (fileInput.files[0]) loadPdf(fileInput.files[0]); fileInput.value = ''; };

// drag & drop
['dragover', 'dragenter'].forEach((ev) => window.addEventListener(ev, (e) => { e.preventDefault(); $('welcome').classList.add('drag'); }));
['dragleave', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => { e.preventDefault(); $('welcome').classList.remove('drag'); }));
window.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f && (f.type === 'application/pdf' || /\.pdf$/i.test(f.name))) loadPdf(f); });

// keyboard
window.addEventListener('keydown', (e) => {
  if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); go(page + 1); }
  else if (['ArrowLeft', 'PageUp'].includes(e.key)) go(page - 1);
  else if (e.key === 'c') clearInk(); else if (e.key === 'p') setPen(!penOn);
  else if (e.key === 'b') $('blackout').style.display = $('blackout').style.display === 'block' ? 'none' : 'block';
  else if (e.key === 'f') $('fsBtn').click();
});

// auto-hide chrome while presenting
let idleT;
function wake() { document.body.classList.remove('idle'); clearTimeout(idleT); idleT = setTimeout(() => pdfDoc && document.body.classList.add('idle'), 3500); }
['mousemove', 'keydown', 'pointerdown'].forEach((ev) => window.addEventListener(ev, wake)); wake();

// laptop wheel zoom (ctrl/cmd + wheel)
window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); const r = slide.getBoundingClientRect();
  zoomAt(view.scale * (e.deltaY < 0 ? 1.1 : 0.9), (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
}, { passive: false });

/* ---------------- commands from the phone ---------------- */
const num = (v, d) => (Number.isFinite(+v) ? +v : d);
const unit = (v, d) => Math.min(1, Math.max(0, num(v, d)));
socket.on('cmd', (m) => {
  switch (m.type) {
    case 'NEXT_SLIDE': go(page + 1); break;
    case 'PREV_SLIDE': go(page - 1); break;
    case 'GOTO_SLIDE': go(num(m.page, page)); break;
    case 'ZOOM_IN': zoomAt(view.scale * 1.25, unit(m.x, .5), unit(m.y, .5)); break;
    case 'ZOOM_OUT': zoomAt(view.scale / 1.25, unit(m.x, .5), unit(m.y, .5)); break;
    case 'ZOOM_SET': zoomAt(num(m.scale, 1), unit(m.x, .5), unit(m.y, .5)); break;
    case 'PAN': view.tx += num(m.dx, 0) * fitW; view.ty += num(m.dy, 0) * fitH; applyView(); break;
    case 'RESET_VIEW': resetView(); broadcast(); break;
    case 'POINTER': laser(unit(m.x, .5), unit(m.y, .5)); break;
    case 'DRAW':
      if (m.phase === 'start') inkStart(unit(m.x, 0), unit(m.y, 0), m.color, m.size);
      else if (m.phase === 'move') inkMove(unit(m.x, 0), unit(m.y, 0));
      else inkEnd();
      break;
    case 'CLEAR_INK': clearInk(); break;
    case 'UNDO_INK': undoInk(); break;
    case 'SET_TOOL': if (typeof m.color === 'string' && COLORS.includes(m.color)) setColor(m.color); break;
    case 'BLACKOUT': $('blackout').style.display = $('blackout').style.display === 'block' ? 'none' : 'block'; break;
  }
});
