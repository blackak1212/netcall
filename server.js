// server.js — NetCall India v4
// P2P WebRTC calling + SMS link delivery
// When you "call" a number → they get SMS with a join link
// They tap it → call connects in their browser
// Zero PSTN cost. Zero third-party paid services.

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const https  = require('https');

const PORT = process.env.PORT || 3000;

// ─── Active call rooms ─────────────────────────────────────────
// roomId → { caller: ws, callee: ws|null, to: phone, created: Date }
const rooms = new Map();

// ─── WebSocket (RFC 6455 from scratch) ────────────────────────
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function upgradeWS(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(['HTTP/1.1 101 Switching Protocols','Upgrade: websocket','Connection: Upgrade',`Sec-WebSocket-Accept: ${accept}`,'\r\n'].join('\r\n'));

  const peer = { socket, roomId: null, role: null, readyState: 1 };
  peer.send = (obj) => {
    if (peer.readyState !== 1 || socket.destroyed) return;
    const buf = Buffer.from(JSON.stringify(obj));
    const len = buf.length;
    let hdr;
    if (len < 126)       { hdr = Buffer.from([0x81, len]); }
    else if (len < 65536){ hdr = Buffer.alloc(4); hdr[0]=0x81; hdr[1]=126; hdr.writeUInt16BE(len,2); }
    else                 { hdr = Buffer.alloc(10); hdr[0]=0x81; hdr[1]=127; hdr.writeBigUInt64BE(BigInt(len),2); }
    try { socket.write(Buffer.concat([hdr, buf])); } catch(_){}
  };

  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const op = buf[0] & 0x0f;
      if (op === 0x8) { peer.readyState = 3; socket.end(); return; }
      const masked = !!(buf[1] & 0x80);
      let pLen = buf[1] & 0x7f, off = 2;
      if (pLen === 126) { if (buf.length < 4) return; pLen = buf.readUInt16BE(2); off = 4; }
      else if (pLen === 127) { if (buf.length < 10) return; pLen = Number(buf.readBigUInt64BE(2)); off = 10; }
      const msk = masked ? 4 : 0;
      if (buf.length < off + msk + pLen) return;
      const mask = masked ? buf.slice(off, off+4) : null; off += msk;
      const raw  = buf.slice(off, off+pLen);
      const data = Buffer.alloc(pLen);
      if (masked && mask) for (let i=0;i<pLen;i++) data[i]=raw[i]^mask[i%4]; else raw.copy(data);
      buf = buf.slice(off+pLen);
      if (op === 0x1) handleMsg(peer, data.toString());
    }
  });
  socket.on('close', () => { peer.readyState = 3; handleLeave(peer); });
  socket.on('error', () => { peer.readyState = 3; handleLeave(peer); });
}

function handleMsg(peer, raw) {
  let msg; try { msg = JSON.parse(raw); } catch { return; }

  switch (msg.type) {

    case 'caller-join': {
      // Caller creates a room and waits for callee
      const roomId = crypto.randomBytes(4).toString('hex').toUpperCase();
      peer.roomId = roomId;
      peer.role   = 'caller';
      rooms.set(roomId, { caller: peer, callee: null, to: msg.to, created: Date.now() });
      peer.send({ type: 'room-created', roomId });
      console.log(`[+] Room ${roomId} created for call to ${msg.to}`);
      break;
    }

    case 'callee-join': {
      // Callee tapped the SMS link, joins room
      const roomId = msg.roomId;
      const room   = rooms.get(roomId);
      if (!room) { peer.send({ type: 'error', msg: 'Call link expired or invalid.' }); return; }
      room.callee  = peer;
      peer.roomId  = roomId;
      peer.role    = 'callee';
      // Notify both sides to start WebRTC
      room.caller.send({ type: 'callee-joined' });
      peer.send({ type: 'start-webrtc', initiator: false });
      room.caller.send({ type: 'start-webrtc', initiator: true });
      console.log(`[+] Callee joined room ${roomId}`);
      break;
    }

    case 'signal': {
      const room = rooms.get(peer.roomId);
      if (!room) return;
      const target = peer.role === 'caller' ? room.callee : room.caller;
      if (target) target.send({ type: 'signal', signal: msg.signal });
      break;
    }

    case 'hangup': {
      const room = rooms.get(peer.roomId);
      if (!room) return;
      const other = peer.role === 'caller' ? room.callee : room.caller;
      if (other) other.send({ type: 'hangup' });
      rooms.delete(peer.roomId);
      break;
    }
  }
}

function handleLeave(peer) {
  if (!peer.roomId) return;
  const room = rooms.get(peer.roomId);
  if (!room) return;
  const other = peer.role === 'caller' ? room.callee : room.caller;
  if (other) other.send({ type: 'hangup' });
  rooms.delete(peer.roomId);
}

// ─── Send SMS via TextBelt (free, 1/day, no signup) ───────────
// Falls back to just showing the link if SMS fails
function sendSMS(phone, link, roomId) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      phone:  `+91${phone}`,
      message: `Incoming call! Tap to answer: ${link}`,
      key:    'textbelt',  // 'textbelt' = free tier (1 SMS/day)
    });

    const req = https.request({
      hostname: 'textbelt.com',
      path:     '/text',
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const r = JSON.parse(data);
          console.log(`[SMS] ${phone}: ${r.success ? 'sent' : 'failed - ' + r.error}`);
          resolve(r);
        } catch { resolve({ success: false }); }
      });
    });

    req.on('error', () => resolve({ success: false }));
    req.write(body);
    req.end();
  });
}

// ─── HTTP + API ────────────────────────────────────────────────
const MIME = { '.html':'text/html;charset=utf-8','.css':'text/css;charset=utf-8','.js':'application/javascript;charset=utf-8' };

function readBody(req) {
  return new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{r(JSON.parse(b||'{}'));}catch{r({});} }); });
}

function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, {'Content-Type':'application/json','Access-Control-Allow-Origin':'*'});
  res.end(b);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;

  if (req.method === 'OPTIONS') {
    res.writeHead(204,{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*'});
    return res.end();
  }

  // ── POST /api/ring — caller "dials", server SMSes the link ──
  if (pathname === '/api/ring' && req.method === 'POST') {
    const body  = await readBody(req);
    const phone = (body.phone || '').replace(/\D/g,'');
    const roomId = body.roomId;

    if (!/^[6-9]\d{9}$/.test(phone)) {
      return json(res, 400, { error: 'Invalid Indian mobile number' });
    }

    if (!roomId || !rooms.has(roomId)) {
      return json(res, 400, { error: 'Room not found — create room first via WebSocket' });
    }

    // Build the join link
    const baseUrl = process.env.PUBLIC_URL ||
      `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`;
    const link = `${baseUrl}/answer.html?room=${roomId}`;

    // SMS it
    const smsResult = await sendSMS(phone, link, roomId);

    return json(res, 200, {
      success: true,
      smsSent: smsResult.success,
      link,         // Always return the link so caller can share manually if SMS fails
      roomId,
      note: smsResult.success
        ? 'SMS sent — they will receive a tap-to-answer link'
        : 'SMS free quota used. Share this link manually: ' + link
    });
  }

  // ── Serve static ──────────────────────────────────────────
  let p = pathname === '/' ? '/index.html' : pathname;
  const full = path.normalize(path.join(__dirname,'public',p));
  const pub  = path.normalize(path.join(__dirname,'public'));
  if (!full.startsWith(pub)) { res.writeHead(403); return res.end('Forbidden'); }

  fs.stat(full, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200,{'Content-Type': MIME[ext]||'application/octet-stream'});
    fs.createReadStream(full).pipe(res);
  });
});

server.on('upgrade', (req, socket) => upgradeWS(req, socket));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n>>> NetCall India v4 → http://localhost:${PORT}`);
  console.log('>>> Zero cost. Zero third-party services. Pure Node.js.\n');
});
