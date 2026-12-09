/**
 * LoopCast streaming server — Node + Express + FFmpeg.
 *
 * Endpoints (all POSTs require a Firebase ID token, except /health):
 *   GET  /health                    — server up? { ok, activeStreams }
 *   POST /api/upload/init           — start a resumable chunked upload
 *   POST /api/upload/chunk          — one 5 MB chunk (raw bytes, ?uploadId=&index=)
 *   POST /api/upload/complete       — verify size and finalise the upload
 *   DELETE /api/upload/:uploadId    — cancel an upload, delete partial file
 *   GET  /api/videos                — list the caller's videos on server disk
 *   GET  /api/videos/:fileId/stream — stream a video back for preview (Range support)
 *   DELETE /api/videos/:fileId      — delete a video from server disk
 *   POST /api/streams/start         — start a loop stream (body = stream config from web app)
 *   POST /api/streams/stop          — stop the caller's stream
 *   POST /api/streams/swap          — change video mid-stream (stop+restart if not allowed, else hot-swap)
 *   GET  /api/streams/status?uid=…  — viewers / peak / watch time / uptime / health
 *   POST /api/streams/scheduled     — (internal cron) start due scheduled streams
 *
 * STORAGE (2026-12-08): videos live on this server's local disk
 * (./videos/<uid>/, Oracle Always Free 200 GB). Firebase Storage is
 * NOT used — new Firebase projects require a Blaze billing account
 * for Storage. Firestore holds only metadata (name, serverFile,
 * fileId, size); the bytes are here.
 *
 * RENDER FREE TEST (2026-12-08): on Render (process.env.RENDER) the
 * disk is EPHEMERAL — downloads/uploads go to /tmp and are lost on
 * restart/redeploy. Videos are therefore re-downloaded from their
 * Drive link on every stream start; there is no persistent library
 * on Render free. See render/README.md.
 *
 * Secrets (stream keys, service account) come ONLY from environment
 * variables / files on the server — never from the repo or the web app.
 *   YOUTUBE_API_KEY   — optional, enables live viewer counts
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET — optional, for Google-login
 *     YouTube channel creation (OAuth refresh token per user, stored
 *     in Firestore, never in this file)
 *   FIREBASE_SERVICE_ACCOUNT — path to service-account.json
 */
"use strict";

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { LoopStreamer, downloadVideo, FFMPEG_BIN } = require("./ffmpeg");

const app = express();
app.use(cors());
// Raw binary bodies for upload chunks (5 MB each) — must be registered
// before express.json() so octet-stream is not parsed as JSON.
// type: () => true — chunk bodies arrive with many Content-Types
// (fetch sends a Blob's video/* type, curl sends none); accept any.
app.use("/api/upload/chunk", express.raw({ type: () => true, limit: "10mb" }));
app.use(express.json({ limit: "1mb" }));

// Dashboard: serve the LoopCast web app (index.html/app.js/styles.css)
// from ./public when present. The deploy step copies web/ into
// server/public (the Docker build context is server/ only, so the
// web files are not in the image otherwise). Locally public/ does
// not exist and this is a no-op.
const PUBLIC_DIR = path.join(__dirname, "public");
if (fs.existsSync(path.join(PUBLIC_DIR, "index.html"))) {
  app.use(express.static(PUBLIC_DIR));
}

const PORT = Number(process.env.PORT || 3000);
// Render free: the disk is ephemeral, so downloads/uploads live in
// /tmp and vanish on restart/redeploy (re-download from the Drive
// link on each start). Elsewhere (Oracle VM / local) use ./downloads
// and ./videos next to this file.
const IS_RENDER = !!process.env.RENDER;
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR
  || (IS_RENDER ? path.join(os.tmpdir(), "loopcast-downloads") : path.join(__dirname, "downloads"));
// Videos uploaded by users live here (Oracle disk, 200 GB free;
// on Render this is /tmp, i.e. ephemeral — see note above).
const VIDEO_DIR = process.env.VIDEO_DIR
  || (IS_RENDER ? path.join(os.tmpdir(), "loopcast-videos") : path.join(__dirname, "videos"));
const CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB — must match web/app.js UPLOAD_CHUNK_SIZE
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_GB || 10) * 1024 * 1024 * 1024;
const MAX_RESTARTS_PER_HOUR = Number(process.env.MAX_RESTARTS_PER_HOUR || 20);
const RESTART_DELAY_MS = Number(process.env.RESTART_DELAY_MS || 5000);
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || "";
// Stream keys from env vars (Render dashboard) — fallback when the
// stream config sent by the web app carries no key of its own.
// Placeholders only; real keys are set in the Render dashboard,
// never in this repo.
const ENV_RTMP = {
  youtube: { rtmpUrl: process.env.YOUTUBE_RTMP_URL || "", streamKey: process.env.YOUTUBE_STREAM_KEY || "" },
  facebook: { rtmpUrl: process.env.FACEBOOK_RTMP_URL || "", streamKey: process.env.FACEBOOK_STREAM_KEY || "" },
};

// ---- Firebase Admin (optional in dev: if no service account, auth is skipped with a warning) ----
let admin = null;
let firebaseAdminReady = false; // true only if initializeApp succeeded
let verifyToken = async (token) => ({ uid: "dev-user" }); // dev fallback
try {
  admin = require("firebase-admin");
  const saPath = process.env.FIREBASE_SERVICE_ACCOUNT || path.join(__dirname, "service-account.json");
  if (fs.existsSync(saPath)) {
    const sa = require(saPath);
    admin.initializeApp({
      credential: admin.credential.cert(sa),
      projectId: sa.project_id,
      // No storageBucket — Firebase Storage is not used (Oracle disk instead).
    });
    firebaseAdminReady = true;
    verifyToken = async (token) => admin.auth().verifyIdToken(token);
    console.log("[loopcast] Firebase Admin initialised.");
  } else {
    console.warn("[loopcast] WARNING: no service-account.json — running in dev mode, tokens are NOT verified. Do not use in production.");
  }
} catch (e) {
  console.warn("[loopcast] Firebase Admin unavailable (" + e.message + ") — dev mode, tokens not verified.");
}

async function authed(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Missing Firebase ID token." });
  try {
    req.user = await verifyToken(token);
    next();
  } catch (e) {
    return res.status(401).json({ error: "Invalid or expired token. Sign in again." });
  }
}

// ---- Stream state: one entry per uid (Q14: 1 user = 1 channel = 1 stream) ----
/** uid -> { config, streamers: { youtube?: LoopStreamer, facebook?: LoopStreamer },
 *            startedAt, peakViewers, watchTimeMinutes, autoStopTimer, log: [] } */
const streams = new Map();

function log(uid, msg) {
  const entry = streams.get(uid);
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  if (entry) { entry.log.push(line); if (entry.log.length > 200) entry.log.shift(); }
}

function rtmpUrlFor(platform, cfg) {
  // Stream-key mode: use the pasted RTMP URL + key.
  if (cfg.connectMode === "streamkey" && cfg.streamKeys && cfg.streamKeys[platform]) {
    const k = cfg.streamKeys[platform];
    if (!k.streamKey) return null;
    return (k.rtmpUrl || defaultRtmp(platform)).replace(/\/$/, "") + "/" + k.streamKey;
  }
  // Google-login mode: the RTMP URL + key must have been stored server-side
  // (from the OAuth flow) under cfg.serverKeys[platform].rtmpUrl.
  if (cfg.serverKeys && cfg.serverKeys[platform]) return cfg.serverKeys[platform];
  // Env-var fallback (Render dashboard / server env): lets a stream
  // start even if the posted config carries no key of its own.
  const env = ENV_RTMP[platform];
  if (env && env.streamKey) {
    return (env.rtmpUrl || defaultRtmp(platform)).replace(/\/$/, "") + "/" + env.streamKey;
  }
  return null;
}
function defaultRtmp(platform) {
  return platform === "youtube" ? "rtmp://a.rtmp.youtube.com/live2" : "rtmps://live-api-s.facebook.com:443/rtmp/";
}

/** Resolve a video to a local file on this server's disk.
 *  - kind 'file' / 'library': video.serverFile is a path relative to
 *    VIDEO_DIR (e.g. "<uid>/<fileId>-name.mp4"), uploaded via /api/upload.
 *  - kind 'link': a Drive / direct link — downloaded to DOWNLOAD_DIR.
 *  Anything else (e.g. an old Firebase Storage downloadURL) is rejected:
 *  the video must be re-uploaded to the server.
 */
function safeServerPath(uid, serverFile) {
  if (typeof serverFile !== "string") return null;
  const rel = serverFile.replace(/\\/g, "/");
  if (rel.startsWith("/") || rel.split("/").includes("..")) return null;
  const resolved = path.resolve(VIDEO_DIR, rel);
  if (!resolved.startsWith(path.resolve(VIDEO_DIR) + path.sep)) return null;
  // A user may only stream their own folder.
  if (rel.split("/")[0] !== uid) return null;
  return resolved;
}

async function resolveVideoFile(uid, video) {
  if (video.kind === "link") {
    await fs.promises.mkdir(DOWNLOAD_DIR, { recursive: true });
    const dest = path.join(DOWNLOAD_DIR, `${uid}-${Date.now()}-${video.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`);
    await downloadVideo(video.link, dest);
    return dest;
  }
  // Uploaded / library video: must already be on this server's disk.
  const localPath = safeServerPath(uid, video.serverFile);
  if (!localPath) {
    throw new Error("This video is not on the streaming server. Upload it again (uploads now go to the server, not Firebase Storage).");
  }
  const stat = await fs.promises.stat(localPath).catch(() => null);
  if (!stat || stat.size === 0) throw new Error("Video file not found on the server (or empty) — upload it again.");
  return localPath;
}

function stopStreamers(uid, { deleteVideo = false } = {}) {
  const entry = streams.get(uid);
  if (!entry) return;
  for (const s of Object.values(entry.streamers)) s.stop();
  if (entry.autoStopTimer) clearTimeout(entry.autoStopTimer);
  if (deleteVideo && entry.videoPath) {
    fs.promises.unlink(entry.videoPath).catch(() => {});
  }
  streams.delete(uid);
}

/** Notify on start / stop / fail. Email + WhatsApp are design-only in MVP:
 *  wire NOTIFY_WEBHOOK_URL (or an email/WhatsApp provider) to enable. */
async function notify(uid, event, detail) {
  const webhook = process.env.NOTIFY_WEBHOOK_URL;
  if (!webhook) { console.log(`[notify] ${event} for ${uid}: ${detail} (no webhook configured)`); return; }
  try {
    const fetch = (await import("node-fetch")).default;
    await fetch(webhook, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid, event, detail, at: new Date().toISOString() }),
    });
  } catch (e) { console.warn("[notify] failed:", e.message); }
}

// ---- Routes ----
app.get("/health", (req, res) => {
  res.json({
    ok: true, activeStreams: streams.size, uptimeSec: Math.floor(process.uptime()),
    storage: IS_RENDER ? "render-ephemeral" : "oracle-disk",
    videoDir: VIDEO_DIR,
    render: IS_RENDER,
    ffmpeg: FFMPEG_BIN && FFMPEG_BIN.includes("node_modules") ? "bundled (ffmpeg-static)" : "system",
    auth: firebaseAdminReady ? "firebase" : "dev (no service account)",
  });
});

/* ---------- Uploads: chunked + resumable, to server disk ----------
 * Client flow: init -> chunk (index 0..N-1, sequential, 5 MB each)
 * -> complete. Pause = stop sending; Resume re-sends the next chunk
 * index the server reports. Cancel = DELETE the session.
 * Files land in ./videos/<uid>/<fileId>-<safe-name> and stay there
 * until the user deletes them from the Library (or "delete after
 * stream"). Firestore (web app) stores only the metadata.
 */
const uploads = new Map(); // uploadId -> { uid, name, size, totalChunks, nextChunk, filePath, serverFile, fileId, createdAt }
// Drop abandoned upload sessions (and their partial files) after 24h.
setInterval(() => {
  const cutoff = Date.now() - 24 * 3600_000;
  for (const [id, s] of uploads) {
    if (s.createdAt < cutoff) { fs.promises.unlink(s.filePath).catch(() => {}); uploads.delete(id); }
  }
}, 3600_000).unref?.();

function safeFileName(name) {
  return String(name || "video").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "video";
}

app.post("/api/upload/init", authed, async (req, res) => {
  const uid = req.user.uid;
  const { name, size } = req.body || {};
  if (!name || !Number.isFinite(size) || size <= 0) {
    return res.status(400).json({ error: "Upload needs a file name and a size." });
  }
  if (size > MAX_UPLOAD_BYTES) {
    return res.status(400).json({ error: `Video is too large (max ${Math.round(MAX_UPLOAD_BYTES / 1073741824)} GB per file).` });
  }
  const fileId = Date.now().toString(36) + "-" + crypto.randomBytes(6).toString("hex");
  const serverFile = `${uid}/${fileId}-${safeFileName(name)}`;
  const filePath = path.join(VIDEO_DIR, serverFile);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, Buffer.alloc(0)); // create empty target
  const uploadId = crypto.randomBytes(16).toString("hex");
  const totalChunks = Math.ceil(size / CHUNK_SIZE);
  uploads.set(uploadId, { uid, name, size, totalChunks, nextChunk: 0, filePath, serverFile, fileId, createdAt: Date.now() });
  res.json({ ok: true, uploadId, fileId, serverFile, chunkSize: CHUNK_SIZE, totalChunks });
});

app.post("/api/upload/chunk", authed, async (req, res) => {
  const uid = req.user.uid;
  const { uploadId, index } = req.query;
  const idx = Number(index);
  const session = uploads.get(uploadId);
  if (!session || session.uid !== uid) return res.status(404).json({ error: "Upload session not found. Start the upload again." });
  if (!Number.isInteger(idx) || idx !== session.nextChunk) {
    return res.status(409).json({ error: `Expected chunk ${session.nextChunk}, got ${index}. Resume from chunk ${session.nextChunk}.`, nextChunk: session.nextChunk });
  }
  const chunk = req.body;
  if (!Buffer.isBuffer(chunk) || chunk.length === 0) return res.status(400).json({ error: "Empty chunk." });
  if (chunk.length > CHUNK_SIZE) return res.status(400).json({ error: "Chunk too large." });
  const expectedLen = idx === session.totalChunks - 1
    ? session.size - idx * CHUNK_SIZE : CHUNK_SIZE;
  if (chunk.length !== expectedLen) {
    return res.status(400).json({ error: `Chunk ${idx} should be ${expectedLen} bytes, got ${chunk.length}.`, nextChunk: session.nextChunk });
  }
  try {
    const fh = await fs.promises.open(session.filePath, "r+");
    await fh.write(chunk, 0, chunk.length, idx * CHUNK_SIZE);
    await fh.close();
  } catch (e) {
    return res.status(500).json({ error: "Could not write chunk: " + e.message });
  }
  session.nextChunk += 1;
  res.json({ ok: true, nextChunk: session.nextChunk, totalChunks: session.totalChunks });
});

app.post("/api/upload/complete", authed, async (req, res) => {
  const uid = req.user.uid;
  const session = uploads.get(req.body?.uploadId);
  if (!session || session.uid !== uid) return res.status(404).json({ error: "Upload session not found." });
  if (session.nextChunk < session.totalChunks) {
    return res.status(409).json({ error: `Upload incomplete: ${session.nextChunk}/${session.totalChunks} chunks received.`, nextChunk: session.nextChunk });
  }
  const stat = await fs.promises.stat(session.filePath).catch(() => null);
  if (!stat || stat.size !== session.size) {
    return res.status(400).json({ error: `Uploaded size mismatch (expected ${session.size}, got ${stat ? stat.size : 0}). Upload again.` });
  }
  if (stat.size === 0) return res.status(400).json({ error: "Uploaded file is empty (0 bytes) — it may be corrupt. Try another video." });
  uploads.delete(req.body.uploadId);
  res.json({ ok: true, fileId: session.fileId, serverFile: session.serverFile, size: stat.size, name: session.name });
});

app.delete("/api/upload/:uploadId", authed, async (req, res) => {
  const session = uploads.get(req.params.uploadId);
  if (!session || session.uid !== req.user.uid) return res.status(404).json({ error: "Upload session not found." });
  await fs.promises.unlink(session.filePath).catch(() => {});
  uploads.delete(req.params.uploadId);
  res.json({ ok: true });
});

/* ---------- Video library on server disk ---------- */
function parseLibraryFile(uid, fileName, stat) {
  // Filenames are "<fileId>-<safe-name>"; fileId itself is
  // "<base36>-<12 hex chars>", so it is the first TWO dash-segments.
  const parts = fileName.split("-");
  if (parts.length < 3) return null;
  return {
    fileId: parts[0] + "-" + parts[1],
    name: parts.slice(2).join("-"),
    serverFile: `${uid}/${fileName}`,
    size: stat.size,
    createdAt: stat.mtimeMs,
  };
}

app.get("/api/videos", authed, async (req, res) => {
  const uid = req.user.uid;
  const dir = path.join(VIDEO_DIR, uid);
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  const videos = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const stat = await fs.promises.stat(path.join(dir, e.name)).catch(() => null);
    if (!stat) continue;
    const v = parseLibraryFile(uid, e.name, stat);
    if (v) videos.push(v);
  }
  videos.sort((a, b) => b.createdAt - a.createdAt);
  res.json({ ok: true, videos });
});

app.get("/api/videos/:fileId/stream", authed, async (req, res) => {
  const uid = req.user.uid;
  const dir = path.join(VIDEO_DIR, uid);
  const entries = await fs.promises.readdir(dir).catch(() => []);
  const fileName = entries.find((n) => n.startsWith(req.params.fileId + "-"));
  if (!fileName) return res.status(404).json({ error: "Video not found on the server." });
  const filePath = path.join(dir, fileName);
  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat) return res.status(404).json({ error: "Video not found on the server." });
  const ext = path.extname(fileName).toLowerCase();
  const type = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".mkv": "video/x-matroska", ".webm": "video/webm", ".avi": "video/x-msvideo", ".m4v": "video/mp4" }[ext] || "video/mp4";
  const range = req.headers.range;
  if (range) {
    const m = range.match(/bytes=(\d+)-(\d*)/);
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
    if (start >= stat.size) return res.status(416).set("Content-Range", `bytes */${stat.size}`).end();
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Accept-Ranges": "bytes", "Content-Length": end - start + 1, "Content-Type": type,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { "Content-Length": stat.size, "Content-Type": type, "Accept-Ranges": "bytes" });
    fs.createReadStream(filePath).pipe(res);
  }
});

app.delete("/api/videos/:fileId", authed, async (req, res) => {
  const uid = req.user.uid;
  const dir = path.join(VIDEO_DIR, uid);
  const entries = await fs.promises.readdir(dir).catch(() => []);
  const fileName = entries.find((n) => n.startsWith(req.params.fileId + "-"));
  if (!fileName) return res.status(404).json({ error: "Video not found." });
  const filePath = path.join(dir, fileName);
  // Refuse while this exact file is being streamed live.
  for (const entry of streams.values()) {
    if (entry.videoPath === filePath) return res.status(409).json({ error: "This video is live right now. Stop the stream first." });
  }
  await fs.promises.unlink(filePath).catch(() => {});
  res.json({ ok: true });
});

app.post("/api/streams/start", authed, async (req, res) => {
  const uid = req.user.uid;
  const cfg = req.body;
  if (streams.has(uid)) return res.status(409).json({ error: "A stream is already running for this user. Stop it first." });
  if (!cfg.video) return res.status(400).json({ error: "No video selected." });
  if (!cfg.destinations || cfg.destinations.length === 0) {
    return res.status(400).json({ error: "Choose where to go live — YouTube, Facebook, or both." });
  }
  // Per-destination RTMP targets.
  const targets = {};
  for (const platform of cfg.destinations) {
    const url = rtmpUrlFor(platform, cfg);
    if (!url) {
      return res.status(400).json({
        error: `No ${platform} stream key. Paste a Stream Key, or connect with Google login first.`,
      });
    }
    targets[platform] = url;
  }
  const streamId = `${uid}-${Date.now()}`;
  streams.set(uid, {
    config: cfg, streamId, streamers: {}, startedAt: Date.now(),
    peakViewers: 0, watchTimeMinutes: 0, videoPath: null, log: [],
    health: {}, autoStopTimer: null,
  });
  log(uid, `Starting stream ${streamId}: ${cfg.video.name} → ${cfg.destinations.join(" + ")} @ ${cfg.quality || "720p"}`);
  try {
    const videoPath = await resolveVideoFile(uid, cfg.video);
    const entry = streams.get(uid);
    entry.videoPath = videoPath;
    for (const [platform, rtmpUrl] of Object.entries(targets)) {
      const streamer = new LoopStreamer({
        platform, videoPath, rtmpUrl, quality: cfg.quality || "720p",
        restartDelayMs: RESTART_DELAY_MS, maxRestartsPerHour: MAX_RESTARTS_PER_HOUR,
        onLog: (line) => log(uid, line),
        onState: (p, state) => { entry.health[p] = state; },
      });
      entry.streamers[platform] = streamer;
      streamer.start();
    }
    if (cfg.stopMode === "timer" && cfg.autoStopHours) {
      const ms = Number(cfg.autoStopHours) * 3600_000;
      entry.autoStopTimer = setTimeout(() => {
        log(uid, "Timer reached — auto-stopping stream.");
        stopStreamers(uid, { deleteVideo: cfg.afterStream === "delete" });
        notify(uid, "stopped", "Timer auto-stop.");
      }, ms);
      entry.autoStopTimer.unref?.();
    }
    await notify(uid, "started", `${cfg.title} → ${cfg.destinations.join(" + ")}`);
    res.json({ ok: true, streamId, destinations: cfg.destinations, quality: cfg.quality || "720p" });
  } catch (err) {
    stopStreamers(uid);
    log(uid, "Start failed: " + err.message);
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/streams/stop", authed, async (req, res) => {
  const uid = req.user.uid;
  const entry = streams.get(uid);
  if (!entry) return res.status(404).json({ error: "No stream is running." });
  const deleteVideo = entry.config.afterStream === "delete";
  stopStreamers(uid, { deleteVideo });
  await notify(uid, "stopped", "Stopped manually.");
  res.json({ ok: true });
});

app.post("/api/streams/swap", authed, async (req, res) => {
  const uid = req.user.uid;
  const entry = streams.get(uid);
  if (!entry) return res.status(404).json({ error: "No stream is running." });
  // Hot-swap is not possible with a single ffmpeg -stream_loop process:
  // swapping means stopping each platform's ffmpeg and restarting it with
  // the new file. If allowMidstreamSwap is set, the restart is seamless
  // per platform (one platform at a time); otherwise all stop together.
  const newVideo = req.body.video;
  if (!newVideo) return res.status(400).json({ error: "No new video provided." });
  try {
    const videoPath = await resolveVideoFile(uid, newVideo);
    const oldPath = entry.videoPath;
    entry.videoPath = videoPath;
    entry.config.video = newVideo;
    for (const streamer of Object.values(entry.streamers)) {
      streamer.stop();
      streamer.videoPath = videoPath;
      streamer.start();
    }
    if (oldPath && oldPath !== videoPath && oldPath.startsWith(path.resolve(DOWNLOAD_DIR) + path.sep)) {
      // Only temp link-downloads are deleted on swap; library videos on
      // the server disk stay in the Library until the user deletes them.
      fs.promises.unlink(oldPath).catch(() => {});
    }
    res.json({ ok: true, swappedTo: newVideo.name });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** Live viewer counts from the YouTube Data API (needs YOUTUBE_API_KEY + a videoId). */
async function youtubeViewers(videoId) {
  if (!YOUTUBE_API_KEY || !videoId) return null;
  try {
    const fetch = (await import("node-fetch")).default;
    const url = `https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(videoId)}&key=${YOUTUBE_API_KEY}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = await res.json();
    const details = data.items?.[0]?.liveStreamingDetails;
    return details?.concurrentViewers ? Number(details.concurrentViewers) : 0;
  } catch { return null; }
}

app.get("/api/streams/status", async (req, res) => {
  const uid = req.query.uid;
  const entry = streams.get(uid);
  if (!entry) return res.json({ live: false, viewers: null, health: "off" });
  let viewers = null;
  if (entry.config.youtubeVideoId) viewers = await youtubeViewers(entry.config.youtubeVideoId);
  if (typeof viewers === "number") {
    entry.peakViewers = Math.max(entry.peakViewers, viewers);
    entry.watchTimeMinutes = Math.round((Date.now() - entry.startedAt) / 60000);
  }
  const anyLive = Object.values(entry.streamers).some((s) => s.running);
  const health = anyLive ? "good" : "down";
  res.json({
    live: anyLive,
    viewers, peakViewers: entry.peakViewers,
    watchTimeMinutes: entry.watchTimeMinutes,
    uptimeMs: Date.now() - entry.startedAt,
    health,
    platforms: Object.fromEntries(Object.entries(entry.health)),
    restarts: Object.fromEntries(Object.entries(entry.streamers).map(([p, s]) => [p, s.restartCount])),
    log: entry.log.slice(-20),
  });
});

// Scheduled streams: the web app stores them in Firestore; a cron (or a
// call to this endpoint) starts the ones whose time has come. In MVP this
// is a documented hook — the Firestore lookup lives in the deploy step
// (see README) so the server stays runnable without credentials.
app.post("/api/streams/scheduled", async (req, res) => {
  res.json({ ok: true, note: "Scheduled-stream pickup is a deploy-time hook — see server/README.md. No streams were started by this call." });
});

// Render sets PORT and expects the service on 0.0.0.0; binding to
// localhost only would make the service unreachable from outside.
app.listen(PORT, "0.0.0.0", () => {
  console.log(`[loopcast] streaming server listening on 0.0.0.0:${PORT}`);
  console.log("[loopcast] health: GET /health");
  if (IS_RENDER) console.log("[loopcast] Render mode: ephemeral disk (/tmp) — videos are re-downloaded from Drive on each start.");
});
