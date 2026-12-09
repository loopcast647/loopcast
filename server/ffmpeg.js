/**
 * LoopCast — FFmpeg loop controller.
 * One FFmpeg process per destination platform, so if YouTube fails,
 * Facebook keeps streaming (and vice versa).
 *
 * Loop: ffmpeg -stream_loop -1 -re -i <video> ... -f flv <rtmp>
 * -stream_loop -1 = infinite seamless loop, original audio copied
 * where possible, re-encoded only when the target quality demands it.
 */
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

/* FFmpeg binary — NO manual FFmpeg install needed (2026-12-08).
 * Resolution order:
 *   1. FFMPEG_PATH env var (explicit override)
 *   2. System `ffmpeg` on PATH — preferred on Railway, because
 *      ffmpeg-static segfaults (SIGSEGV) there when decoding VP9
 *      (2026-12-09), while the same binary works locally. The
 *      system build comes from nixpacks.toml (nixPkgs ffmpeg).
 *   3. ffmpeg-static npm package — `npm install` downloads a ready
 *      FFmpeg binary into node_modules, so a fresh laptop only needs
 *      Node.js installed by hand.
 * If the static binary path is missing/unusable, fall back silently.
 */
let FFMPEG_BIN = process.env.FFMPEG_PATH || null;
if (!FFMPEG_BIN) {
  try {
    const { execSync } = require("child_process");
    const sys = execSync("command -v ffmpeg", { encoding: "utf8" }).trim();
    if (sys) FFMPEG_BIN = sys;
  } catch (e) { /* no system ffmpeg — fall through to ffmpeg-static */ }
}
if (!FFMPEG_BIN) {
  try {
    const staticBin = require("ffmpeg-static");
    if (typeof staticBin === "string" && staticBin && fs.existsSync(staticBin)) {
      FFMPEG_BIN = staticBin;
    }
  } catch (e) { /* ffmpeg-static not installed — fall through to system ffmpeg */ }
}
if (!FFMPEG_BIN) FFMPEG_BIN = "ffmpeg";

const QUALITY = {
  // 360p is the light preset for small free servers (Railway trial,
  // 512 MB): no upscale from 640x360 source, ultrafast, 1 thread.
  // VP9 -> x264 at 720p/veryfast was OOM-killed on Railway 2026-12-09.
  "360p":  { scale: "640:360",  videoBitrate: "800k",  maxrate: "900k",  bufsize: "1800k",  audioBitrate: "96k" },
  "720p":  { scale: "1280:720",  videoBitrate: "2500k", maxrate: "2800k", bufsize: "5600k", audioBitrate: "128k" },
  "1080p": { scale: "1920:1080", videoBitrate: "4500k", maxrate: "5000k", bufsize: "10000k", audioBitrate: "160k" },
  "2160p": { scale: "3840:2160", videoBitrate: "12000k", maxrate: "13500k", bufsize: "27000k", audioBitrate: "192k" },
};

/** Build the ffmpeg argument list for one platform. */
function buildArgs(videoPath, rtmpUrl, quality) {
  const q = QUALITY[quality] || QUALITY["720p"];
  const light = quality === "360p"; // small free server: 1 thread, ultrafast
  return [
    "-stream_loop", "-1",   // infinite loop
    "-re",                  // read input at native frame rate (real-time)
    "-i", videoPath,
    ...(light ? ["-threads", "1"] : []),
    "-vf", `scale=${q.scale}`,
    "-c:v", "libx264",
    "-preset", light ? "ultrafast" : "veryfast",
    "-b:v", q.videoBitrate,
    "-maxrate", q.maxrate,
    "-bufsize", q.bufsize,
    "-pix_fmt", "yuv420p",
    "-g", "60",             // keyframe every 2s at 30fps
    "-c:a", "aac",
    "-b:a", q.audioBitrate, // original audio, re-encoded to AAC for RTMP
    "-ar", "44100",
    "-f", "flv",
    rtmpUrl,
  ];
}

/** Resolve a Drive share link to a direct download URL. */
function driveDirectUrl(link) {
  const m = link.match(/\/d\/([a-zA-Z0-9_-]+)/) || link.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (!m) return null;
  return `https://drive.google.com/uc?export=download&id=${m[1]}`;
}

/** Download a video from a link (Drive or direct file URL) to disk.
 * Drive files over ~100 MB do not download directly: Google first
 * returns a "download anyway" confirm page (text/html) with a
 * confirm token. We follow that token once, then expect a video.
 * A link that is not shared as "Anyone with the link" also returns
 * an HTML page — that is reported as a clear error, not a video.
 */
async function downloadVideo(link, destPath) {
  const fetch = (await import("node-fetch")).default;
  let url = link;
  const isDrive = /drive\.google\.com/.test(link);
  if (isDrive) {
    url = driveDirectUrl(link);
    if (!url) throw new Error("Could not read this Drive link. Make sure it is shared as 'Anyone with the link'.");
  }
  let res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}). Check the link is public and the file is a video.`);
  let type = (res.headers.get("content-type") || "").toLowerCase();
  if (type.includes("text/html")) {
    if (!isDrive) {
      throw new Error("The link returned a web page, not a video file. For Drive, share the file as 'Anyone with the link'.");
    }
    // Large Drive file: Google asks to confirm the download. The
    // confirm token is in the page as confirm=<token> (or as a
    // hidden input). Follow it once; if the result is still HTML,
    // the file is not publicly downloadable.
    const html = await res.text();
    // Large-file confirm page has BOTH hidden inputs: confirm="t"
    // and uuid="<real token>". The download needs uuid=<real token>,
    // NOT confirm=t — taking the first match used to send uuid=t
    // and Google returned the warning page again (bug found 2026-12-09
    // on a 162 MB .webm). Prefer uuid when present.
    const uuidMatch = html.match(/name="uuid"\s+value="([^"]+)"/);
    const confirmMatch = html.match(/name="confirm"\s+value="([^"]+)"/)
      || html.match(/confirm=([0-9A-Za-z_-]+)/);
    if (!uuidMatch && !confirmMatch) {
      throw new Error("Drive returned a web page, not a video file. Share the file as 'Anyone with the link' (and check the file is a video, not a folder).");
    }
    // The confirm form posts to drive.usercontent.google.com/download
    // with BOTH confirm=t and uuid=<token> — sending only one of them
    // (or sending them to drive.google.com/uc) returns the warning
    // page again. Verified 2026-12-09 on a 162 MB .webm.
    const idMatch = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    const fileId = idMatch ? idMatch[1] : null;
    let confirmUrl;
    if (fileId && uuidMatch) {
      confirmUrl = `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=${encodeURIComponent(confirmMatch ? confirmMatch[1] : "t")}&uuid=${encodeURIComponent(uuidMatch[1])}`;
    } else {
      const sep = url.includes("?") ? "&" : "?";
      const confirmParam = uuidMatch ? "uuid" : "confirm";
      const token = uuidMatch ? uuidMatch[1] : confirmMatch[1];
      confirmUrl = `${url}${sep}${confirmParam}=${encodeURIComponent(token)}`;
    }
    res = await fetch(confirmUrl, { redirect: "follow" });
    if (!res.ok) throw new Error(`Download failed after Drive confirmation (HTTP ${res.status}).`);
    type = (res.headers.get("content-type") || "").toLowerCase();
    if (type.includes("text/html")) {
      throw new Error("Drive still returned a web page after confirmation. The file may not be shared as 'Anyone with the link', or it is too large for a direct download.");
    }
  }
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const file = fs.createWriteStream(destPath);
  await new Promise((resolve, reject) => {
    res.body.pipe(file);
    res.body.on("error", reject);
    file.on("finish", resolve);
    file.on("error", reject);
  });
  const stat = await fs.promises.stat(destPath);
  if (stat.size === 0) throw new Error("Downloaded file is empty (0 bytes) — the video may be corrupt or the link is wrong.");
  return destPath;
}

/**
 * LoopStreamer — manages one platform's FFmpeg process with auto-restart.
 * Events via callbacks: onLog(line), onExit(code), onRestart(attempt).
 */
class LoopStreamer {
  constructor({ platform, videoPath, rtmpUrl, quality, restartDelayMs = 5000, maxRestartsPerHour = 20, onLog = () => {}, onState = () => {} }) {
    this.platform = platform;
    this.videoPath = videoPath;
    this.rtmpUrl = rtmpUrl;
    this.quality = quality;
    this.restartDelayMs = restartDelayMs;
    this.maxRestartsPerHour = maxRestartsPerHour;
    this.onLog = onLog;
    this.onState = onState;
    this.proc = null;
    this.stopped = false;
    this.restarts = []; // timestamps of restarts in the last hour
    this.startedAt = null;
    this.restartCount = 0;
  }

  start() {
    this.stopped = false;
    this.startedAt = Date.now();
    this.spawn();
  }

  spawn() {
    if (this.stopped) return;
    const args = buildArgs(this.videoPath, this.rtmpUrl, this.quality);
    // Never log the stream key: redact the last RTMP path segment.
    const safeArgs = args.map((a) => (a === this.rtmpUrl ? this.rtmpUrl.replace(/\/[^/]+$/, "/***") : a));
    this.onLog(`[${this.platform}] ffmpeg ${safeArgs.join(" ")}`);
    this.proc = spawn(FFMPEG_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.onState(this.platform, "live");
    let lastErr = "";
    const stderrTail = []; // keep last 30 stderr lines for diagnosis
    this.proc.stderr.on("data", (d) => {
      for (const line of d.toString().split("\n")) {
        const t = line.trim();
        if (!t) continue;
        lastErr = t;
        stderrTail.push(t);
        if (stderrTail.length > 30) stderrTail.shift();
      }
      if (/error|failed|invalid/i.test(d.toString())) this.onLog(`[${this.platform}] ${d.toString().trim()}`);
    });
    this.proc.on("exit", (code, signal) => {
      this.proc = null;
      if (this.stopped) { this.onState(this.platform, "stopped"); return; }
      this.onLog(`[${this.platform}] ffmpeg exited (code ${code}, signal ${signal || "none"}). Last stderr: ${stderrTail.slice(-8).join(" | ") || lastErr || "none"}`);
      this.scheduleRestart();
    });
    this.proc.on("error", (err) => {
      this.onLog(`[${this.platform}] could not start ffmpeg (${FFMPEG_BIN}): ${err.message}. Run npm install again — it downloads FFmpeg automatically.`);
      this.scheduleRestart();
    });
  }

  scheduleRestart() {
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < 3600_000);
    if (this.restarts.length >= this.maxRestartsPerHour) {
      this.onLog(`[${this.platform}] too many restarts (${this.maxRestartsPerHour}/hour) — giving up. Check the stream key and video.`);
      this.onState(this.platform, "failed");
      return;
    }
    this.restarts.push(now);
    this.restartCount += 1;
    this.onState(this.platform, "restarting");
    this.onLog(`[${this.platform}] auto-restarting in ${this.restartDelayMs / 1000}s (attempt ${this.restartCount})…`);
    setTimeout(() => this.spawn(), this.restartDelayMs);
  }

  stop() {
    this.stopped = true;
    if (this.proc) { this.proc.kill("SIGINT"); this.proc = null; }
    this.onState(this.platform, "stopped");
  }

  get uptimeMs() { return this.startedAt ? Date.now() - this.startedAt : 0; }
  get running() { return !!this.proc; }
}

module.exports = { LoopStreamer, buildArgs, downloadVideo, driveDirectUrl, QUALITY, FFMPEG_BIN };
