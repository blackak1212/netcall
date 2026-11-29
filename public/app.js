// app.js — NetCall v5 — WebSocket Audio Relay (no WebRTC, no TURN)
// Audio path: Mic → MediaRecorder → WebSocket → Server → WebSocket → MediaSource → Speaker
// Works on any network: WiFi, 4G, behind NAT, behind firewall — zero TURN needed.

// ─── State ────────────────────────────────────────────────────────────────────
let ws              = null;
let myId            = null;
let peerInCall      = null;
let recorder        = null;    // MediaRecorder for local mic
let audioCtx        = null;    // Web Audio context for playback
let nextPlayAt      = 0;       // scheduled playback time
let webmHeader      = null;    // first chunk from sender (codec init segment)
let callTimerIv     = null;
let callSeconds     = 0;
let isMuted         = false;
let ringtoneCtx     = null;
let ringtoneIv      = null;
let ringTimeout     = null;
let keepAliveIv     = null;
let localStream     = null;

// Best supported recording format for this browser
function getRecordingMime() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg',
    'audio/mp4',
    ''
  ];
  return candidates.find(t => !t || MediaRecorder.isTypeSupported(t)) || '';
}

// ─── DOM ─────────────────────────────────────────────────────────────────────
const screens = {
  register: document.getElementById('screenRegister'),
  dialer:   document.getElementById('screenDialer'),
  call:     document.getElementById('screenCall'),
  incoming: document.getElementById('screenIncoming'),
};
function showScreen(name) {
  Object.entries(screens).forEach(([k, el]) => el.classList.toggle('active', k === name));
}

const myIdDisplay   = document.getElementById('myIdDisplay');
const myIdBadge     = document.getElementById('myIdBadge');
const regStatus     = document.getElementById('regStatus');
const btnRandomId   = document.getElementById('btnRandomId');
const btnGoOnline   = document.getElementById('btnGoOnline');
const dialInput     = document.getElementById('dialInput');
const dialNumber    = document.getElementById('dialNumber');
const btnCall       = document.getElementById('btnCall');
const clearKey      = document.getElementById('clearKey');
const callPeerId    = document.getElementById('callPeerId');
const callStatusTxt = document.getElementById('callStatusTxt');
const callTimerTxt  = document.getElementById('callTimerTxt');
const btnHangup     = document.getElementById('btnHangup');
const btnMute       = document.getElementById('btnMute');
const incCallerId   = document.getElementById('incCallerId');
const btnAccept     = document.getElementById('btnAccept');
const btnReject     = document.getElementById('btnReject');

// ─── ID ───────────────────────────────────────────────────────────────────────
function newId() { return String(Math.floor(100000 + Math.random() * 900000)); }

let pendingId = newId();
myIdDisplay.innerText = pendingId;
btnRandomId.addEventListener('click', () => {
  pendingId = newId();
  myIdDisplay.innerText = pendingId;
});

// ─── Connect to signaling server ──────────────────────────────────────────────
btnGoOnline.addEventListener('click', () => {
  btnGoOnline.disabled = true;
  regStatus.innerText = 'Connecting...';
  connectWS(pendingId);
});

function connectWS(id) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.binaryType = 'arraybuffer'; // receive audio chunks as ArrayBuffer

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'register', callId: id }));
    keepAliveIv = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'ping' }));
    }, 10 * 60 * 1000);
  };

  ws.onmessage = (evt) => {
    if (evt.data instanceof ArrayBuffer) {
      // Binary → audio chunk from remote peer
      handleAudioChunk(evt.data);
      return;
    }
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    handleMsg(msg);
  };

  ws.onerror = () => {
    regStatus.innerText = '❌ Connection failed. Retrying...';
    btnGoOnline.disabled = false;
  };

  ws.onclose = () => {
    clearInterval(keepAliveIv);
    if (myId) {
      regStatus.innerText = '⚠️ Reconnecting...';
      setTimeout(() => connectWS(myId), 3000);
    }
  };
}

// ─── Signaling messages ───────────────────────────────────────────────────────
function handleMsg(msg) {
  switch (msg.type) {
    case 'registered':
      myId = msg.callId;
      myIdBadge.innerText = myId;
      regStatus.innerText = '✅ Online';
      showScreen('dialer');
      break;

    case 'taken':
      regStatus.innerText = '⚠️ ID taken — trying new one...';
      btnGoOnline.disabled = false;
      pendingId = newId();
      myIdDisplay.innerText = pendingId;
      break;

    case 'call-ringing':
      setStatus('Ringing... 📳', 'ringing');
      startRingTimeout();
      break;

    case 'call-error':
      showToast(msg.msg);
      cleanupCall();
      showScreen('dialer');
      break;

    case 'incoming-call':
      peerInCall = msg.from;
      incCallerId.innerText = msg.from;
      showScreen('incoming');
      startRingtone();
      break;

    case 'call-accepted':
      stopRingTimeout();
      stopRingtone();
      peerInCall = msg.from;
      callPeerId.innerText = peerInCall;
      callTimerTxt.style.display = 'none';
      showScreen('call');
      setStatus('Connecting audio...', '');
      startAudioCall();
      break;

    case 'hangup':
      setStatus('Call ended', '');
      stopCall();
      setTimeout(() => { cleanupCall(); showScreen('dialer'); }, 1200);
      break;

    case 'call-rejected':
      showToast('Call rejected');
      cleanupCall();
      showScreen('dialer');
      break;

    case 'pong': break;
  }
}

// ─── Outgoing call ────────────────────────────────────────────────────────────
btnCall.addEventListener('click', () => {
  const target = dialInput.value.trim();
  if (!/^\d{6}$/.test(target)) { showToast('Enter a valid 6-digit ID'); return; }
  if (target === myId)          { showToast("That's your own ID!"); return; }
  peerInCall = target;
  callPeerId.innerText = target;
  callTimerTxt.style.display = 'none';
  setStatus('Calling...', 'ringing');
  showScreen('call');
  wsSend({ type: 'call', to: target });
});

btnAccept.addEventListener('click', () => {
  stopRingtone();
  wsSend({ type: 'accept', to: peerInCall });
});

btnReject.addEventListener('click', () => {
  stopRingtone();
  wsSend({ type: 'reject', to: peerInCall });
  peerInCall = null;
  showScreen('dialer');
});

btnHangup.addEventListener('click', () => {
  if (peerInCall) wsSend({ type: 'hangup', to: peerInCall });
  stopCall();
  cleanupCall();
  showScreen('dialer');
});

btnMute.addEventListener('click', () => {
  if (!localStream) return;
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach(t => t.enabled = !isMuted);
  if (recorder) {
    if (isMuted) { try { recorder.pause(); } catch (_) {} }
    else         { try { recorder.resume(); } catch (_) {} }
  }
  btnMute.innerText = isMuted ? '🔇' : '🎤';
  btnMute.classList.toggle('muted', isMuted);
});

// ─── Audio Call — WebSocket Relay ────────────────────────────────────────────
async function startAudioCall() {
  // Mic access
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: 48000
      },
      video: false
    });
  } catch (err) {
    showToast('Microphone denied — cannot start call');
    if (peerInCall) wsSend({ type: 'hangup', to: peerInCall });
    cleanupCall();
    showScreen('dialer');
    return;
  }

  // Playback setup
  audioCtx    = new AudioContext({ sampleRate: 48000 });
  nextPlayAt  = audioCtx.currentTime + 0.3; // 300ms initial buffer
  webmHeader  = null;

  // Recording → send to server
  const mimeType = getRecordingMime();
  const opts = mimeType
    ? { mimeType, audioBitsPerSecond: 32000 }
    : { audioBitsPerSecond: 32000 };

  recorder = new MediaRecorder(localStream, opts);

  let isFirstChunk = true;
  recorder.ondataavailable = async (e) => {
    if (e.data.size === 0) return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const buf = await e.data.arrayBuffer();
      ws.send(buf);
      if (isFirstChunk) {
        // The first chunk contains the codec init segment
        // We also duplicate it so the receiver knows the header
        isFirstChunk = false;
      }
    }
  };

  recorder.onerror = (e) => console.error('[Recorder error]', e);
  recorder.start(80); // 80ms chunks → ~12 chunks/sec, good latency

  setStatus('Connected ✓', 'connected');
  callTimerTxt.style.display = 'block';
  startTimer();
}

// ─── Receive and play audio chunks ────────────────────────────────────────────
let chunkCount = 0;

async function handleAudioChunk(arrayBuffer) {
  if (!audioCtx) return;
  chunkCount++;

  // Resume audio context if suspended (browser autoplay policy)
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }

  // We use the first received chunk as the WebM header for subsequent decoding
  if (!webmHeader) {
    webmHeader = arrayBuffer;
    // Also try to play the first chunk directly
  }

  // Combine header + current chunk to make it independently decodable
  let decodeBuf;
  if (webmHeader && arrayBuffer !== webmHeader) {
    const combined = new Uint8Array(webmHeader.byteLength + arrayBuffer.byteLength);
    combined.set(new Uint8Array(webmHeader), 0);
    combined.set(new Uint8Array(arrayBuffer), webmHeader.byteLength);
    decodeBuf = combined.buffer;
  } else {
    decodeBuf = arrayBuffer.slice(0);
  }

  try {
    const decoded = await audioCtx.decodeAudioData(decodeBuf);
    const src = audioCtx.createBufferSource();
    src.buffer = decoded;
    src.connect(audioCtx.destination);

    // Schedule sequential playback with minimal gap
    const now = audioCtx.currentTime;
    if (nextPlayAt < now) nextPlayAt = now + 0.05; // reset if fallen behind
    src.start(nextPlayAt);
    nextPlayAt += decoded.duration;
  } catch (err) {
    // Chunk couldn't be decoded — might be a mid-stream continuation segment
    // Try playing raw without the header prefix
    if (chunkCount > 2) {
      try {
        const decoded = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
        const src = audioCtx.createBufferSource();
        src.buffer = decoded;
        src.connect(audioCtx.destination);
        const now = audioCtx.currentTime;
        if (nextPlayAt < now) nextPlayAt = now + 0.05;
        src.start(nextPlayAt);
        nextPlayAt += decoded.duration;
      } catch (_) {
        // Silently skip undecodable chunks
      }
    }
  }
}

// ─── Stop audio ───────────────────────────────────────────────────────────────
function stopCall() {
  if (recorder) {
    try { recorder.stop(); } catch (_) {}
    recorder = null;
  }
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }
  if (audioCtx) {
    try { audioCtx.close(); } catch (_) {}
    audioCtx = null;
  }
  stopTimer();
}

function cleanupCall() {
  stopCall();
  peerInCall  = null;
  webmHeader  = null;
  chunkCount  = 0;
  nextPlayAt  = 0;
  isMuted     = false;
  btnMute.innerText = '🎤';
  btnMute.classList.remove('muted');
  stopRingTimeout();
  stopRingtone();
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN)
    ws.send(JSON.stringify(obj));
}

function setStatus(text, cls) {
  callStatusTxt.innerText = text;
  callStatusTxt.className = 'call-status-txt ' + (cls || '');
}

function startTimer() {
  stopTimer();
  callSeconds = 0;
  callTimerTxt.innerText = '00:00';
  callTimerIv = setInterval(() => {
    callSeconds++;
    const m = String(Math.floor(callSeconds / 60)).padStart(2, '0');
    const s = String(callSeconds % 60).padStart(2, '0');
    callTimerTxt.innerText = `${m}:${s}`;
  }, 1000);
}
function stopTimer() { clearInterval(callTimerIv); callTimerIv = null; }

function startRingTimeout() {
  clearTimeout(ringTimeout);
  ringTimeout = setTimeout(() => {
    if (peerInCall) wsSend({ type: 'hangup', to: peerInCall });
    showToast('No answer');
    cleanupCall();
    showScreen('dialer');
  }, 45000);
}
function stopRingTimeout() { clearTimeout(ringTimeout); }

function startRingtone() {
  stopRingtone();
  try {
    ringtoneCtx = new AudioContext();
    const play = () => {
      const osc = ringtoneCtx.createOscillator();
      const g   = ringtoneCtx.createGain();
      osc.connect(g); g.connect(ringtoneCtx.destination);
      osc.frequency.value = 440;
      g.gain.setValueAtTime(0, ringtoneCtx.currentTime);
      g.gain.linearRampToValueAtTime(0.3, ringtoneCtx.currentTime + 0.05);
      g.gain.linearRampToValueAtTime(0, ringtoneCtx.currentTime + 0.4);
      osc.start(ringtoneCtx.currentTime);
      osc.stop(ringtoneCtx.currentTime + 0.5);
    };
    play();
    ringtoneIv = setInterval(play, 1500);
  } catch (_) {}
}
function stopRingtone() {
  clearInterval(ringtoneIv); ringtoneIv = null;
  if (ringtoneCtx) { try { ringtoneCtx.close(); } catch (_) {} ringtoneCtx = null; }
}

function showToast(msg) {
  const el = document.createElement('div');
  el.style.cssText = `
    position:fixed;bottom:32px;left:50%;transform:translateX(-50%);
    background:#1f2037;border:1px solid #2a3f5f;color:#f1f1f7;
    padding:12px 20px;border-radius:12px;font-size:14px;
    z-index:9999;box-shadow:0 4px 16px rgba(0,0,0,0.4);white-space:nowrap;
  `;
  el.innerText = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

// ─── Dialpad ─────────────────────────────────────────────────────────────────
document.querySelectorAll('.dkey').forEach(k => {
  k.addEventListener('click', () => {
    if (dialInput.value.length >= 6) return;
    const digit = k.dataset.d.replace(/[*#]/, '');
    if (!digit) return;
    dialInput.value += digit;
    updateDial();
  });
});
clearKey.addEventListener('click', () => { dialInput.value = dialInput.value.slice(0, -1); updateDial(); });
dialInput.addEventListener('input', updateDial);
function updateDial() {
  const v = dialInput.value;
  dialNumber.innerText = v.length ? v.split('').join(' ') : 'Enter Call ID';
}

updateDial();
