// server.js — NetCall India Backend
// Generates Plivo browser tokens + handles outbound calls
// Deploy on Render (free) — no Asterisk, no VPS needed

const http = require('http');
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── Load .env ──────────────────────────────────────────────────
function loadEnv() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  fs.readFileSync(p, 'utf-8').split('\n').forEach(line => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const eq = t.indexOf('=');
    if (eq < 0) return;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();
    if (!process.env[k]) process.env[k] = v;
  });
}
loadEnv();

const PLIVO_AUTH_ID    = process.env.PLIVO_AUTH_ID    || '';
const PLIVO_AUTH_TOKEN = process.env.PLIVO_AUTH_TOKEN || '';
const PLIVO_NUMBER     = process.env.PLIVO_NUMBER     || '';
const SPOOF_CALLERID   = process.env.SPOOF_CALLERID   || PLIVO_NUMBER;
const PORT             = process.env.PORT             || 3000;

// ── MIME types ─────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.json': 'application/json',
};

// ── Helpers ────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

// ── Plivo JWT token for browser SDK ───────────────────────────
// Plivo Access Token spec:
// Header: { alg: "HS256", typ: "JWT" }
// Payload: { jti, iss, sub, nbf, exp, grants: { voice: { ... } } }
function base64url(buf) {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function generatePlivoToken(username) {
  if (!PLIVO_AUTH_ID || !PLIVO_AUTH_TOKEN) {
    return null;
  }
  const header  = base64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const now     = Math.floor(Date.now() / 1000);
  const payload = base64url(Buffer.from(JSON.stringify({
    jti:    `${PLIVO_AUTH_ID}-${Date.now()}`,
    iss:    PLIVO_AUTH_ID,
    sub:    username,
    nbf:    now,
    exp:    now + 3600,
    grants: {
      voice: {
        outgoing_allow: true,
        app: null,
      }
    }
  })));

  const sig = base64url(
    crypto.createHmac('sha256', PLIVO_AUTH_TOKEN)
          .update(`${header}.${payload}`)
          .digest()
  );

  return `${header}.${payload}.${sig}`;
}

// ── Plivo outbound call via REST API ──────────────────────────
async function plivoCall(to, from) {
  const url = `https://api.plivo.com/v1/Account/${PLIVO_AUTH_ID}/Call/`;
  const body = JSON.stringify({
    to:         `+91${to}`,
    from:       from || PLIVO_NUMBER,
    answer_url: `https://netcall-g883.onrender.com/api/twiml`,
    answer_method: 'GET',
    caller_name: '',
  });

  const auth = Buffer.from(`${PLIVO_AUTH_ID}:${PLIVO_AUTH_TOKEN}`).toString('base64');

  return new Promise((resolve, reject) => {
    const { request } = require('https');
    const u = new URL(url);
    const req = request({
      hostname: u.hostname,
      path:     u.pathname,
      method:   'POST',
      headers:  {
        'Authorization': `Basic ${auth}`,
        'Content-Type':  'application/json',
        'Content-Length': Buffer.byteLength(body),
      }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, data }); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── HTTP Server ────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url    = new URL(req.url, `http://localhost`);
  const method = req.method.toUpperCase();

  // CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
    return res.end();
  }

  // ── API: Get browser token ─────────────────────────────────
  if (url.pathname === '/api/token' && method === 'GET') {
    const username = 'caller_' + crypto.randomBytes(4).toString('hex');
    const token    = generatePlivoToken(username);
    if (!token) {
      return sendJSON(res, 503, { error: 'Plivo credentials not configured' });
    }
    return sendJSON(res, 200, { token, username });
  }

  // ── API: Make outbound call ────────────────────────────────
  if (url.pathname === '/api/call' && method === 'POST') {
    const body = await readBody(req);
    const to   = (body.to || '').replace(/\D/g, '');

    if (!/^[6-9]\d{9}$/.test(to)) {
      return sendJSON(res, 400, { error: 'Invalid Indian mobile number' });
    }

    // Use SPOOF_CALLERID if set, else Plivo number
    const from = SPOOF_CALLERID || PLIVO_NUMBER;

    try {
      const result = await plivoCall(to, from);
      return sendJSON(res, result.status === 201 ? 200 : result.status, result.data);
    } catch (err) {
      return sendJSON(res, 500, { error: err.message });
    }
  }

  // ── API: Call status ───────────────────────────────────────
  if (url.pathname.startsWith('/api/status/') && method === 'GET') {
    const uuid = url.pathname.split('/').pop();
    const auth = Buffer.from(`${PLIVO_AUTH_ID}:${PLIVO_AUTH_TOKEN}`).toString('base64');
    const { request } = require('https');

    return new Promise((resolve) => {
      const r = request({
        hostname: 'api.plivo.com',
        path:     `/v1/Account/${PLIVO_AUTH_ID}/Call/${uuid}/`,
        method:   'GET',
        headers:  { 'Authorization': `Basic ${auth}` }
      }, apiRes => {
        let data = '';
        apiRes.on('data', c => data += c);
        apiRes.on('end', () => {
          try { sendJSON(res, apiRes.statusCode, JSON.parse(data)); }
          catch { sendJSON(res, 500, { error: 'parse error' }); }
          resolve();
        });
      });
      r.on('error', () => { sendJSON(res, 500, { error: 'API unreachable' }); resolve(); });
      r.end();
    });
  }

  // ── API: Hangup ────────────────────────────────────────────
  if (url.pathname.startsWith('/api/hangup/') && method === 'POST') {
    const uuid = url.pathname.split('/').pop();
    const auth = Buffer.from(`${PLIVO_AUTH_ID}:${PLIVO_AUTH_TOKEN}`).toString('base64');
    const { request } = require('https');

    return new Promise((resolve) => {
      const r = request({
        hostname: 'api.plivo.com',
        path:     `/v1/Account/${PLIVO_AUTH_ID}/Call/${uuid}/`,
        method:   'DELETE',
        headers:  { 'Authorization': `Basic ${auth}` }
      }, apiRes => {
        sendJSON(res, 200, { ok: true, status: apiRes.statusCode });
        resolve();
      });
      r.on('error', () => { sendJSON(res, 500, { error: 'API unreachable' }); resolve(); });
      r.end();
    });
  }

  // ── TwiML-style XML for Plivo answer_url ──────────────────
  if (url.pathname === '/api/twiml' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/xml' });
    return res.end(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak language="en-IN">Connecting your call.</Speak>
</Response>`);
  }

  // ── Health check ──────────────────────────────────────────
  if (url.pathname === '/api/health') {
    return sendJSON(res, 200, {
      status: 'ok',
      configured: !!(PLIVO_AUTH_ID && PLIVO_AUTH_TOKEN && PLIVO_NUMBER)
    });
  }

  // ── Static files ──────────────────────────────────────────
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  const full   = path.normalize(path.join(__dirname, 'public', filePath));
  const pub    = path.normalize(path.join(__dirname, 'public'));

  if (!full.startsWith(pub)) {
    res.writeHead(403); return res.end('Forbidden');
  }

  fs.stat(full, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404); return res.end('Not found');
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n>>> NetCall India running → http://localhost:${PORT}`);
  console.log(`>>> Configured: ${!!(PLIVO_AUTH_ID && PLIVO_AUTH_TOKEN && PLIVO_NUMBER) ? '✓ YES' : '✗ Set env vars in Render dashboard'}\n`);
});
