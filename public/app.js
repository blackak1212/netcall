// app.js — NetCall Client v4
// Fixes: ICE candidate queue, audio autoplay, deterministic initiator role, keep-alive

// ─── ICE / TURN config ───────────────────────────────────────────────────────
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
  // Open Relay TURN — handles restrictive NAT / mobile data / 4G
  {
    urls: 'turn:openrelay.metered.ca:80',
    username: 'openrelayproject',
    credential: 'openrelayproject'
  },
  {
    urls: 'turn:openrelay.metered.ca:443',
    username: 'openrelayproject',
    credential: 'openrelayproject'
  },
  {
    urls: 'turn:openrelay.metered.ca:443?transport=tcp',
    username: 'openrelayproject',
    credential: 'openrelayproject'
  }
];

// ─── State ────────────────────────────────────────────────────────────────────
let ws              = null;
let pc              = null;
let localStream     = null;
let myId            = null;
let peerInCall      = null;
let isInitiator     = false;        // server tells us who creates the offer
let iceCandidateQueue = [];         // ← FIX: buffer ICE candidates until remoteDesc is set
let remoteDescSet   = false;        // ← FIX: track when remote description is applied
let callTimerIv     = null;
let callSeconds     = 0;
let isMuted         = false;
let ringtoneCtx     = null;
let ringtoneIv      = null;
let ringTimeout     = null;
let keepAliveIv     = null;         // keep Render from sleeping

// ─── Screens ─────────────────────────────────────────────────────────────────
const screens = {
  register: document.getElementById('screenRegister'),
  dialer:   document.getElementById('screenDialer'),
  call:     document.getElementById('screenCall'),
  incoming: document.getElementById('screenIncoming'),
};

function showScreen(name) {
  Object.entries(screens).forEach(([k, el]) => {
    el.classList.toggle('active', k === name);
  });
}

// ─── DOM ─────────────────────────────────────────────────────────────────────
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

// ─── ID Generation ───────────────────────────────────────────────────────────
function newId() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

let pendingId = newId();
myIdDisplay.innerText = pendingId;

btnRandomId.addEventListener('click', () => {
  pendingId = newId();
  myIdDisplay.innerText = pendingId;
});

// ─── Connect ─────────────────────────────────────────────────────────────────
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
    // Keep-alive ping every 10 min to prevent Render sleep
    keepAliveIv = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 10 * 60 * 1000);
  };

  ws.onmessage = (evt) => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    handleServerMessage(msg);
  };

  ws.onerror = () => {
    regStatus.innerText = '❌ Connection failed. Retrying in 3s...';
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

// ─── Server Message Router ────────────────────────────────────────────────────
function handleServerMessage(msg) {
  switch (msg.type) {

    case 'registered':
      myId = msg.callId;
      myIdBadge.innerText = myId;
      regStatus.innerText = `✅ Online`;
      showScreen('dialer');
      break;

    case 'taken':
      regStatus.innerText = '⚠️ ID taken. Trying a new one...';
      btnGoOnline.disabled = false;
      pendingId = newId();
      myIdDisplay.innerText = pendingId;
      // Auto-retry with new ID after 1s
      setTimeout(() => { btnGoOnline.disabled = false; }, 500);
      break;

    case 'call-ringing':
      setCallStatus('Ringing... 📳', 'ringing');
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

    // Server now tells us our role explicitly
    case 'call-accepted':
      stopRingTimeout();
      stopRingtone();
      peerInCall    = msg.from;
      isInitiator   = !!msg.initiator;  // server assigns role
      callPeerId.innerText = peerInCall;
      callTimerTxt.style.display = 'none';
      showScreen('call');
      setCallStatus('Connecting audio...', '');
      startWebRTC();
      break;

    case 'signal':
      handleSignal(msg.signal);
      break;

    case 'hangup':
      setCallStatus('Call Ended', '');
      stopTimer();
      stopRingtone();
      setTimeout(() => { cleanupCall(); showScreen('dialer'); }, 1200);
      break;

    case 'call-rejected':
      showToast('Call rejected');
      cleanupCall();
      showScreen('dialer');
      break;

    case 'pong': break; // keep-alive reply, ignore
  }
}

// ─── Outgoing call ────────────────────────────────────────────────────────────
btnCall.addEventListener('click', () => {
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
  stopTimer();
  cleanupCall();
  showScreen('dialer');
});

// ─── WebRTC ───────────────────────────────────────────────────────────────────
async function startWebRTC() {
  // Reset ICE queue for new call
  iceCandidateQueue = [];
  remoteDescSet = false;

  // Get microphone
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        sampleRate: 48000
      },
      video: false
    });
  } catch (err) {
    showToast('Mic access denied — please allow microphone');
    if (peerInCall) wsSend({ type: 'hangup', to: peerInCall });
    cleanupCall();
    showScreen('dialer');
    return;
  }

  pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceTransportPolicy: 'all' });

  // Add local audio tracks BEFORE creating offer
  localStream.getTracks().forEach(track => pc.addTrack(track, localStream));

  // ── Receive remote audio ──────────────────────────────────────────────────
  pc.ontrack = (evt) => {
    console.log('[WebRTC] ontrack fired, streams:', evt.streams.length);
    if (evt.streams && evt.streams[0]) {
      remoteAudio.srcObject = evt.streams[0];
      // FIX: explicitly call play() — browsers block autoplay
      remoteAudio.play().then(() => {
        console.log('[WebRTC] Audio playing');
        setCallStatus('Connected', 'connected');
        callTimerTxt.style.display = 'block';
        startTimer();
      }).catch(err => {
        console.error('[WebRTC] Audio play blocked:', err);
        // User gesture needed — show a tap-to-hear button
        setCallStatus('Tap screen to hear audio', 'ringing');
        document.addEventListener('click', () => {
          remoteAudio.play();
          setCallStatus('Connected', 'connected');
          callTimerTxt.style.display = 'block';
          startTimer();
        }, { once: true });
      });
    }
  };

  // ── ICE candidates ────────────────────────────────────────────────────────
  pc.onicecandidate = (evt) => {
    if (evt.candidate) {
      wsSend({ type: 'signal', to: peerInCall, signal: { candidate: evt.candidate } });
    }
  };

  pc.oniceconnectionstatechange = () => {
    console.log('[ICE] state:', pc.iceConnectionState);
    if (pc.iceConnectionState === 'failed') {
      // Try ICE restart
      if (isInitiator) pc.restartIce();
    }
    if (pc.iceConnectionState === 'disconnected') {
      setCallStatus('Connection unstable...', 'ringing');
    }
  };

  pc.onconnectionstatechange = () => {
    console.log('[PC] state:', pc.connectionState);
    if (pc.connectionState === 'failed') {
      setCallStatus('Connection failed', '');
      stopTimer();
    }
  };

  // ── Initiator creates the offer ────────────────────────────────────────────
  if (isInitiator) {
    try {
      const offer = await pc.createOffer({ offerToReceiveAudio: true });
      await pc.setLocalDescription(offer);
      wsSend({ type: 'signal', to: peerInCall, signal: { sdp: pc.localDescription } });
    } catch (err) {
      console.error('[WebRTC] createOffer failed:', err);
      showToast('Failed to start call');
      cleanupCall();
      showScreen('dialer');
    }
  }
}

// ─── Handle incoming signals ──────────────────────────────────────────────────
async function handleSignal(signal) {
  // If pc doesn't exist yet (receiver), set up the connection
  if (!pc) {
    isInitiator = false;
    await startWebRTC();
  }
  if (!pc) return;

  if (signal.sdp) {
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      remoteDescSet = true;

      // FIX: flush queued ICE candidates now that remote desc is set
      for (const candidate of iceCandidateQueue) {
        try { await pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch (_) {}
      }
      iceCandidateQueue = [];

      // If we received an offer, send answer
      if (signal.sdp.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        wsSend({ type: 'signal', to: peerInCall, signal: { sdp: pc.localDescription } });
      }
    } catch (err) {
      console.error('[WebRTC] setRemoteDescription failed:', err);
    }
  } else if (signal.candidate) {
    // FIX: queue candidates until remote description is set
    if (remoteDescSet && pc) {
      try { await pc.addIceCandidate(new RTCIceCandidate(signal.candidate)); } catch (_) {}
    } else {
      iceCandidateQueue.push(signal.candidate);
    }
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

// ─── Dialpad ─────────────────────────────────────────────────────────────────
document.querySelectorAll('.dkey').forEach(k => {
  k.addEventListener('click', () => {
    if (dialInput.value.length >= 6) return;
    const digit = k.dataset.d.replace(/[*#]/, '');
    if (!digit) return;
    dialInput.value += digit;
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
  if (pc) { try { pc.close(); } catch (_) {} pc = null; }
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }
  remoteAudio.srcObject = null;
  peerInCall    = null;
  isInitiator   = false;
  remoteDescSet = false;
  iceCandidateQueue = [];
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
      const osc  = ringtoneCtx.createOscillator();
      const gain = ringtoneCtx.createGain();
      osc.connect(gain); gain.connect(ringtoneCtx.destination);
      osc.frequency.value = 480;
      gain.gain.setValueAtTime(0, ringtoneCtx.currentTime);
      gain.gain.linearRampToValueAtTime(0.3, ringtoneCtx.currentTime + 0.05);
      gain.gain.linearRampToValueAtTime(0, ringtoneCtx.currentTime + 0.4);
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
    z-index:9999;box-shadow:0 4px 16px rgba(0,0,0,0.4);
    white-space:nowrap;
  `;
  el.innerText = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

// Init
updateDialDisplay();
