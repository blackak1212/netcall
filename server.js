// server.js — NetCall v5 — WebSocket Audio Relay
// No WebRTC. No TURN. Audio flows Server-relayed via WebSocket binary frames.
// Pure Node.js — zero dependencies.

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;

// ─── State ────────────────────────────────────────────────────────────────────
const users       = new Map(); // callId → peer object
const activeCalls = new Map(); // callId → peer object (the other side)

// ─── Static File Server ───────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.ico':  'image/x-icon',
};

const httpServer = http.createServer((req, res) => {
  let urlPath = new URL(req.url, 'http://localhost').pathname;

  // Health-check endpoint — UptimeRobot / self-ping hit this
  if (urlPath === '/ping' || urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`ok users=${users.size} calls=${activeCalls.size / 2}`);
    return;
  }

  if (urlPath === '/') urlPath = '/index.html';

  const filePath = path.normalize(path.join(__dirname, 'public', urlPath));
  const pubRoot  = path.normalize(path.join(__dirname, 'public'));

  if (!filePath.startsWith(pubRoot)) {
    res.writeHead(403); res.end(); return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found'); return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
});

// ─── WebSocket Server (RFC 6455) — text + binary frames ──────────────────────
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function upgradeToWS(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }

  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n'
  ].join('\r\n'));

  const peer = { socket, callId: null, busy: false, readyState: 1 };

  // Send JSON text frame
  peer.send = (obj) => {
    if (peer.readyState !== 1 || socket.destroyed) return;
    sendFrame(socket, Buffer.from(JSON.stringify(obj)), 0x81); // text frame
  };

  // Send raw binary frame
  peer.sendBinary = (buf) => {
    if (peer.readyState !== 1 || socket.destroyed) return;
    sendFrame(socket, buf, 0x82); // binary frame
  };

  let buf = Buffer.alloc(0);

  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);

    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;

      // Close frame
      if (opcode === 0x8) { peer.readyState = 3; socket.end(); return; }

      const masked   = !!(buf[1] & 0x80);
      let pLen       = buf[1] & 0x7f;
      let offset     = 2;

      if (pLen === 126) {
        if (buf.length < 4) return;
        pLen = buf.readUInt16BE(2); offset = 4;
      } else if (pLen === 127) {
        if (buf.length < 10) return;
        pLen = Number(buf.readBigUInt64BE(2)); offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      if (buf.length < offset + maskBytes + pLen) return;

      const mask = masked ? buf.slice(offset, offset + 4) : null;
      offset += maskBytes;

      const payload = buf.slice(offset, offset + pLen);
      if (masked && mask) {
        for (let i = 0; i < pLen; i++) payload[i] ^= mask[i % 4];
      }

      buf = buf.slice(offset + pLen);

      if (opcode === 0x1) {
        // Text frame → JSON signaling
        handleMessage(peer, payload.toString());
      } else if (opcode === 0x2) {
        // Binary frame → audio chunk, relay to call peer
        relayAudioChunk(peer, payload);
      }
    }
  });

  socket.on('close', () => { peer.readyState = 3; handleDisconnect(peer); });
  socket.on('error', () => { peer.readyState = 3; handleDisconnect(peer); });
}

function sendFrame(socket, payload, opcodeByte) {
  if (socket.destroyed) return;
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([opcodeByte, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = opcodeByte; header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = opcodeByte; header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  try { socket.write(Buffer.concat([header, payload])); } catch (_) {}
}

function relayAudioChunk(peer, chunk) {
  if (!peer.callId) return;
  const other = activeCalls.get(peer.callId);
  if (other && other.readyState === 1) {
    other.sendBinary(chunk);
  }
}

httpServer.on('upgrade', (req, socket, head) => upgradeToWS(req, socket));

// ─── Message Handler ──────────────────────────────────────────────────────────
function handleMessage(peer, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }

  switch (msg.type) {

    case 'register': {
      const id = String(msg.callId).trim();
      if (!id || !/^\d{6}$/.test(id)) {
        peer.send({ type: 'error', msg: 'Invalid Call ID.' });
        return;
      }
      if (users.has(id)) {
        peer.send({ type: 'taken' });
        return;
      }
      peer.callId = id;
      users.set(id, peer);
      peer.send({ type: 'registered', callId: id, online: users.size });
      console.log(`[+] ${id} online (${users.size} total)`);
      break;
    }

    case 'call': {
      const target = users.get(String(msg.to));
      if (!target) {
        peer.send({ type: 'call-error', msg: `${msg.to} is offline.` });
        return;
      }
      if (target.busy || peer.busy) {
        peer.send({ type: 'call-error', msg: 'Line busy.' });
        return;
      }
      target.send({ type: 'incoming-call', from: peer.callId });
      peer.send({ type: 'call-ringing', to: msg.to });
      break;
    }

    case 'accept': {
      const caller = users.get(String(msg.to));
      if (!caller) return;
      caller.busy = true;
      peer.busy   = true;
      // Register audio relay pair
      activeCalls.set(peer.callId, caller);
      activeCalls.set(caller.callId, peer);
      caller.send({ type: 'call-accepted', from: peer.callId });
      peer.send({ type: 'call-accepted', from: msg.to });
      console.log(`[CALL] ${caller.callId} ↔ ${peer.callId}`);
      break;
    }

    case 'reject': {
      const caller = users.get(String(msg.to));
      if (caller) caller.send({ type: 'call-rejected', from: peer.callId });
      break;
    }

    case 'hangup': {
      const other = activeCalls.get(peer.callId);
      if (other) {
        other.busy = false;
        other.send({ type: 'hangup', from: peer.callId });
        activeCalls.delete(other.callId);
      }
      activeCalls.delete(peer.callId);
      peer.busy = false;
      break;
    }

    case 'ping': {
      peer.send({ type: 'pong' });
      break;
    }
  }
}

function handleDisconnect(peer) {
  if (!peer.callId) return;

  // Notify and clean up call if active
  const other = activeCalls.get(peer.callId);
  if (other) {
    other.busy = false;
    other.send({ type: 'hangup', from: peer.callId });
    activeCalls.delete(other.callId);
  }
  activeCalls.delete(peer.callId);

  users.delete(peer.callId);
  peer.busy = false;
  console.log(`[-] ${peer.callId} offline (${users.size} total)`);
}

// ─── Boot ─────────────────────────────────────────────────────────────────────
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`\n>>> NetCall v5 running → http://localhost:${PORT}`);
  console.log('>>> WebSocket audio relay mode — no WebRTC, no TURN needed\n');

  // ── Keep-alive: prevent Render free tier from sleeping ────────────────────
  // Render sleeps after 15 min of no HTTP traffic. We self-ping every 9 min.
  // RENDER_EXTERNAL_URL is set automatically by Render (e.g. https://netcall-g883.onrender.com)
  const selfUrl = process.env.RENDER_EXTERNAL_URL
                  || process.env.PUBLIC_URL
                  || null;

  if (selfUrl) {
    const pinger = selfUrl.startsWith('https') ? require('https') : require('http');

    function ping() {
      const req = pinger.get(selfUrl + '/ping', (res) => {
        console.log(`[keep-alive] pinged ${selfUrl}/ping → ${res.statusCode}`);
        res.resume(); // drain response body to free socket
      });
      req.on('error', (err) => {
        console.log(`[keep-alive] ping failed: ${err.message}`);
      });
      req.setTimeout(10000, () => {
        req.destroy();
        console.log('[keep-alive] ping timed out');
      });
    }

    // First ping after 2 minutes to confirm server is up
    setTimeout(ping, 2 * 60 * 1000);
    // Then every 9 minutes (safely under Render's 15-min sleep threshold)
    setInterval(ping, 9 * 60 * 1000);

    console.log(`>>> Keep-alive: self-ping every 9 min → ${selfUrl}`);
  } else {
    console.log('>>> Keep-alive: set RENDER_EXTERNAL_URL env var to enable self-ping');
  }
});
