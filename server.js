// server.js — NetCall Signaling Server
// Pure Node.js, zero dependencies.
// RFC-6455 WebSocket from scratch using built-in 'crypto' module.
// Handles: user registration, call routing, ICE/SDP signaling relay.

const http = require('http');
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;

// ─── State ────────────────────────────────────────────────────────────────────
// callId (6-digit string) → { ws, callId, busy: bool }
const users = new Map();

// ─── Static File Server ───────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.ico':  'image/x-icon',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
};

const httpServer = http.createServer((req, res) => {
  let urlPath = new URL(req.url, `http://localhost`).pathname;
  if (urlPath === '/') urlPath = '/index.html';

  const filePath = path.normalize(path.join(__dirname, 'public', urlPath));
  const pubRoot  = path.normalize(path.join(__dirname, 'public'));

  if (!filePath.startsWith(pubRoot)) {
    res.writeHead(403); res.end(); return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
});

// ─── WebSocket Server (RFC 6455 — no dependencies) ───────────────────────────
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

  peer.send = (obj) => {
    if (peer.readyState !== 1 || socket.destroyed) return;
    const buf = Buffer.from(JSON.stringify(obj));
    const len = buf.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x81, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81; header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81; header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try { socket.write(Buffer.concat([header, buf])); } catch (_) {}
  };

  let buf = Buffer.alloc(0);

  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);

    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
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
      if (masked && mask) for (let i = 0; i < pLen; i++) payload[i] ^= mask[i % 4];

      buf = buf.slice(offset + pLen);
      if (opcode === 0x1) handleMessage(peer, payload.toString());
    }
  });

  socket.on('close', ()  => handleDisconnect(peer));
  socket.on('error', ()  => { peer.readyState = 3; handleDisconnect(peer); });
}

httpServer.on('upgrade', (req, socket, head) => upgradeToWS(req, socket));

// ─── Message Handler ──────────────────────────────────────────────────────────
function handleMessage(peer, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }

  switch (msg.type) {

    // Client claims a 6-digit Call ID
    case 'register': {
      const id = String(msg.callId).trim();
      if (!id || !/^\d{6}$/.test(id)) {
        peer.send({ type: 'error', msg: 'Invalid Call ID format. Must be 6 digits.' });
        return;
      }
      if (users.has(id)) {
        peer.send({ type: 'taken', msg: 'ID already in use. Try another.' });
        return;
      }
      peer.callId = id;
      users.set(id, peer);
      peer.send({ type: 'registered', callId: id, online: users.size });
      console.log(`[+] ${id} online (total: ${users.size})`);
      break;
    }

    // Caller initiates a call to a target ID
    case 'call': {
      const target = users.get(String(msg.to));
      if (!target) {
        peer.send({ type: 'call-error', msg: `${msg.to} is offline or doesn't exist.` });
        return;
      }
      if (target.busy || peer.busy) {
        peer.send({ type: 'call-error', msg: 'Line is busy.' });
        return;
      }
      target.send({ type: 'incoming-call', from: peer.callId });
      peer.send({ type: 'call-ringing', to: msg.to });
      break;
    }

    // Target accepts the call → trigger WebRTC handshake
    // Server assigns initiator role: CALLER (msg.to) creates the SDP offer
    case 'accept': {
      const caller = users.get(String(msg.to));
      if (!caller) return;
      caller.busy = true;
      peer.busy   = true;
      caller.send({ type: 'call-accepted', from: peer.callId, initiator: true });
      peer.send({ type: 'call-accepted', from: msg.to, initiator: false });
      break;
    }

    // Keep-alive ping from client (prevents Render sleep)
    case 'ping': {
      peer.send({ type: 'pong' });
      break;
    }

    // Target rejects
    case 'reject': {
      const caller = users.get(String(msg.to));
      if (!caller) return;
      caller.send({ type: 'call-rejected', from: peer.callId });
      break;
    }

    // WebRTC signal relay (SDP offer/answer, ICE candidates)
    case 'signal': {
      const target = users.get(String(msg.to));
      if (target) target.send({ type: 'signal', from: peer.callId, signal: msg.signal });
      break;
    }

    // Hang up
    case 'hangup': {
      const other = users.get(String(msg.to));
      if (other) {
        other.busy = false;
        other.send({ type: 'hangup', from: peer.callId });
      }
      peer.busy = false;
      break;
    }
  }
}

function handleDisconnect(peer) {
  if (peer.callId) {
    users.delete(peer.callId);
    console.log(`[-] ${peer.callId} offline (total: ${users.size})`);
  }
}

// ─── Boot ─────────────────────────────────────────────────────────────────────
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`\n>>> NetCall Server running → http://localhost:${PORT}`);
  console.log('>>> Zero dependencies. Zero cost. Pure Node.js.\n');

  // Self-ping every 14 minutes to prevent Render free tier from sleeping
  // Render spins down after 15 min of no HTTP traffic
  if (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL) {
    const selfUrl = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL;
    setInterval(() => {
      const http_ = selfUrl.startsWith('https') ? require('https') : require('http');
      http_.get(selfUrl, (res) => {
        console.log(`[keep-alive] self-ping → ${res.statusCode}`);
      }).on('error', (e) => {
        console.log('[keep-alive] ping failed:', e.message);
      });
    }, 14 * 60 * 1000); // every 14 minutes
    console.log(`>>> Keep-alive self-ping enabled → ${selfUrl}`);
  }
});
