# LoopCast — Render FREE test deploy

Server bina card ke, bina laptop ke, sirf Render ke free plan par.
Video **Google Drive link** se aati hai, login/data **Firebase**
(`loopcast-65fa6`) se, aur stream **Render** se YouTube (ya Facebook)
ko jata hai. Kharcha ₹0.

## Render free plan ki sachchi limits (pehle padh lo)

- **750 hours/month free** — ek service ke liye mahine bhar chalane
  ko kaafi hai, lekin free web service **~15 minute bina traffic ke
  so jata hai (spins down)**. Loop chal raha ho to FFmpeg process
  chal raha hota hai, lekin Render phir bhi service ko idle maan kar
  suspend kar sakta hai — isiliye ye **TEST** hai, guarantee nahi.
  Agar stream beech me ruk jaye to sabse pehle Render dashboard me
  service ko check karo (Events / Logs).
- **512 MB RAM, 0.5 CPU** — 720p re-encode ke liye kaafi hai,
  1080p mushkil ho sakta hai. Test 720p se shuru karo.
- **Disk ephemeral hai** — `/tmp` me jo bhi download/upload hoga,
  restart ya redeploy par delete ho jayega. Isiliye video ko
  **har stream start par Drive link se dobara download** karna
  padta hai. Render free par koi permanent video library nahi hai.
- **Build time:** `npm install` me `ffmpeg-static` FFmpeg binary
  download karta hai, isliye pehla deploy 2–4 minute lega.
- **Dev mode:** Render par Firebase service-account file nahi
  rakh sakte, isliye server dev mode me chalta hai — Firebase
  token verify **nahi** hote. Private test ke liye thik hai;
  service ka URL kisi ko mat do. Public use ke liye nahi hai.

## Deploy steps (browser me, tumhare saamne)

### 1. Code ko GitHub repo me daalo
1. GitHub.com par sign in karo (free account, bina card ke).
2. New repository banao, naam: `loopcast` (Private rakh sakte ho).
3. Is folder ka code upload karo — khaas taur par `server/`,
   `render.yaml`, aur `web/` (web app baad me Firebase Hosting
   par jayega).
4. **Kabhi bhi `service-account.json`, `config.json`, ya Stream
   Key ko repo me mat daalo.** `.gitignore` me ye pehle se hain
   (dekho `server/README.md`).

### 2. Render account banao (free, bina card ke)
1. Render.com par jao → Sign Up → GitHub se sign in karo.
2. Koi card nahi mangta free plan ke liye.

### 3. Blueprint se service banao
1. Render dashboard → **Blueprints** → **New Blueprint Instance**.
2. Apna `loopcast` repo choose karo.
3. Render `render.yaml` padh kar `loopcast-server` web service
   banayega (plan: free, build: `npm install`, start:
   `node server.js`).
4. **Environment** me ye values daalo (Render dashboard →
   service → Environment):
   - `YOUTUBE_STREAM_KEY` — YouTube Studio → Go Live → Stream
     se copy karo (RTMP URL pehle se `render.yaml` me hai:
     `rtmp://a.rtmp.youtube.com/live2`).
   - `FACEBOOK_STREAM_KEY` — sirf agar Facebook par bhi live
     karna ho (RTMP URL pehle se set hai).
   - `YOUTUBE_API_KEY` — optional, live viewers dikhane ke liye.
   - `PORT` mat daalo — Render khud set karta hai.
5. **Deploy** dabao. Pehla build 2–4 minute lega.

### 4. Health check karo
Deploy hone ke baad service ka URL milega, jaise
`https://loopcast-server-xxxx.onrender.com`. Browser me kholo:
`https://<tumhara-url>/health`

Ye dikhna chahiye:
```json
{"ok": true, "storage": "render-ephemeral", "render": true, "ffmpeg": "bundled (ffmpeg-static)", "auth": "dev (no service account)"}
```
Agar `ok: true` nahi aaya to Render dashboard → Logs dekho.

### 5. Drive link se test stream karo
1. Apni video ko Google Drive par **"Anyone with the link"**
   share karo. Badi file (>100 MB) ho to bhi chalega — server
   Drive ke confirm page ko follow karta hai.
2. Web app (`web/`) me `SERVER_URL` ko Render URL par set karo
   (abhi khali hai), ya seedha server ko test karo:
   ```bash
   curl -X POST https://<tumhara-url>/api/streams/start \
     -H "Content-Type: application/json" \
     -H "Authorization: Bearer dev-test" \
     -d '{"video":{"kind":"link","link":"<DRIVE LINK>","name":"test.mp4"},"destinations":["youtube"],"quality":"720p","title":"LoopCast test"}'
   ```
   (Dev mode me koi bhi Bearer token chal jata hai — token verify
   nahi hota. Firebase Admin hone par asli Firebase ID token
   chahiye hota hai.)
3. YouTube Studio → Go Live me stream dikhna chahiye.
4. Roko:
   ```bash
   curl -X POST https://<tumhara-url>/api/streams/stop \
     -H "Content-Type: application/json" \
     -H "Authorization: Bearer dev-test" -d '{}'
   ```

### 6. Web app ko jodo (baad me)
Firebase Hosting deploy ke baad `web/app.js` me `SERVER_URL` ko
Render URL par set karo aur dobara deploy karo. Tab phone se bhi
dashboard se Start/Stop kar sakoge.

## Agar Render so jaye ya stream ruk jaye
- Render dashboard → service → **Manual Deploy → Restart**.
- Stream dobara start karo — video Drive se dobara download hogi
  (isiliye start me 1–2 minute lag sakta hai).
- Agar baar-baar rukta hai to Render free is kaam ke liye kaafi
  nahi hai — tab ₹399/month wala VPS (Hoststack, UPI) ya Oracle
  Always Free (card verification ke saath) hi 24×7 dega.
  Oracle signup abhi card step par ruka hua hai (user ne card
  dene se mana kiya hai).

## Kya abhi live hai?
**Nahi.** Code Render-ready hai, lekin deploy abhi nahi hua hai —
deploy ke liye GitHub repo + Render account + YouTube Stream Key
chahiye, jo abhi user ke paas se chahiye. Deploy hone ke baad hi
`/health` live hoga.
