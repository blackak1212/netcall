# NetCall — Free Anonymous Internet Calling

> **100% Free. Zero SIM. Zero Cost. Self-hosted.**
> Call anyone who has the app open — using a 6-digit Call ID, like a phone number, but over the internet.

[![Deploy on Railway](https://railway.app/button.svg)](https://railway.app/new/template?template=https://github.com/YOUR_USERNAME/netcall)

---

## How It Works

```
You (Browser) ──WebSocket──▶ NetCall Server ──WebSocket──▶ Friend (Browser)
                                    │
                      (Only for call setup / signaling)
                                    │
You (Browser) ════════ WebRTC P2P Audio ════════ Friend (Browser)
              (Direct encrypted audio — server not involved)
```

1. You open the app → get a **6-digit Call ID** (e.g. `847291`)
2. Share your ID with the person you want to call
3. They open the app → enter your ID → call you
4. Audio streams **peer-to-peer directly** — encrypted, free, no middleman

---

## Run Locally (1 command)

```bash
node server.js
```
Then open `http://localhost:3000`

**Requires:** Node.js v18+ — that's it. Zero npm packages.

---

## Deploy Free Online (So Anyone Can Access From Internet)

### Option 1: Railway (Recommended — 1-click)
1. Fork this repo on GitHub
2. Go to [railway.app](https://railway.app) → New Project → Deploy from GitHub
3. Select this repo → Done. Live in 60 seconds.
4. Railway gives you a free `https://xxxx.railway.app` URL

### Option 2: Render
1. Go to [render.com](https://render.com) → New Web Service
2. Connect this GitHub repo
3. Build command: (leave empty)
4. Start command: `node server.js`
5. Free tier keeps it alive.

### Option 3: Fly.io
```bash
npm install -g flyctl
flyctl auth login
flyctl launch
flyctl deploy
```

---

## File Structure

```
netcall/
├── server.js          ← Pure Node.js: HTTP + WebSocket signaling server
├── package.json       ← Zero dependencies
├── Procfile           ← Railway/Heroku deploy config
├── .gitignore
└── public/
    ├── index.html     ← 4-screen mobile UI (register, dialer, active call, incoming)
    ├── style.css      ← Dark phone-style UI
    └── app.js         ← WebRTC engine + call state machine
```

---

## Features
- 🎲 **Random 6-digit Call IDs** — no phone number, no account
- 📞 **Full duplex voice** — real-time WebRTC audio with echo cancellation
- 🔒 **Encrypted** — DTLS/SRTP by default (WebRTC spec)
- 🌐 **Works on mobile browsers** — Chrome/Safari/Firefox on Android/iOS
- 📳 **Ringtone** — Web Audio API tone when incoming call arrives
- 🔇 **Mute toggle** — during active call
- ⏱️ **Call timer** — live duration counter
- 🛡️ **TURN relay included** — works even on 4G/mobile data via Open Relay Project

---

## Why Not Call Real Phone Numbers Free?

Calling a real mobile number (+91 xxxxxxxx) requires a carrier to ring the physical phone.
That carrier charges money — always. No software can bypass that.

This app works like **WhatsApp / Signal** internally:
both people use the app, call by ID. No carrier fees, completely free.
