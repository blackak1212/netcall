// app.js — NetCall v7 — Rock-solid WebSocket PCM Audio
// Fixes: AudioContext suspend popup, voice delay, voice repetition,
//        connection-failed ghost timeout, slow mobile capture.

const SAMPLE_RATE = 16000;   // 16 kHz mono voice
const CAPTURE_BUF = 1024;    // 64 ms capture chunk @ 16 kHz (lower latency)
const PLAY_AHEAD  = 0.06;    // 60 ms lookahead schedule
const MAX_JITTER  = 0.35;    // 350 ms max jitter queue — drop beyond this

// ─── State ────────────────────────────────────────────────────────────────────
let ws           = null;
let myId         = null;
let peerInCall   = null;
let captureCtx   = null;
let processor    = null;
let playCtx      = null;
let nextPlayAt   = 0;
let localStream  = null;
let isMuted      = false;
let callTimerIv  = null;
let callSeconds  = 0;
let ringtoneCtx  = null;
let ringtoneIv   = null;
let ringTimeout  = null;
let keepAliveIv  = null;
let audioUnlocked = false;  // tracks whether user gesture has resumed AudioContext

// ─── Screens ──────────────────────────────────────────────────────────────────
const screens = {
  register: document.getElementById('screenRegister'),
  dialer:   document.getElementById('screenDialer'),
  call:     document.getElementById('screenCall'),
  incoming: document.getElementById('screenIncoming'),
};
function showScreen(name) {
  Object.entries(screens).forEach(([k, el]) => el.classList.toggle('active', k === name));
}

// ─── DOM ──────────────────────────────────────────────────────────────────────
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

// ─── Unlock AudioContext on first user gesture ────────────────────────────────
// Browsers block AudioContext until a user touch/click. We unlock it early
// on the "Go Online" button click so there's zero popup during call.
function ensureAudioUnlocked() {
  if (audioUnlocked) return;
  try {
    const ctx = new AudioContext();
    // Create and play a 1-sample silent buffer — this counts as user-gesture audio
    const buf = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0);
    // Immediately close — we just needed the gesture unlock
    setTimeout(() => ctx.close(), 100);
    audioUnlocked = true;
  } catch (_) {}
}

// ─── ID ───────────────────────────────────────────────────────────────────────
function newId() { return String(Math.floor(100000 + Math.random() * 900000)); }
let pendingId = newId();
myIdDisplay.innerText = pendingId;
btnRandomId.addEventListener('click', () => {
  pendingId = newId(); myIdDisplay.innerText = pendingId;
});

// ─── WebSocket Connection ─────────────────────────────────────────────────────
btnGoOnline.addEventListener('click', () => {
  ensureAudioUnlocked();   // unlock AudioContext BEFORE the call, not during
  btnGoOnline.disabled = true;
  regStatus.innerText = 'Connecting...';
  connectWS(pendingId);
});

function connectWS(id) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'register', callId: id }));
    keepAliveIv = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'ping' }));
    }, 10 * 60 * 1000);
  };

  ws.onmessage = (evt) => {
    if (evt.data instanceof ArrayBuffer) {
      playPCMChunk(evt.data);
      return;
    }
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    handleMsg(msg);
  };

  ws.onerror = () => {
    regStatus.innerText = '❌ Connection error. Retrying...';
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

// ─── Signaling ────────────────────────────────────────────────────────────────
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
      startRingTimeout();   // 90 second ring timeout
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
  ensureAudioUnlocked();   // also unlock on accept — user gesture right here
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
  isMuted = !isMuted;
  btnMute.innerText = isMuted ? '🔇' : '🎤';
  btnMute.classList.toggle('muted', isMuted);
});

// ─── Audio Capture ────────────────────────────────────────────────────────────
// ScriptProcessorNode: Float32 mic → Int16 PCM → WebSocket binary
async function startAudioCall() {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl:  true,
        sampleRate:       SAMPLE_RATE,
        channelCount:     1,
      },
      video: false
    });
  } catch (err) {
    showToast('Microphone denied — tap the 🎤 icon in your browser address bar');
    if (peerInCall) wsSend({ type: 'hangup', to: peerInCall });
    cleanupCall();
    showScreen('dialer');
    return;
  }

  // ── Capture context ────────────────────────────────────────────────────────
  // Try to create at 16 kHz. If browser refuses (iOS Safari), fall back to
  // native rate — the server receives whatever rate we send and plays it back
  // at whatever rate the receiver uses. Both sides must match.
  try {
    captureCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
  } catch (_) {
    captureCtx = new AudioContext();
  }

  // Resume if suspended by autoplay policy (should already be unlocked)
  if (captureCtx.state === 'suspended') {
    await captureCtx.resume();
  }

  const micSource = captureCtx.createMediaStreamSource(localStream);

  // 1024 samples @ 16 kHz = 64 ms per chunk — lower latency than 2048
  processor = captureCtx.createScriptProcessor(CAPTURE_BUF, 1, 1);

  processor.onaudioprocess = (e) => {
    if (isMuted) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    const f32 = e.inputBuffer.getChannelData(0);
    const i16 = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      i16[i] = s < 0 ? s * 32768 : s * 32767;
    }
    ws.send(i16.buffer);
  };

  // Silent sink — required for ScriptProcessorNode to fire, prevents echo
  const sink = captureCtx.createGain();
  sink.gain.value = 0;
  micSource.connect(processor);
  processor.connect(sink);
  sink.connect(captureCtx.destination);

  // ── Playback context ───────────────────────────────────────────────────────
  try {
    playCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
  } catch (_) {
    playCtx = new AudioContext();
  }
  if (playCtx.state === 'suspended') await playCtx.resume();

  nextPlayAt = playCtx.currentTime + PLAY_AHEAD;

  setStatus('Connected ✓', 'connected');
  callTimerTxt.style.display = 'block';
  startTimer();
}

// ─── Audio Playback ───────────────────────────────────────────────────────────
// Int16 PCM → Float32 → AudioBufferSourceNode scheduled seamlessly
function playPCMChunk(arrayBuffer) {
  if (!playCtx) return;

  // Resume on first chunk if still suspended (belt + suspenders)
  if (playCtx.state === 'suspended') {
    playCtx.resume().catch(() => {});
  }

  const now = playCtx.currentTime;

  // ── Jitter buffer overflow guard ──────────────────────────────────────────
  // Queue > 350 ms ahead → we've built up too much buffer → drop chunk.
  // This kills the delay spiral AND the repetition echo.
  if (nextPlayAt > now + MAX_JITTER) {
    nextPlayAt = now + PLAY_AHEAD;  // hard reset schedule to real-time
    return;
  }

  // ── Fallen behind guard ───────────────────────────────────────────────────
  if (nextPlayAt < now + 0.005) {
    nextPlayAt = now + PLAY_AHEAD;
  }

  // Int16 → Float32
  const i16 = new Int16Array(arrayBuffer);
  const f32 = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) {
    f32[i] = i16[i] / 32768;
  }

  const buffer = playCtx.createBuffer(1, f32.length, playCtx.sampleRate);
  buffer.copyToChannel(f32, 0);

  const source = playCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(playCtx.destination);
  source.start(nextPlayAt);
  nextPlayAt += buffer.duration;
}

// ─── Stop audio ───────────────────────────────────────────────────────────────
function stopCall() {
  if (processor)   { try { processor.disconnect(); }   catch (_) {} processor   = null; }
  if (captureCtx)  { try { captureCtx.close(); }       catch (_) {} captureCtx  = null; }
  if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  if (playCtx)     { try { playCtx.close(); }           catch (_) {} playCtx     = null; }
  stopTimer();
}

function cleanupCall() {
  stopCall();
  peerInCall  = null;
  isMuted     = false;
  nextPlayAt  = 0;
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
    callTimerTxt.innerText =
      String(Math.floor(callSeconds / 60)).padStart(2, '0') + ':' +
      String(callSeconds % 60).padStart(2, '0');
  }, 1000);
}
function stopTimer() { clearInterval(callTimerIv); callTimerIv = null; }

// 90 seconds — was 45s before, caused "no answer" on slow networks
function startRingTimeout() {
  clearTimeout(ringTimeout);
  ringTimeout = setTimeout(() => {
    if (peerInCall) wsSend({ type: 'hangup', to: peerInCall });
    showToast('No answer');
    cleanupCall();
    showScreen('dialer');
  }, 90000);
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
  dialNumber.innerText = dialInput.value.length
    ? dialInput.value.split('').join(' ')
    : 'Enter Call ID';
}
updateDial();
