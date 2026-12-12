# Slide Remote

Use your phone as a presentation remote for a laptop: PDF slides, zoom and pan, laser pointer and live ink.
Pairing is done by **scanning a QR code** and works **over the internet**. The laptop and phone do not need to share a Wi-Fi network.

## How it works for the user

1. Open the site and choose **I'm on the laptop** or **I'm on the phone**.
2. Laptop: drop in a PDF (export from PowerPoint, Keynote or Google Slides). A QR code appears.
3. Phone: choose **I'm on the phone** and scan the QR code with the built-in scanner, or use the phone's normal camera app.
4. Present. Back/Next, laser, draw, zoom, notes, timer and blank screen are all on the phone.

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000. On a local network the QR code points to the laptop's LAN address.

## Deploy to a server

One Node.js process (Node 18+). **Serve it over HTTPS in production.** Phone browsers only allow the camera (QR scanner) and screen wake lock on secure pages.

Environment variables (all optional):

| Variable | Purpose |
|---|---|
| `PORT` | Port to listen on (default 3000). Most hosts set it for you. |
| `PUBLIC_URL` | Public address put in the QR code, e.g. `https://slides.example.com`. Detected automatically; set it only if the QR shows the wrong address. |

### Option A: Render / Railway / Fly.io / any Docker host
- Push this folder to a Git repo and create a Web Service (build `npm install`, start `npm start`), or deploy the included `Dockerfile`.
- HTTPS and WebSockets are provided by these platforms.
- Run **one instance only**. Rooms live in memory, so two instances would split laptops and phones apart.

### Option B: Your own VPS (Ubuntu)
```bash
npm install --omit=dev
sudo npm i -g pm2
PORT=3000 pm2 start server.js --name slide-remote && pm2 save && pm2 startup
```
nginx in front with WebSocket support, then HTTPS with certbot:
```nginx
server {
  server_name slides.example.com;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 3600s;
  }
}
```
```bash
sudo certbot --nginx -d slides.example.com
```

Health check: `GET /healthz`.

## Security notes
- Each presentation gets a random room token that lives only in the QR code. Anyone holding that QR can control the slides, so keep it out of screen recordings.
- The laptop keeps a separate secret key, so nobody can take over the room even with the token.
- Slides (the PDF) never leave the laptop. The phone only sends commands.
- Rooms are removed 10 minutes after everyone leaves. Restarting the server ends all rooms.

## Project layout
```
server.js            Express + Socket.IO: rooms, QR generation, command relay
public/index.html    Home page: choose laptop or phone
public/laptop.html   Laptop display (js/laptop.js): PDF.js, zoom/pan, ink, QR panel
public/remote.html   Phone remote (js/remote.js): QR scanner, touch pad, notes, timer
public/css/app.css   Shared styles
```
PDF.js and the QR decoder come from npm and are served by the app itself, so nothing loads from a CDN.

## Controls
Laptop keys: `←/→/Space` navigate · `P` pen · `C` clear ink · `B` blank · `F` fullscreen · `Ctrl/Cmd + wheel` zoom.
