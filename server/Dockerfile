# LoopCast streaming server — Docker image for Railway.
# Railway now builds with Railpack (nixpacks.toml is ignored), so a
# Dockerfile is the way to get a system FFmpeg. ffmpeg-static
# segfaults (SIGSEGV) on Railway for any video (VP9 and H264 alike,
# 2026-12-09), while the same binary works locally — the distro
# ffmpeg build is the workaround. The server code already prefers
# a system `ffmpeg` on PATH when one exists.
FROM node:18-slim
RUN apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
CMD ["node", "server.js"]
