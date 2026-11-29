// app.js — NetCall Client
// WebRTC + WebSocket signaling. Zero third-party SDKs.
// Works anywhere: browser, mobile browser, PWA.

// ─── Config ───────────────────────────────────────────────────────────────────
// Free TURN servers from Open Relay Project (https://www.metered.ca/tools/openrelay/)
// These handle calls across firewalls / restrictive networks (carrier NAT, 4G, etc.)
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  {
    urls:       'turn:openrelay.metered.ca:80',
    username:   'openrelayproject',
    credential: 'openrelayproject'
  },
  {
    urls:       'turn:openrelay.metered.ca:443',
    username:   'openrelayproject',
    credential: 'openrelayproject'
  },
  {
    urls:       'turn:openrelay.metered.ca:443?transport=tcp',
    username:   'openrelayproject',
    credential: 'openrelayproject'
  }
];

// ─── State ────────────────────────────────────────────────────────────────────
let ws              = null;
let pc              = null;          // RTCPeerConnection
let localStream     = null;
let myId            = null;
let peerInCall      = null;         // ID of the other person during active call
let callTimerIv     = null;
let callSeconds     = 0;
let isMuted         = false;
let ringtoneIv      = null;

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
const remoteAudio   = document.getElementById('remoteAudio');

const incCallerId   = document.getElementById('incCallerId');
const btnAccept     = document.getElementById('btnAccept');
const btnReject     = document.getElementById('btnReject');

// ─── ID Generation ────────────────────────────────────────────────────────────
function newId() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

let pendingId = newId();
myIdDisplay.innerText = pendingId;

btnRandomId.addEventListener('click', () => {
  pendingId = newId();
  myIdDisplay.innerText = pendingId;
});

// ─── Connect to Server ────────────────────────────────────────────────────────
btnGoOnline.addEventListener('click', () => {
  btnGoOnline.disabled = true;
  regStatus.innerText = 'Connecting...';
  connectWS(pendingId);
});

function connectWS(id) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'register', callId: id }));
  };

  ws.onmessage = (evt) => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    handleServerMessage(msg);
  };

  ws.onerror = () => {
    regStatus.innerText = '❌ Connection failed. Retrying...';
    btnGoOnline.disabled = false;
    setTimeout(() => connectWS(id), 3000);
  };

  ws.onclose = () => {
    if (myId) {
      regStatus.innerText = '⚠️ Disconnected. Reconnecting...';
      setTimeout(() => connectWS(myId), 3000);
    }
  };
}

// ─── Server Message Router ────────────────────────────────────────────────────
function handleServerMessage(msg) {
  switch (msg.type) {

    case 'registered':
      myId = msg.callId;
      myIdBadge.innerText = myId;
      regStatus.innerText = `✅ Online (${msg.online} user${msg.online !== 1 ? 's' : ''} connected)`;
      showScreen('dialer');
      break;

    case 'taken':
      regStatus.innerText = '⚠️ ID taken. Try a new one.';
      btnGoOnline.disabled = false;
      pendingId = newId();
      myIdDisplay.innerText = pendingId;
      break;

    case 'error':
      showToast(msg.msg);
      break;

    // ── Outgoing call events ──
    case 'call-ringing':
      setCallStatus('Ringing... 📳', 'ringing');
      startRingTimeout();
      break;

    case 'call-error':
      showToast(msg.msg);
      cleanupCall();
      showScreen('dialer');
      break;

    // ── Incoming call ──
    case 'incoming-call':
      peerInCall = msg.from;
      incCallerId.innerText = msg.from;
      showScreen('incoming');
      startRingtone();
      break;

    // ── Both sides: call accepted → start WebRTC ──
    case 'call-accepted':
      stopRingTimeout();
      stopRingtone();
      peerInCall = msg.from;
      callPeerId.innerText = peerInCall;
      showScreen('call');
      setCallStatus('Connecting audio...', '');
      startWebRTC(/* isInitiator: */ myId > peerInCall);
      break;

    // ── Signal relay (SDP / ICE) ──
    case 'signal':
      handleSignal(msg.signal);
      break;

    // ── Remote hang up ──
    case 'hangup':
      setCallStatus('Call Ended', '');
      stopTimer();
      stopRingtone();
      setTimeout(() => {
        cleanupCall();
        showScreen('dialer');
      }, 1200);
      break;

    case 'call-rejected':
      showToast('Call rejected');
      cleanupCall();
      showScreen('dialer');
      break;
  }
}

// ─── Outgoing call ────────────────────────────────────────────────────────────
btnCall.addEventListener('click', async () => {
  const target = dialInput.value.trim();
  if (!/^\d{6}$/.test(target)) { showToast('Enter a valid 6-digit Call ID'); return; }
  if (target === myId)          { showToast("That's your own ID!"); return; }

  peerInCall = target;
  callPeerId.innerText = peerInCall;
  callTimerTxt.style.display = 'none';
  setCallStatus('Calling...', 'ringing');
  showScreen('call');

  wsSend({ type: 'call', to: target });
});

// ─── Incoming: Accept ─────────────────────────────────────────────────────────
btnAccept.addEventListener('click', async () => {
  stopRingtone();
  wsSend({ type: 'accept', to: peerInCall });
});

// ─── Incoming: Reject ─────────────────────────────────────────────────────────
btnReject.addEventListener('click', () => {
  stopRingtone();
  wsSend({ type: 'reject', to: peerInCall });
  peerInCall = null;
  showScreen('dialer');
});

// ─── Hang up ─────────────────────────────────────────────────────────────────
btnHangup.addEventListener('click', () => {
  if (peerInCall) wsSend({ type: 'hangup', to: peerInCall });
  stopTimer();
  cleanupCall();
  showScreen('dialer');
});

// ─── WebRTC Setup ─────────────────────────────────────────────────────────────
async function startWebRTC(isInitiator) {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    });
  } catch (err) {
    showToast('Mic access denied');
    if (peerInCall) wsSend({ type: 'hangup', to: peerInCall });
    cleanupCall();
    showScreen('dialer');
    return;
  }

  pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  pc.ontrack = (evt) => {
    remoteAudio.srcObject = evt.streams[0];
    setCallStatus('Connected', 'connected');
    callTimerTxt.style.display = 'block';
    startTimer();
  };

  pc.onicecandidate = (evt) => {
    if (evt.candidate) {
      wsSend({ type: 'signal', to: peerInCall, signal: { candidate: evt.candidate } });
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc && (pc.connectionState === 'failed' || pc.connectionState === 'disconnected')) {
      setCallStatus('Connection lost', '');
      stopTimer();
    }
  };

  if (isInitiator) {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsSend({ type: 'signal', to: peerInCall, signal: { sdp: pc.localDescription } });
  }
}

async function handleSignal(signal) {
  if (!pc) await startWebRTC(false);

  if (signal.sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
    if (signal.sdp.type === 'offer') {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsSend({ type: 'signal', to: peerInCall, signal: { sdp: pc.localDescription } });
    }
  } else if (signal.candidate) {
    try { await pc.addIceCandidate(new RTCIceCandidate(signal.candidate)); } catch (_) {}
  }
}

// ─── Mute ─────────────────────────────────────────────────────────────────────
btnMute.addEventListener('click', () => {
  if (!localStream) return;
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach(t => t.enabled = !isMuted);
  btnMute.innerText = isMuted ? '🔇' : '🎤';
  btnMute.classList.toggle('muted', isMuted);
});

// ─── Dialpad ──────────────────────────────────────────────────────────────────
document.querySelectorAll('.dkey').forEach(k => {
  k.addEventListener('click', () => {
    if (dialInput.value.length >= 6) return;
    dialInput.value += k.dataset.d.replace(/[*#]/, '');
    updateDialDisplay();
  });
});

clearKey.addEventListener('click', () => {
  dialInput.value = dialInput.value.slice(0, -1);
  updateDialDisplay();
});

dialInput.addEventListener('input', updateDialDisplay);

function updateDialDisplay() {
  const v = dialInput.value;
  dialNumber.innerText = v.length ? v.split('').join(' ') : 'Enter Call ID';
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function setCallStatus(text, cls) {
  callStatusTxt.innerText = text;
  callStatusTxt.className = 'call-status-txt ' + (cls || '');
}

function cleanupCall() {
  if (pc) { pc.close(); pc = null; }
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }
  remoteAudio.srcObject = null;
  peerInCall = null;
  isMuted = false;
  btnMute.innerText = '🎤';
  btnMute.classList.remove('muted');
  stopRingTimeout();
  stopRingtone();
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

function stopTimer() {
  clearInterval(callTimerIv);
  callTimerIv = null;
}

// Auto-cancel call if no answer in 45s
let ringTimeout;
function startRingTimeout() {
  ringTimeout = setTimeout(() => {
    if (peerInCall) wsSend({ type: 'hangup', to: peerInCall });
    showToast('No answer');
    cleanupCall();
    showScreen('dialer');
  }, 45000);
}

function stopRingTimeout() { clearTimeout(ringTimeout); }

// Simple audio ringtone using Web Audio API
let audioCtx;
function startRingtone() {
  stopRingtone();
  try {
    audioCtx = new AudioContext();
    const play = () => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.frequency.value = 480;
      gain.gain.setValueAtTime(0, audioCtx.currentTime);
      gain.gain.linearRampToValueAtTime(0.3, audioCtx.currentTime + 0.05);
      gain.gain.linearRampToValueAtTime(0, audioCtx.currentTime + 0.4);
      osc.start(audioCtx.currentTime);
      osc.stop(audioCtx.currentTime + 0.5);
    };
    play();
    ringtoneIv = setInterval(play, 1500);
  } catch (_) {}
}

function stopRingtone() {
  clearInterval(ringtoneIv);
  ringtoneIv = null;
  if (audioCtx) { try { audioCtx.close(); } catch (_) {} audioCtx = null; }
}

// Toast notification
function showToast(msg) {
  const el = document.createElement('div');
  el.style.cssText = `
    position:fixed; bottom:32px; left:50%; transform:translateX(-50%);
    background:#1f2037; border:1px solid #2a3f5f; color:#f1f1f7;
    padding:12px 20px; border-radius:12px; font-size:14px;
    z-index:9999; box-shadow:0 4px 16px rgba(0,0,0,0.4);
    animation: fadein 0.2s ease;
  `;
  el.innerText = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}
