# LF2 Mobile 2.0a — Global WebSocket Relay Server

Zero-dependency Node.js WebSocket relay server (same architecture as `blocklink-zodiac-relay`). Supports **Quick Match (worldwide)** and **6-character private Room Codes** for up to 4 players in **VS** and **Stage Co-op** modes.

## Option 1: Free Global Cloud Hosting on Render (Recommended — 2 minutes)
1. Push this `relay_server/` folder to a GitHub repository.
2. Go to [render.com](https://render.com) → **New → Web Service** → connect the repo (or Blueprint using `render.yaml`).
3. Settings:
   - **Runtime:** Node
   - **Build Command:** *(leave empty)*
   - **Start Command:** `node server.js`
   - **Health Check Path:** `/health`
   - **Instance Type:** Free
4. Render gives you a public URL like `https://lf2-mobile-relay.onrender.com`.
5. In **LF2 Mobile 2.0a → MULTIPLAYER → SET SERVER**, enter:
   ```
   wss://lf2-mobile-relay.onrender.com
   ```
6. Share that same `wss://...` URL (or APK) with friends **anywhere in the world** — play via **Quick Match** or a **6-character Room Code**.

## Option 2: Free Global Access from Your Own PC (Cloudflare Tunnel)
```bash
node server.js
cloudflared tunnel --url http://localhost:8080
```
Enter the generated `wss://xxxx.trycloudflare.com` URL in the app.

## Option 3: Local Wi-Fi / Hotspot
No server needed! Use the **HOST LAN** / **JOIN LAN** buttons directly in the Multiplayer screen (or point `SET SERVER` at `ws://192.168.1.x:8080`).
