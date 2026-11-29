// server.js — NetCall signaling server, bulletproof WebSocket
const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const https  = require('https');
const PORT   = process.env.PORT || 3000;

const rooms = new Map(); // roomId → { caller, callee }

// ── WebSocket handshake ───────────────────────────────────────
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function upgradeWS(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const peer = { socket, roomId: null, role: null, alive: true };

  // ── Write a WS text frame ─────────────────────────────────
  peer.send = (obj) => {
    if (!peer.alive || socket.destroyed) return;
    const payload = Buffer.from(JSON.stringify(obj));
    const len = payload.length;
    let header;
    if (len < 126)        { header = Buffer.from([0x81, len]); }
    else if (len < 65536) { header = Buffer.alloc(4); header[0]=0x81; header[1]=126; header.writeUInt16BE(len, 2); }
    else                  { header = Buffer.alloc(10); header[0]=0x81; header[1]=127; header.writeBigUInt64BE(BigInt(len), 2); }
    try { socket.write(Buffer.concat([header, payload])); } catch (_) {}
  };

  // ── Keepalive ping every 25s (Render proxy timeout is 55s) ─
  const pingInterval = setInterval(() => {
    if (!peer.alive || socket.destroyed) { clearInterval(pingInterval); return; }
    try { socket.write(Buffer.from([0x89, 0x00])); } catch (_) {}
  }, 25000);

  // ── Frame parser ─────────────────────────────────────────
  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin    = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let   plen   = buf[1] & 0x7f;
      let   offset = 2;

      if (opcode === 0x8) { peer.alive = false; clearInterval(pingInterval); socket.end(); return; } // close
      if (opcode === 0x9) { // ping → pong
        try { socket.write(Buffer.from([0x8a, 0x00])); } catch (_) {}
        buf = buf.slice(2); continue;
      }
      if (opcode === 0xa) { buf = buf.slice(2); continue; } // pong

      if (plen === 126) {
        if (buf.length < 4) return;
        plen = buf.readUInt16BE(2); offset = 4;
      } else if (plen === 127) {
        if (buf.length < 10) return;
        plen = Number(buf.readBigUInt64BE(2)); offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + plen) return;

      const mask    = masked ? buf.slice(offset, offset + 4) : null;
      offset += maskLen;
      const rawData = buf.slice(offset, offset + plen);
      const payload = Buffer.alloc(plen);
      if (masked && mask) for (let i = 0; i < plen; i++) payload[i] = rawData[i] ^ mask[i % 4];
      else rawData.copy(payload);
      buf = buf.slice(offset + plen);

      if (opcode === 0x1) {
        try { handleMessage(peer, JSON.parse(payload.toString())); } catch (_) {}
      }
    }
  });

  socket.on('close', () => { peer.alive = false; clearInterval(pingInterval); handleDisconnect(peer); });
  socket.on('error', () => { peer.alive = false; clearInterval(pingInterval); handleDisconnect(peer); });
}

// ── Message handler ───────────────────────────────────────────
function handleMessage(peer, msg) {
  switch (msg.type) {

    case 'create': {
      // Caller creates a room
      const id = crypto.randomBytes(4).toString('hex').toUpperCase();
      peer.roomId = id;
      peer.role   = 'caller';
      rooms.set(id, { caller: peer, callee: null });
      peer.send({ type: 'created', roomId: id });
      console.log(`[+] Room ${id} created`);
      break;
    }

    case 'join': {
      // Callee joins an existing room
      const room = rooms.get(msg.roomId);
      if (!room)          { peer.send({ type: 'error', msg: 'Room not found or expired.' }); return; }
      if (room.callee)    { peer.send({ type: 'error', msg: 'Room already full.' }); return; }
      if (!room.caller.alive) { peer.send({ type: 'error', msg: 'Caller disconnected.' }); return; }

      room.callee  = peer;
      peer.roomId  = msg.roomId;
      peer.role    = 'callee';

      // Tell callee to wait for offer
      peer.send({ type: 'ready', initiator: false });
      // Tell caller to create offer
      room.caller.send({ type: 'ready', initiator: true });
      console.log(`[+] Callee joined room ${msg.roomId}`);
      break;
    }

    case 'signal': {
      const room   = rooms.get(peer.roomId);
      if (!room) return;
      const target = peer.role === 'caller' ? room.callee : room.caller;
      if (target && target.alive) {
        target.send({ type: 'signal', data: msg.data });
      }
      break;
    }

    case 'hangup': {
      const room   = rooms.get(peer.roomId);
      if (!room) return;
      const target = peer.role === 'caller' ? room.callee : room.caller;
      if (target && target.alive) target.send({ type: 'hangup' });
      rooms.delete(peer.roomId);
      break;
    }
  }
}

function handleDisconnect(peer) {
  if (!peer.roomId) return;
  const room = rooms.get(peer.roomId);
  if (!room) return;
  const other = peer.role === 'caller' ? room.callee : room.caller;
  if (other && other.alive) other.send({ type: 'hangup' });
  rooms.delete(peer.roomId);
  console.log(`[-] Room ${peer.roomId} closed`);
}

// ── Free SMS via TextBelt ─────────────────────────────────────
function sendSMS(phone, link) {
  return new Promise(resolve => {
    const body = JSON.stringify({
      phone: `+91${phone}`,
      message: `Incoming call! Tap to answer (open in browser): ${link}`,
      key: 'textbelt',
    });
    const req = https.request({
      hostname: 'textbelt.com', path: '/text', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve({ success: false }); } });
    });
    req.on('error', () => resolve({ success: false }));
    req.write(body); req.end();
  });
}

// ── Static file server ────────────────────────────────────────
const MIME = {
  '.html': 'text/html;charset=utf-8',
  '.css':  'text/css;charset=utf-8',
  '.js':   'application/javascript;charset=utf-8',
};

function readBody(req) {
  return new Promise(r => {
    let b = ''; req.on('data', c => b += c);
    req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } });
  });
}

function sendJSON(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(b);
}

const server = http.createServer(async (req, res) => {
  const url      = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
    return res.end();
  }

  // ── POST /api/ring ────────────────────────────────────────
  if (pathname === '/api/ring' && req.method === 'POST') {
    const body  = await readBody(req);
    const phone = (body.phone || '').replace(/\D/g, '');
    const roomId = (body.roomId || '').trim();

    if (!/^[6-9]\d{9}$/.test(phone))   return sendJSON(res, 400, { error: 'Invalid number' });
    if (!roomId || !rooms.has(roomId))  return sendJSON(res, 400, { error: 'Room not found' });

    const proto  = req.headers['x-forwarded-proto'] || 'http';
    const host   = req.headers['x-forwarded-host'] || req.headers.host;
    const link   = `${proto}://${host}/answer.html?room=${roomId}`;

    const sms    = await sendSMS(phone, link);
    return sendJSON(res, 200, { smsSent: sms.success, link, roomId });
  }

  // ── Static files ─────────────────────────────────────────
  let p    = pathname === '/' ? '/index.html' : pathname;
  const fp = path.normalize(path.join(__dirname, 'public', p));
  const pb = path.normalize(path.join(__dirname, 'public'));
  if (!fp.startsWith(pb)) { res.writeHead(403); return res.end(); }

  fs.stat(fp, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(fp).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(fp).pipe(res);
  });
});

server.on('upgrade', (req, socket) => upgradeWS(req, socket));
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n>>> NetCall running → http://localhost:${PORT}\n`);
});
