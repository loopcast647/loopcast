# LoopCast — Streaming Server

Node.js + FFmpeg. One FFmpeg process per destination (YouTube / Facebook),
so if one platform fails the other keeps streaming. Auto-restart on
disconnect. Infinite loop via `ffmpeg -stream_loop -1`.

## Run locally (test)

```bash
cd server
npm install
ffmpeg -version          # must be installed; see below
cp config.example.json config.json   # then fill in your project id
PORT=3000 node server.js
curl http://localhost:3000/health
```

Without a service account the server runs in **dev mode**: Firebase tokens
are not verified. Never use dev mode in production.

## Install FFmpeg

- macOS: `brew install ffmpeg`
- Ubuntu / Debian: `sudo apt update && sudo apt install ffmpeg`
- Oracle Linux (the VM below): `sudo dnf install -y ffmpeg` (EPEL/RPM Fusion if needed)

## Oracle Cloud Always Free — setup steps (free tier)

Goal: one always-on VM that runs this server 24×7 for ₹0.

1. Create an Oracle Cloud account (card required for verification; the
   Always Free tier itself is free). Home region: pick one close to India
   (e.g. Mumbai) — the region cannot be changed later.
2. Compute → Instances → Create instance.
   - Image: Ubuntu 22.04 (or Oracle Linux 8).
   - Shape: **VM.Standard.A1.Flex** (ARM, Always Free eligible) — 4 OCPU, 24 GB RAM.
     If A1 capacity is full, try VM.Standard.E2.1.Micro (AMD, 2 instances free).
   - Add your SSH public key. Keep the private key safe.
   - Boot volume: 200 GB is included free.
3. Networking: the instance needs a public IP and an ingress rule for
   your server port (default 3000) — or, better, put it behind a reverse
   proxy (Caddy / Nginx) on port 443 with a free TLS certificate, and
   only expose 443. The web app talks to the server over HTTPS.
4. On the VM:
   ```bash
   sudo apt update && sudo apt install -y ffmpeg nodejs npm git
   git clone <your repo> loopcast && cd loopcast/server
   npm install --omit=dev
   cp config.example.json config.json
   # create service-account.json from Firebase (see below) — never commit it
   # set env vars (see "Environment variables")
   node server.js
   ```
5. Keep it running: use `systemd` (a unit file is a good next step) or
   `pm2 start server.js --name loopcast`. Enable restart on boot.
6. **Backup auto-switch (design):** create a second, stopped Always Free
   instance with the same setup. A tiny health check (cron every 5 min)
   that sees the main server down starts the backup and updates the
   web app's `SERVER_URL`. This is a Phase-2 step, not in MVP.

If Oracle has no free capacity in your region, the fallback is a cheap
VPS (~₹400–600/month, Hetzner / Contabo class) with the same steps.

## Environment variables

| Variable | Required? | What it is |
|---|---|---|
| `PORT` | No (3000) | Server port |
| `FIREBASE_SERVICE_ACCOUNT` | Yes in prod | Path to `service-account.json` |
| `YOUTUBE_API_KEY` | No | Enables live viewer counts on the dashboard |
| `NOTIFY_WEBHOOK_URL` | No | POSTs `{uid, event, detail}` on start/stop/fail — wire to an Email/WhatsApp provider to enable notifications |
| `DOWNLOAD_DIR` | No | Where Drive/link downloads are kept (temp) |
| `VIDEO_DIR` | No (`./videos`) | Where uploaded videos live on disk (Oracle 200 GB) |
| `MAX_UPLOAD_GB` | No (10) | Max size of one uploaded video file, in GB |
| `MAX_RESTARTS_PER_HOUR` | No (20) | Give up after this many auto-restarts |
| `RESTART_DELAY_MS` | No (5000) | Wait between auto-restarts |

**Never put stream keys in this repo.** They are sent by the web app
per-stream (stream-key mode) or stored server-side from the OAuth flow
(Google-login mode), and live only in memory for that stream.

## Firebase service account

Firebase console → Project settings → Service accounts → Generate new
private key → save as `server/service-account.json` on the VM only.
Add it to `.gitignore` (it is already excluded by the sample below).

## .gitignore (create in the repo root)

```
node_modules/
service-account.json
config.json
downloads/
videos/
.env
```

## How a stream flows

1. Web app: user picks a video (file → chunked upload to this server's
   `./videos/` disk, or Drive link → server downloads it), fills the
   setup form, presses Go Live. Firebase Storage is NOT used.
2. Web app POSTs the config to `/api/streams/start` with a Firebase ID token.
3. Server verifies the token, downloads the video, spawns one FFmpeg
   process per destination (`-stream_loop -1`, re-encoded to the chosen
   quality, original audio → AAC).
4. FFmpeg exits (platform ended the session, network drop, etc.) →
   auto-restart after 5s, up to 20 times/hour.
5. Web app polls `/api/streams/status` every 30s for viewers / health.
6. Stop button or timer → `/api/streams/stop` → processes killed,
   video deleted if the user chose "delete after stream".

## Scheduled streams (Phase 2 hook)

The web app stores scheduled streams in Firestore (`streams` collection,
`status: "scheduled"`). A cron job (every minute) should call the
server, which then reads due schedules via Firebase Admin and starts
them. The endpoint `/api/streams/scheduled` is the hook point — the
Firestore lookup is intentionally left to the deploy step so this
server runs without credentials in dev.
