# NetCall India — Self-Hosted Anonymous PSTN Calling

> Call any Indian mobile number from your browser. No SIM. No identity exposed. Caller ID = whatever you configure.

---

## Architecture

```
Your Browser (JsSIP WebRTC)
        │ WSS (encrypted)
        ▼
Asterisk PBX (your server)
        │ SIP Trunk
        ▼
SIP Provider (Plivo/VoIP.ms)
        │ PSTN last mile
        ▼
Indian Mobile (Jio/Airtel/Vi/BSNL)
```

**Cost:** Server = FREE (Oracle Always Free) | Calls = ~₹0.35/min | First ~200 min FREE on Plivo trial

---

## Step 1 — Get a Free Server (Oracle Cloud Always Free)

1. Sign up at **https://cloud.oracle.com** → Always Free account
2. Create VM: **Ubuntu 22.04 / AMD shape / 1 OCPU / 1GB RAM** → Free forever
3. Note your server's **Public IP address**
4. Open ports in Oracle Security List: `5060/UDP`, `8088-8089/TCP`, `10000-20000/UDP`

---

## Step 2 — Install Asterisk on the Server

SSH into your Oracle VM, then:

```bash
git clone https://github.com/blackak1212/netcall.git
cd netcall
chmod +x setup.sh
sudo ./setup.sh YOUR_SERVER_IP
```

Takes ~5 minutes. Asterisk is fully configured and running after this.

---

## Step 3 — Get a SIP Trunk (Free Trial Minutes)

**Option A: Plivo** (easiest, $0.90 free credit = ~200 min to India)
1. Sign up at **https://plivo.com**
2. Dashboard → Account → Account Auth ID + Auth Token
3. Edit `/etc/asterisk/sip.conf` on server:
   ```
   host=media.plivo.com
   username=YOUR_AUTH_ID
   secret=YOUR_AUTH_TOKEN
   ```

**Option B: VoIP.ms** (~₹0.3/min India mobile, very cheap)
1. Sign up at **https://voip.ms**
2. Sub-accounts → create sub-account
3. Edit `/etc/asterisk/sip.conf`:
   ```
   host=chicago.voip.ms
   username=YOUR_USERNAME
   secret=YOUR_PASSWORD
   ```

After editing: `sudo asterisk -rx "sip reload"`

---

## Step 4 — Set Your Fake Caller ID

Edit `/etc/asterisk/extensions.conf`:
```
SPOOF_CALLERID=+91XXXXXXXXXX   ← Put any Indian number here
```
Then: `sudo asterisk -rx "dialplan reload"`

The person you call sees this number on their screen. Not your real number.

---

## Step 5 — Update Frontend Config

Edit `public/app.js` line 12:
```javascript
asteriskWS: 'wss://YOUR_SERVER_IP:8089/ws'
```

Push to GitHub → Render auto-deploys.

---

## Usage

1. Open `https://netcall-g883.onrender.com`
2. App connects to your Asterisk server
3. Enter any 10-digit Indian mobile number
4. Hit the green call button
5. They receive a call showing your configured caller ID

---

## Files

```
netcall/
├── setup.sh              ← One-command Asterisk install
├── asterisk/
│   ├── sip.conf          ← SIP peer + trunk config
│   ├── extensions.conf   ← Dial plan + caller ID spoof
│   ├── http.conf         ← WebSocket server config
│   └── rtp.conf          ← Audio port config
├── server.js             ← Node.js static file server
├── render.yaml           ← Render free hosting config
└── public/
    ├── index.html        ← Phone-style dialer UI
    ├── style.css         ← Dark mobile UI
    └── app.js            ← JsSIP WebRTC engine
```
