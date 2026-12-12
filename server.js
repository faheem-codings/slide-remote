/**
 * Slide Remote – server
 *
 * - Serves the static front-end (home, laptop display, phone remote)
 * - Pairs one laptop ("host") with one or more phones ("remotes") through
 *   unguessable room tokens carried inside a QR code
 * - Relays whitelisted remote commands to the laptop over Socket.IO
 *
 * Works over the public internet: the phone only needs to reach this server.
 */
const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
// Optional: force the public address used inside the QR code, e.g. https://slides.example.com
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const MAX_ROOMS = 5000;
const ROOM_RE = /^[A-Za-z0-9_-]{16,32}$/;

const app = express();
app.set('trust proxy', true); // correct https:// detection behind nginx / Render / Railway / Cloudflare
const server = http.createServer(app);
// Same-origin only: no wildcard CORS.
const io = new Server(server, { maxHttpBufferSize: 1e5, pingInterval: 20000, pingTimeout: 25000 });

/* ---------- static files ---------- */
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()'
  });
  next();
});

const resolvePkg = (name, sub) => path.join(path.dirname(require.resolve(`${name}/package.json`)), sub);
// Third-party libraries are served from this server (no CDN needed, works offline on a LAN too)
app.use('/vendor/pdfjs', express.static(resolvePkg('pdfjs-dist', 'build'), { maxAge: '7d' }));
app.use('/vendor/jsqr', express.static(resolvePkg('jsqr', 'dist'), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/healthz', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

/* ---------- helpers ---------- */
function lanIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const host = req.headers.host || '';
  const hostname = host.replace(/:\d+$/, '');
  const isLocal = ['localhost', '127.0.0.1', '[::1]', ''].includes(hostname);
  if (!isLocal) return `${req.protocol}://${host}`;
  // Local development: use the laptop's LAN address so a phone can reach it
  const ip = lanIPs()[0];
  return ip ? `http://${ip}:${PORT}` : `http://localhost:${PORT}`;
}

/** GET /api/join-info?room=<token> -> { url, qr }  (qr is an SVG string) */
app.get('/api/join-info', async (req, res) => {
  const room = String(req.query.room || '');
  if (!ROOM_RE.test(room)) return res.status(400).json({ error: 'Invalid room' });
  try {
    const url = `${baseUrl(req)}/remote.html?room=${room}`;
    const qr = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.set('Cache-Control', 'no-store').json({ url, qr });
  } catch (e) {
    res.status(500).json({ error: 'Could not create QR code' });
  }
});

/* ---------- rooms ---------- */
// room = { hostKey, host: socketId|null, remotes: Set<socketId>, state, cleanup }
const rooms = new Map();
const token = (bytes) => crypto.randomBytes(bytes).toString('base64url');

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function scheduleCleanup(id) {
  const room = rooms.get(id);
  if (!room) return;
  clearTimeout(room.cleanup);
  if (!room.host && room.remotes.size === 0) {
    room.cleanup = setTimeout(() => {
      const r = rooms.get(id);
      if (r && !r.host && r.remotes.size === 0) rooms.delete(id);
    }, 10 * 60 * 1000);
  }
}

const REMOTE_CMDS = new Set([
  'NEXT_SLIDE', 'PREV_SLIDE', 'GOTO_SLIDE',
  'ZOOM_IN', 'ZOOM_OUT', 'ZOOM_SET', 'PAN', 'RESET_VIEW',
  'DRAW', 'POINTER', 'CLEAR_INK', 'UNDO_INK', 'SET_TOOL', 'BLACKOUT'
]);

io.on('connection', (socket) => {
  /* Laptop creates a room, or reclaims its own after a refresh (needs its secret key) */
  socket.on('host-room', ({ room, key } = {}, ack) => {
    if (typeof ack !== 'function') return;
    let id = typeof room === 'string' ? room : '';
    let r = ROOM_RE.test(id) ? rooms.get(id) : null;
    if (r && !safeEqual(r.hostKey, key)) r = null; // not the owner -> fresh room
    if (!r) {
      if (rooms.size >= MAX_ROOMS) return ack({ ok: false, error: 'Server is busy, try again later.' });
      id = token(12);
      r = { hostKey: token(16), host: null, remotes: new Set(), state: {}, cleanup: null };
      rooms.set(id, r);
    }
    clearTimeout(r.cleanup);
    if (r.host && r.host !== socket.id) io.to(r.host).emit('replaced'); // second tab took over
    r.host = socket.id;
    socket.data = { role: 'host', room: id };
    socket.join(id);
    ack({ ok: true, room: id, key: r.hostKey, remotes: r.remotes.size });
    socket.to(id).emit('host-back');
  });

  /* Phone joins by the token from the QR code */
  socket.on('join-room', ({ room } = {}, ack) => {
    if (typeof ack !== 'function') return;
    const id = typeof room === 'string' ? room : '';
    const r = ROOM_RE.test(id) ? rooms.get(id) : null;
    if (!r) return ack({ ok: false, error: 'This QR code is not valid any more. Scan the one on your laptop again.' });
    r.remotes.add(socket.id);
    clearTimeout(r.cleanup);
    socket.data = { role: 'remote', room: id };
    socket.join(id);
    ack({ ok: true, state: r.state, hostOnline: !!r.host });
    if (r.host) io.to(r.host).emit('remote-count', r.remotes.size);
  });

  /* Phone -> laptop */
  socket.on('cmd', (msg) => {
    const { role, room } = socket.data || {};
    if (role !== 'remote' || !msg || typeof msg !== 'object' || !REMOTE_CMDS.has(msg.type)) return;
    const r = rooms.get(room);
    if (!r || !r.host) return;
    // Only the laser dot may be dropped under load; every other command is delivered reliably.
    const target = io.to(r.host);
    (msg.type === 'POINTER' ? target.volatile : target).emit('cmd', msg);
  });

  /* Laptop -> phones (page, total, zoom ...) */
  socket.on('state', (state) => {
    const { role, room } = socket.data || {};
    if (role !== 'host' || !state || typeof state !== 'object') return;
    const r = rooms.get(room);
    if (!r || r.host !== socket.id) return;
    r.state = state;
    socket.to(room).emit('state', state);
  });

  socket.on('disconnect', () => {
    const { role, room } = socket.data || {};
    const r = room && rooms.get(room);
    if (!r) return;
    if (role === 'host' && r.host === socket.id) {
      r.host = null;
      socket.to(room).emit('host-left');
    } else if (role === 'remote') {
      r.remotes.delete(socket.id);
      if (r.host) io.to(r.host).emit('remote-count', r.remotes.size);
    }
    scheduleCleanup(room);
  });
});

server.listen(PORT, () => {
  console.log('\n  Slide Remote is running');
  console.log(`  Home:     http://localhost:${PORT}`);
  if (PUBLIC_URL) console.log(`  Public:   ${PUBLIC_URL}`);
  else lanIPs().forEach((ip) => console.log(`  Network:  http://${ip}:${PORT}`));
  console.log();
});
