/* LoopCast web app — Firebase Hosting.
 * Fill in firebaseConfig below from your Firebase project
 * (Firebase console > Project settings > Your apps > Web app).
 * Never commit real stream keys here — they go to the server only.
 *
 * STORAGE DECISION (2026-12-08): videos are NOT stored in Firebase
 * Storage. New Firebase projects require a Blaze billing account for
 * Storage, so LoopCast keeps Firebase for Auth + Firestore only
 * (Spark, free) and stores videos on the Oracle server's local disk
 * (./videos/, 200 GB free on Always Free). Uploads go to the server
 * at SERVER_URL /api/upload (chunked, resumable).
 */
const firebaseConfig = {
  apiKey: "AIzaSyB54TH0j9ksVzPkkDnYInNgJ-JUUg8o6uw",
  authDomain: "loopcast-65fa6.firebaseapp.com",
  projectId: "loopcast-65fa6",
  storageBucket: "loopcast-65fa6.firebasestorage.app",
  messagingSenderId: "782770381492",
  appId: "1:782770381492:web:cfcea2726b16734cba6de1"
};
// NOTE: storageBucket is part of the standard web config, but Firebase
// Storage is NOT used by LoopCast (see note above) — no firebase.storage() calls.

// Streaming server base URL — set after the server is up, e.g.
// Render test: const SERVER_URL = "https://loopcast-server-xxxx.onrender.com";
// Oracle VM: const SERVER_URL = "http://<oracle-vm-ip>:3000";
const SERVER_URL = "https://loopcast-server-production.up.railway.app";

firebase.initializeApp(firebaseConfig);
const auth = firebase.auth();
const db = firebase.firestore();
// No firebase.storage() — videos live on the Oracle server disk, not Firebase Storage.

const $ = (id) => document.getElementById(id);
const show = (el) => el.classList.remove("hidden");
const hide = (el) => el.classList.add("hidden");

function showError(msg) {
  const box = $("errorBox");
  box.textContent = msg;
  show(box);
  setTimeout(() => hide(box), 8000);
}
function showInfo(msg) {
  const box = $("infoBox");
  box.textContent = msg;
  show(box);
  setTimeout(() => hide(box), 8000);
}

/* ---------- Theme: Dark + Light, persisted ---------- */
const savedTheme = localStorage.getItem("loopcast_theme") || "dark";
document.documentElement.setAttribute("data-theme", savedTheme);
function syncThemeBtn() {
  $("themeToggle").textContent = document.documentElement.getAttribute("data-theme") === "dark" ? "☀ Light" : "☾ Dark";
}
syncThemeBtn();
$("themeToggle").addEventListener("click", () => {
  const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("loopcast_theme", next);
  syncThemeBtn();
});

/* ---------- Auth: Google + Email/password ---------- */
$("googleBtn").addEventListener("click", async () => {
  try {
    await auth.signInWithPopup(new firebase.auth.GoogleAuthProvider());
  } catch (e) { showError(friendlyAuthError(e)); }
});
$("emailForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await auth.signInWithEmailAndPassword($("emailInput").value.trim(), $("passwordInput").value);
  } catch (err) { showError(friendlyAuthError(err)); }
});
$("emailSignUpBtn").addEventListener("click", async () => {
  try {
    await auth.createUserWithEmailAndPassword($("emailInput").value.trim(), $("passwordInput").value);
    showInfo("Account created — welcome to LoopCast.");
  } catch (err) { showError(friendlyAuthError(err)); }
});
$("signOutBtn").addEventListener("click", () => auth.signOut());

function friendlyAuthError(e) {
  const map = {
    "auth/invalid-email": "That email address doesn't look right.",
    "auth/user-not-found": "No account with that email. Try Create account.",
    "auth/wrong-password": "Wrong password — try again.",
    "auth/email-already-in-use": "That email already has an account. Sign in instead.",
    "auth/weak-password": "Password must be at least 6 characters.",
    "auth/popup-closed-by-user": "Google sign-in was closed before finishing.",
    "auth/network-request-failed": "Network error — check your connection and try again."
  };
  return map[e.code] || ("Sign-in failed: " + (e.message || e.code));
}

let currentUser = null;
let selectedVideo = null; // { kind: 'file'|'link'|'library', name, serverFile?, fileId?, size?, link? }
let uploadState = null; // { file, uploadId, fileId, serverFile, nextChunk, totalChunks, uploadedBytes, paused, cancelled }

auth.onAuthStateChanged(async (user) => {
  currentUser = user;
  if (user) {
    hide($("authView")); show($("appView")); show($("signOutBtn"));
    $("userChip").textContent = user.displayName || user.email;
    show($("userChip"));
    await db.collection("users").doc(user.uid).set({
      email: user.email, displayName: user.displayName || null,
      lastSeen: firebase.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    loadLibrary(); loadHistory(); loadTemplates(); refreshStatus();
  } else {
    show($("authView")); hide($("appView")); hide($("signOutBtn")); hide($("userChip"));
  }
});

/* ---------- Tabs ---------- */
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    document.querySelectorAll(".tab-panel").forEach((p) => hide(p));
    show($(tab.dataset.tab));
  });
});

/* ---------- Video validation: clear error on corrupt / unsupported ---------- */
function validateVideoFile(file) {
  if (!file) return "No file chosen.";
  if (!file.type.startsWith("video/") && !/\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(file.name)) {
    return "This file doesn't look like a video. Please choose a video file (MP4, MOV, MKV, WebM, AVI).";
  }
  if (file.size === 0) return "This file is empty (0 bytes) — it may be corrupt. Choose another video.";
  return null;
}

/* ---------- Upload: chunked + resumable, to the Oracle server ----------
 * Protocol (see server/server.js):
 *   POST /api/upload/init     { name, size }            -> { uploadId, fileId, serverFile, chunkSize }
 *   POST /api/upload/chunk    ?uploadId=…&index=N       raw video bytes for chunk N (5 MB)
 *   POST /api/upload/complete { uploadId }              -> { fileId, serverFile, size }
 *   DELETE /api/upload/:uploadId                         -> cancels + deletes partial file
 * Pause stops after the current chunk; Resume continues from
 * nextChunk, so a dropped connection resumes where it stopped.
 * The file is stored on the server disk at ./videos/<uid>/ — never
 * in Firebase Storage.
 */
const UPLOAD_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB per chunk

$("fileInput").addEventListener("change", () => {
  const file = $("fileInput").files[0];
  if (!file) return;
  const err = validateVideoFile(file);
  if (err) { showError(err); return; }
  $("fileName").textContent = file.name + " — " + (file.size / 1048576).toFixed(1) + " MB";
  setPreview(URL.createObjectURL(file), file.name);
  startUpload(file);
});

function setUploadProgress(uploadedBytes, totalBytes, stateText) {
  const pct = totalBytes ? Math.round((uploadedBytes / totalBytes) * 100) : 0;
  $("uploadProgressBar").style.width = pct + "%";
  $("uploadProgressPct").textContent = pct + "%";
  $("uploadProgressState").textContent = stateText;
}

async function serverUploadFetch(path, { method = "POST", body = null, raw = false } = {}) {
  if (!SERVER_URL) throw new Error("Streaming server is not set up yet — set SERVER_URL in app.js after the Oracle VM is running. See README.md.");
  const token = await currentUser.getIdToken();
  const headers = { "Authorization": "Bearer " + token };
  if (!raw) headers["Content-Type"] = "application/json";
  else headers["Content-Type"] = "application/octet-stream"; // chunk bytes, whatever the Blob type is
  const res = await fetch(SERVER_URL + path, {
    method, headers, body: raw ? body : (body == null ? null : JSON.stringify(body)),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let msg = text;
    try { msg = JSON.parse(text).error || text; } catch (e) { /* keep raw text */ }
    throw new Error("Server error " + res.status + ": " + msg);
  }
  return res.json();
}

async function startUpload(file) {
  if (!currentUser) { showError("Sign in first."); return; }
  if (!SERVER_URL) { showError("Streaming server is not set up yet — set SERVER_URL in app.js after the Oracle VM is running. See README.md."); return; }
  show($("uploadProgressWrap"));
  $("pauseUploadBtn").textContent = "Pause";
  setUploadProgress(0, file.size, "Starting upload…");
  try {
    const init = await serverUploadFetch("/api/upload/init", { body: { name: file.name, size: file.size } });
    uploadState = {
      file, uploadId: init.uploadId, fileId: init.fileId, serverFile: init.serverFile,
      chunkSize: init.chunkSize || UPLOAD_CHUNK_SIZE,
      totalChunks: Math.ceil(file.size / (init.chunkSize || UPLOAD_CHUNK_SIZE)),
      nextChunk: 0, uploadedBytes: 0, paused: false, cancelled: false,
    };
    await runUploadChunks();
  } catch (err) {
    showError("Upload failed to start: " + err.message);
    hide($("uploadProgressWrap"));
  }
}

async function runUploadChunks() {
  const st = uploadState;
  if (!st) return;
  while (st.nextChunk < st.totalChunks) {
    if (st.cancelled) return;
    if (st.paused) { setUploadProgress(st.uploadedBytes, st.file.size, "Paused — press Resume to continue"); return; }
    const start = st.nextChunk * st.chunkSize;
    const chunk = st.file.slice(start, Math.min(start + st.chunkSize, st.file.size));
    try {
      const res = await serverUploadFetch(
        `/api/upload/chunk?uploadId=${encodeURIComponent(st.uploadId)}&index=${st.nextChunk}`,
        { raw: true, body: chunk }
      );
      st.nextChunk = res.nextChunk;
      st.uploadedBytes = Math.min(st.nextChunk * st.chunkSize, st.file.size);
      setUploadProgress(st.uploadedBytes, st.file.size, "Uploading…");
    } catch (err) {
      // Network drop mid-upload: keep state so Resume retries this chunk.
      setUploadProgress(st.uploadedBytes, st.file.size, "Connection dropped — press Resume to continue from here");
      showError("Upload interrupted: " + err.message + " — press Resume; it continues from the last chunk, not from the start.");
      return;
    }
  }
  // All chunks sent — tell the server to verify and finalise.
  try {
    setUploadProgress(st.file.size, st.file.size, "Finishing upload…");
    const done = await serverUploadFetch("/api/upload/complete", { body: { uploadId: st.uploadId } });
    selectedVideo = { kind: "file", name: st.file.name, serverFile: done.serverFile, fileId: done.fileId, size: done.size };
    updateSteps();
    await db.collection("videos").add({
      uid: currentUser.uid, name: st.file.name, serverFile: done.serverFile, fileId: done.fileId,
      size: done.size, createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
    setUploadProgress(st.file.size, st.file.size, "Upload complete.");
    showInfo("Video uploaded to the server. Preview it, then set up your stream.");
    uploadState = null;
    loadLibrary();
  } catch (err) {
    showError("Upload could not be completed: " + err.message);
  }
}

$("pauseUploadBtn").addEventListener("click", () => {
  if (!uploadState) return;
  if (uploadState.paused) {
    uploadState.paused = false;
    $("pauseUploadBtn").textContent = "Pause";
    setUploadProgress(uploadState.uploadedBytes, uploadState.file.size, "Uploading…");
    runUploadChunks();
  } else {
    uploadState.paused = true;
    $("pauseUploadBtn").textContent = "Resume";
    setUploadProgress(uploadState.uploadedBytes, uploadState.file.size, "Paused — press Resume to continue");
  }
});
$("cancelUploadBtn").addEventListener("click", async () => {
  if (!uploadState) return;
  const st = uploadState;
  st.cancelled = true;
  uploadState = null;
  try { await serverUploadFetch("/api/upload/" + encodeURIComponent(st.uploadId), { method: "DELETE" }); } catch (e) { /* partial file cleanup is best-effort */ }
  hide($("uploadProgressWrap"));
  showInfo("Upload cancelled.");
});

/* ---------- Drive / external link ---------- */
$("useLinkBtn").addEventListener("click", () => {
  const link = $("videoLinkInput").value.trim();
  if (!/^https?:\/\/.+/.test(link)) { showError("Paste a valid link starting with http:// or https://"); return; }
  if (/youtube\.com|youtu\.be/i.test(link)) {
    showError("This is a YouTube link — LoopCast takes a Drive / direct video link, not a YouTube link.");
    return;
  }
  selectedVideo = { kind: "link", name: link.split("/").pop() || "Linked video", link };
  updateSteps();
  setPreview(link, "Linked video");
  $("linkStatus").textContent = "Link saved. The server will download the video from it when the stream starts.";
  showInfo("Video link saved.");
});

/* ---------- Preview ---------- */
function setPreview(src, name) {
  const v = $("previewVideo");
  v.src = src;
  $("previewNote").textContent = "Previewing: " + name + " — check picture and sound before going live.";
  v.addEventListener("error", () => {
    showError("This video could not be played — it may be corrupt or in an unsupported format. Try another video.");
  }, { once: true });
}

/* Preview a library video stored on the server disk.
 * Fetches it with the Firebase ID token and returns a Blob the
 * <video> preview element can play. Returns null if no server. */
async function previewFromServer(fileId) {
  if (!SERVER_URL) throw new Error("Streaming server is not set up yet — set SERVER_URL in app.js.");
  const token = await currentUser.getIdToken();
  const res = await fetch(SERVER_URL + "/api/videos/" + encodeURIComponent(fileId) + "/stream", {
    headers: { "Authorization": "Bearer " + token },
  });
  if (!res.ok) throw new Error("Server error " + res.status);
  return res.blob();
}

/* ---------- Library / drafts ---------- */
async function loadLibrary() {
  if (!currentUser) return;
  const snap = await db.collection("videos").where("uid", "==", currentUser.uid)
    .orderBy("createdAt", "desc").limit(50).get();
  const list = $("libraryList");
  list.innerHTML = "";
  $("libraryEmpty").classList.toggle("hidden", !snap.empty);
  snap.forEach((doc) => {
    const v = doc.data();
    const li = document.createElement("li");
    li.innerHTML = `<span></span>`;
    li.firstElementChild.textContent = v.name + " — " + (v.size ? (v.size / 1048576).toFixed(1) + " MB" : "");
    const useBtn = document.createElement("button");
    useBtn.className = "btn small"; useBtn.textContent = "Use";
    useBtn.addEventListener("click", async () => {
      selectedVideo = { kind: "library", name: v.name, serverFile: v.serverFile, fileId: v.fileId, size: v.size };
      updateSteps();
      // Preview a library video by streaming it from the Oracle server disk.
      try {
        const blob = await previewFromServer(v.fileId);
        if (blob) setPreview(URL.createObjectURL(blob), v.name);
      } catch (err) {
        showError("Could not preview this video: " + err.message);
      }
      showInfo("Selected from library: " + v.name);
    });
    const delBtn = document.createElement("button");
    delBtn.className = "btn small ghost"; delBtn.textContent = "Delete";
    delBtn.addEventListener("click", async () => {
      if (!confirm("Delete " + v.name + "? This frees space on the server.")) return;
      // Delete the file from the Oracle server disk first, then the Firestore record.
      if (v.fileId) {
        try { await serverUploadFetch("/api/videos/" + encodeURIComponent(v.fileId), { method: "DELETE" }); } catch (e) { /* file may already be gone */ }
      }
      await doc.ref.delete();
      if (selectedVideo && selectedVideo.fileId === v.fileId) selectedVideo = null;
      updateSteps();
      loadLibrary();
    });
    li.append(useBtn, delBtn);
    list.appendChild(li);
  });
}

/* ---------- Templates ---------- */
async function loadTemplates() {
  if (!currentUser) return;
  const snap = await db.collection("templates").where("uid", "==", currentUser.uid).get();
  const sel = $("templateSelect");
  sel.innerHTML = '<option value="">Use a saved template…</option>';
  snap.forEach((doc) => {
    const t = doc.data();
    const opt = document.createElement("option");
    opt.value = doc.id; opt.textContent = t.name || t.title;
    opt.dataset.title = t.title; opt.dataset.desc = t.description || "";
    sel.appendChild(opt);
  });
}
$("saveTemplateBtn").addEventListener("click", async () => {
  if (!currentUser) return;
  const title = $("titleInput").value.trim();
  if (!title) { showError("Write a title first, then save it as a template."); return; }
  await db.collection("templates").add({
    uid: currentUser.uid, name: title, title,
    description: $("descInput").value.trim(),
    createdAt: firebase.firestore.FieldValue.serverTimestamp()
  });
  showInfo("Template saved.");
  loadTemplates();
});
$("templateSelect").addEventListener("change", () => {
  const opt = $("templateSelect").selectedOptions[0];
  if (!opt || !opt.value) return;
  $("titleInput").value = opt.dataset.title || "";
  $("descInput").value = opt.dataset.desc || "";
  updateSteps();
});

/* ---------- Stream setup: conditional fields ---------- */
document.querySelectorAll('input[name="connectMode"]').forEach((r) => {
  r.addEventListener("change", () => {
    $("streamKeyBox").classList.toggle("hidden", document.querySelector('input[name="connectMode"]:checked').value !== "streamkey");
  });
});
/* Show Stream Key fields only for the platforms ticked above:
   YouTube only → only YouTube key; Facebook only → only Facebook
   key; both → both. (2026-12-09, user feedback.) */
function syncKeyBoxes() {
  $("ytKeyBox").classList.toggle("hidden", !$("destYt").checked);
  $("fbKeyBox").classList.toggle("hidden", !$("destFb").checked);
}
$("destYt").addEventListener("change", syncKeyBoxes);
$("destFb").addEventListener("change", () => {
  $("facebookDestBox").classList.toggle("hidden", !$("destFb").checked);
  syncKeyBoxes();
});
syncKeyBoxes();

/* ---------- Steps wizard: only one step's details visible at a time.
   Step 1 → Next → Step 2 → Next → Step 3 (Go Live). A step opens
   only after the previous one is complete. (2026-12-10, user feedback.) */
let currentStep = 1;
function escHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function canGoTo(n) {
  if (n === 1) return true;
  if (n === 2) return !!selectedVideo;
  return !!selectedVideo && $("titleInput").value.trim().length > 0;
}
function fillReview() {
  const where = [$("destYt").checked ? "YouTube" : "", $("destFb").checked ? "Facebook" : ""].filter(Boolean).join(" + ") || "—";
  const rows = [
    ["Video", selectedVideo ? selectedVideo.name : "—"],
    ["Title", $("titleInput").value.trim() || "—"],
    ["Where to go live", where],
    ["Quality", $("qualitySelect").value],
    ["Privacy", $("privacySelect").value],
  ];
  $("reviewList").innerHTML = rows.map(([k, v]) => `<li><span>${escHtml(k)}</span><strong>${escHtml(v)}</strong></li>`).join("");
}
function showStep(n) {
  if (!canGoTo(n)) {
    showError(n === 2 ? "Pehle video choose karo (Step 1) — upload, Drive link, ya Library." : "Pehle video choose karo aur stream ka title bharo (Step 1–2).");
    return;
  }
  currentStep = n;
  $("videoCard").classList.toggle("hidden", n !== 1);
  $("setupCard").classList.toggle("hidden", n !== 2);
  $("goLiveCard").classList.toggle("hidden", n !== 3);
  if (n === 3) fillReview();
  updateSteps();
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function updateSteps() {
  const hasVideo = !!selectedVideo;
  const hasTitle = $("titleInput").value.trim().length > 0;
  const s1 = $("step1"), s2 = $("step2"), s3 = $("step3");
  s1.classList.toggle("done", hasVideo);
  s1.classList.toggle("active", currentStep === 1);
  s1.querySelector(".step-state").textContent = hasVideo ? "✓ Done" : "Start here";
  s2.classList.toggle("locked", !hasVideo);
  s2.classList.toggle("done", hasVideo && hasTitle);
  s2.classList.toggle("active", currentStep === 2);
  s2.querySelector(".step-state").textContent = !hasVideo ? "Locked" : (hasTitle ? "✓ Done" : "Fill the title");
  s3.classList.toggle("locked", !(hasVideo && hasTitle));
  s3.classList.toggle("active", currentStep === 3);
  s3.querySelector(".step-state").textContent = (hasVideo && hasTitle) ? "Ready — press Go Live" : "Locked";
  $("nextToStep2").disabled = !hasVideo;
  $("nextToStep3").disabled = !(hasVideo && hasTitle);
}
$("step1").addEventListener("click", () => showStep(1));
$("step2").addEventListener("click", () => showStep(2));
$("step3").addEventListener("click", () => showStep(3));
$("nextToStep2").addEventListener("click", () => showStep(2));
$("nextToStep3").addEventListener("click", () => showStep(3));
$("backToStep1").addEventListener("click", () => showStep(1));
$("backToStep2").addEventListener("click", () => showStep(2));
$("titleInput").addEventListener("input", updateSteps);
updateSteps();

/* ---------- Top tabs: Stream / Dashboard / Help ---------- */
function switchAppTab(name) {
  $("streamView").classList.toggle("hidden", name !== "stream");
  $("dashboardView").classList.toggle("hidden", name !== "dashboard");
  $("helpView").classList.toggle("hidden", name !== "help");
  $("tabStreamBtn").classList.toggle("active", name === "stream");
  $("tabDashBtn").classList.toggle("active", name === "dashboard");
  $("tabHelpBtn").classList.toggle("active", name === "help");
  if (name === "dashboard") { refreshStatus(); loadHistory(); }
  window.scrollTo({ top: 0, behavior: "smooth" });
}
$("tabStreamBtn").addEventListener("click", () => switchAppTab("stream"));
$("tabDashBtn").addEventListener("click", () => switchAppTab("dashboard"));
$("tabHelpBtn").addEventListener("click", () => switchAppTab("help"));
document.querySelectorAll('input[name="startMode"]').forEach((r) => {
  r.addEventListener("change", () => {
    $("scheduleBox").classList.toggle("hidden", document.querySelector('input[name="startMode"]:checked').value !== "schedule");
  });
});
function bindKeyToggle(btnId, inputId) {
  $(btnId).addEventListener("click", () => {
    const inp = $(inputId);
    const showIt = inp.type === "password";
    inp.type = showIt ? "text" : "password";
    $(btnId).textContent = showIt ? "Hide" : "Show";
  });
}
bindKeyToggle("toggleYtKey", "ytKeyInput");
bindKeyToggle("toggleFbKey", "fbKeyInput");

/* ---------- Start / schedule / stop ---------- */
function collectStreamConfig() {
  if (!selectedVideo) { showError("Choose a video first — upload a file, paste a link, or pick from your library."); return null; }
  const destinations = [];
  if ($("destYt").checked) destinations.push("youtube");
  if ($("destFb").checked) destinations.push("facebook");
  if (destinations.length === 0) { showError("Choose where to go live — YouTube, Facebook, or both."); return null; }
  const title = $("titleInput").value.trim();
  if (!title) { showError("Give the stream a title."); return null; }
  const connectMode = document.querySelector('input[name="connectMode"]:checked').value;
  let keys = null;
  if (connectMode === "streamkey") {
    keys = {
      youtube: destinations.includes("youtube") ? { rtmpUrl: $("ytRtmpInput").value.trim(), streamKey: $("ytKeyInput").value.trim() } : null,
      facebook: destinations.includes("facebook") ? { rtmpUrl: $("fbRtmpInput").value.trim(), streamKey: $("fbKeyInput").value.trim() } : null
    };
    if (destinations.includes("youtube") && !keys.youtube.streamKey) { showError("Paste your YouTube Stream Key."); return null; }
    if (destinations.includes("facebook") && !keys.facebook.streamKey) { showError("Paste your Facebook Stream Key."); return null; }
  }
  const startMode = document.querySelector('input[name="startMode"]:checked').value;
  let scheduleAt = null, repeat = "none";
  if (startMode === "schedule") {
    if (!$("scheduleAtInput").value) { showError("Pick a start date and time for the scheduled stream."); return null; }
    scheduleAt = new Date($("scheduleAtInput").value).toISOString();
    repeat = $("repeatSelect").value;
  }
  const stopMode = document.querySelector('input[name="stopMode"]:checked').value;
  return {
    video: selectedVideo,
    title,
    description: $("descInput").value.trim(),
    quality: $("qualitySelect").value,
    privacy: $("privacySelect").value,
    category: $("categorySelect").value,
    tags: $("tagsInput").value.split(",").map((t) => t.trim()).filter(Boolean),
    madeForKids: $("kidsSelect").value === "yes",
    liveChat: $("chatSelect").value,
    latency: $("latencySelect").value,
    destinations,
    facebookDestination: destinations.includes("facebook") ? document.querySelector('input[name="fbDest"]:checked').value : null,
    connectMode,
    streamKeys: keys,
    startMode, scheduleAt, repeat,
    stopMode,
    autoStopHours: stopMode === "timer" ? Number($("stopHoursInput").value) : null,
    afterStream: document.querySelector('input[name="afterMode"]:checked').value,
    allowMidstreamSwap: $("swapMidstream").checked,
    thumbnail: $("thumbInput").files[0] ? $("thumbInput").files[0].name : "auto"
  };
}

async function callServer(path, body) {
  if (!SERVER_URL) { showError("Streaming server is not set up yet — set SERVER_URL in app.js after the Oracle VM is running. See README.md."); return null; }
  const token = await currentUser.getIdToken();
  const res = await fetch(SERVER_URL + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error("Server error " + res.status + ": " + text);
  }
  return res.json();
}

$("streamForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const cfg = collectStreamConfig();
  if (!cfg) return;
  if (cfg.startMode === "schedule") {
    // Scheduled streams are stored in Firestore; the server picks them up at start time.
    await db.collection("streams").add({
      uid: currentUser.uid, ...cfg, status: "scheduled",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
    showInfo("Stream scheduled. It will start automatically at the scheduled time.");
    loadHistory();
    return;
  }
  $("goLiveBtn").disabled = true;
  $("goLiveBtn").textContent = "Starting…";
  try {
    const result = await callServer("/api/streams/start", { uid: currentUser.uid, ...cfg });
    if (result) {
      await db.collection("streams").add({
        uid: currentUser.uid, ...cfg, status: "live", serverStreamId: result.streamId || null,
        startedAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      showInfo("You're live! The loop is running on the cloud server.");
      switchAppTab("dashboard");
      refreshStatus();
    }
  } catch (err) {
    showError("Could not start the stream: " + err.message);
  } finally {
    $("goLiveBtn").disabled = false;
    $("goLiveBtn").textContent = "▶ Go Live";
  }
});
$("scheduleBtn").addEventListener("click", () => {
  document.querySelector('input[name="startMode"][value="schedule"]').checked = true;
  $("scheduleBox").classList.remove("hidden");
  $("scheduleAtInput").focus();
});
$("stopBtn").addEventListener("click", async () => {
  if (!confirm("Stop the live stream?")) return;
  try {
    const result = await callServer("/api/streams/stop", { uid: currentUser.uid });
    if (result) {
      showInfo("Stream stopped.");
      // If the stream was set to "delete after stream", the server has
      // deleted the file from its disk — remove the library record too.
      const snap = await db.collection("streams").where("uid", "==", currentUser.uid)
        .where("status", "==", "live").orderBy("createdAt", "desc").limit(1).get();
      if (!snap.empty) {
        const s = snap.docs[0].data();
        if (s.afterStream === "delete" && s.video && s.video.fileId) {
          await db.collection("videos").where("uid", "==", currentUser.uid)
            .where("fileId", "==", s.video.fileId).get()
            .then((vs) => vs.forEach((d) => d.ref.delete()));
          if (selectedVideo && selectedVideo.fileId === s.video.fileId) selectedVideo = null;
          loadLibrary();
        }
      }
      refreshStatus(); loadHistory();
    }
  } catch (err) { showError("Could not stop the stream: " + err.message); }
});

/* ---------- Status, stats, history ---------- */
const viewersHistory = [];
function drawChart() {
  const c = $("viewersChart");
  const ctx = c.getContext("2d");
  const w = c.width, h = c.height;
  ctx.clearRect(0, 0, w, h);
  if (viewersHistory.length < 2) {
    ctx.fillStyle = "#9db4c8"; ctx.font = "14px system-ui";
    ctx.fillText("Viewers graph will appear while you are live.", 16, h / 2);
    return;
  }
  const max = Math.max(10, ...viewersHistory);
  ctx.strokeStyle = "#22c55e"; ctx.lineWidth = 2; ctx.beginPath();
  viewersHistory.forEach((v, i) => {
    const x = (i / (viewersHistory.length - 1)) * (w - 20) + 10;
    const y = h - 16 - (v / max) * (h - 32);
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.stroke();
}
function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return hh + ":" + mm + ":" + ss;
}
async function refreshStatus() {
  if (!currentUser) return;
  const snap = await db.collection("streams").where("uid", "==", currentUser.uid)
    .where("status", "in", ["live", "scheduled"]).orderBy("createdAt", "desc").limit(1).get();
  if (snap.empty) {
    $("statusTitle").textContent = "Stream is OFF";
    $("statusDetail").textContent = "No stream running. Set up a stream below.";
    $("statusMeta").textContent = "";
    $("statusCard").classList.remove("is-live");
    hide($("stopBtn"));
    return;
  }
  const s = snap.docs[0].data();
  if (s.status === "scheduled") {
    $("statusTitle").textContent = "Stream scheduled";
    $("statusDetail").textContent = "Starts " + new Date(s.scheduleAt).toLocaleString() + " → " + s.destinations.join(" + ");
    $("statusCard").classList.remove("is-live");
    hide($("stopBtn"));
    return;
  }
  $("statusTitle").textContent = "● LIVE — " + s.title;
  $("statusCard").classList.add("is-live");
  $("statusDetail").textContent = "Looping " + s.video.name + " → " + s.destinations.join(" + ") + " · " + s.quality;
  $("statusMeta").textContent = "Started " + (s.startedAt ? s.startedAt.toDate().toLocaleString() : "");
  show($("stopBtn"));
  // Live stats come from the server (YouTube/Facebook APIs + FFmpeg health).
  if (SERVER_URL) {
    try {
      const res = await fetch(SERVER_URL + "/api/streams/status?uid=" + currentUser.uid);
      const st = await res.json();
      $("statViewers").textContent = st.viewers ?? "—";
      $("statPeak").textContent = st.peakViewers ?? "—";
      $("statWatch").textContent = st.watchTimeMinutes != null ? st.watchTimeMinutes + " min" : "—";
      $("statDuration").textContent = st.uptimeMs != null ? fmtDuration(st.uptimeMs) : "—";
      $("statHealth").textContent = st.health || "—";
      if (typeof st.viewers === "number") {
        viewersHistory.push(st.viewers);
        if (viewersHistory.length > 60) viewersHistory.shift();
        drawChart();
      }
    } catch (e) { /* stats polling is best-effort; stream keeps running */ }
  }
}
setInterval(() => { if (currentUser) refreshStatus(); }, 30000);

async function loadHistory() {
  if (!currentUser) return;
  const snap = await db.collection("streams").where("uid", "==", currentUser.uid)
    .orderBy("createdAt", "desc").limit(20).get();
  const list = $("historyList");
  list.innerHTML = "";
  $("historyEmpty").classList.toggle("hidden", !snap.empty);
  snap.forEach((doc) => {
    const s = doc.data();
    const li = document.createElement("li");
    const when = s.createdAt ? s.createdAt.toDate().toLocaleString() : "";
    li.innerHTML = `<span></span><span class="muted small"></span>`;
    li.children[0].textContent = (s.title || s.video.name) + " — " + (s.status || "");
    li.children[1].textContent = when + " · " + (s.destinations || []).join(" + ");
    list.appendChild(li);
  });
}
drawChart();
