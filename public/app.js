// app.js — Caller side  v3.0
// Fixes: working TURN servers, ICE candidate queue, robust state machine

// ── ICE config: multiple free STUN + Metered free TURN ──────────────────
// Metered.ca free TURN — 50GB/month free, no cc needed, works globally
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
  // freeturn.net — 100% free, no signup
  {
    urls: 'turn:freeturn.net:3478',
    username: 'free',
    credential: 'free',
  },
  {
    urls: 'turns:freeturn.net:5349',
    username: 'free',
    credential: 'free',
  },
  // metered.ca free TURN (no-auth open endpoints)
  {
    urls: 'turn:a.relay.metered.ca:80',
    username: 'e76fbff2b01c82213b41dd7a',
    credential: 'uRsyBiNbxwR4JMSC',
  },
  {
    urls: 'turn:a.relay.metered.ca:80?transport=tcp',
    username: 'e76fbff2b01c82213b41dd7a',
    credential: 'uRsyBiNbxwR4JMSC',
  },
  {
    urls: 'turn:a.relay.metered.ca:443',
    username: 'e76fbff2b01c82213b41dd7a',
    credential: 'uRsyBiNbxwR4JMSC',
  },
  {
    urls: 'turns:a.relay.metered.ca:443?transport=tcp',
    username: 'e76fbff2b01c82213b41dd7a',
    credential: 'uRsyBiNbxwR4JMSC',
  },
];

let ws, pc, localStream, roomId;
let isMuted = false, timerIv, timerSec = 0;
let pendingCandidates = [];   // ICE queue — flush after setRemoteDescription
let remoteDescSet = false;

// ── DOM ────────────────────────────────────────────────────────────────
const $  = id => document.getElementById(id);
const numberInput    = $('numberInput');
const callNumber     = $('callNumber');
const callState      = $('callState');
const callTimer      = $('callTimer');
const btnCall        = $('btnCall');
const btnHangup      = $('btnHangup');
const btnMute        = $('btnMute');
const backspaceBtn   = $('backspaceBtn');
const idleControls   = $('idleControls');
const activeControls = $('activeControls');
const statusLabel    = $('statusLabel');
const linkBox        = $('linkBox');
const linkUrl        = $('linkUrl');
const copyBtn        = $('copyBtn');
const testBtn        = $('testBtn');
const whatsappBtn    = $('whatsappBtn');
const remoteAudio    = $('remoteAudio');

// ── Dialpad ─────────────────────────────────────────────────────────────
document.querySelectorAll('.dkey').forEach(k =>
  k.addEventListener('click', () => {
    if (/\d/.test(k.dataset.n) && numberInput.value.length < 10) {
      numberInput.value += k.dataset.n; refresh();
    }
  })
);
backspaceBtn.addEventListener('click', () => { numberInput.value = numberInput.value.slice(0, -1); refresh(); });
numberInput.addEventListener('input', () => { numberInput.value = numberInput.value.replace(/\D/g, '').slice(0, 10); refresh(); });

function refresh() {
  const d = numberInput.value;
  callNumber.innerText = d.length
    ? '+91 ' + d.slice(0, 5) + (d.length > 5 ? ' ' + d.slice(5) : '')
    : '+91 __ __ __ __ __';
}

function isValidMobile(n) { return /^[6-9]\d{9}$/.test(n); }

// ── CALL ──────────────────────────────────────────────────────────────
btnCall.addEventListener('click', async () => {
  const phone = numberInput.value.trim();
  if (!isValidMobile(phone)) { setStatus('Enter valid 10-digit Indian mobile', 'error'); return; }

  setStatus('Requesting microphone...', 'ringing');
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch (e) {
    setStatus('❌ Mic access denied — allow mic in browser', 'error');
    return;
  }

  setUI('active');
  setStatus('Connecting to server...', 'ringing');
  connectWS(phone);
});

// ── WebSocket ──────────────────────────────────────────────────────────
function connectWS(phone) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'create' }));
  };

  ws.onerror = () => setStatus('❌ Server error — reload and try again', 'error');
  ws.onclose = () => { if (pc) { setStatus('Call ended', 'ringing'); cleanup(); } };

  ws.onmessage = async evt => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }

    switch (msg.type) {

      case 'created': {
        roomId = msg.roomId;
        const res = await fetch('/api/ring', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ phone, roomId }),
        });
        const data = await res.json();

        // Show link box
        const link = data.link || `${location.origin}/answer.html?room=${roomId}`;
        linkUrl.innerText = link;
        linkBox.classList.remove('hidden');
        whatsappBtn.href = `https://wa.me/91${phone}?text=${encodeURIComponent('Incoming call! Tap to answer: ' + link)}`;
        testBtn.onclick = () => window.open(link, '_blank');

        if (data.smsSent) {
          setStatus('📳 SMS sent! Waiting for them to tap answer...', 'ringing');
        } else {
          setStatus('📋 SMS quota used — share link via WhatsApp ↓', 'ringing');
        }
        break;
      }

      case 'ready': {
        setStatus('Peer joined! Setting up audio...', 'ringing');
        await setupPeerConnection(msg.initiator);
        break;
      }

      case 'signal': {
        await handleSignal(msg.data);
        break;
      }

      case 'hangup': {
        setStatus('Call ended by other side', 'ringing');
        cleanup();
        break;
      }

      case 'error': {
        setStatus('❌ ' + msg.msg, 'error');
        break;
      }
    }
  };
}

// ── WebRTC ────────────────────────────────────────────────────────────
async function setupPeerConnection(initiator) {
  pendingCandidates = [];
  remoteDescSet = false;

  pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceCandidatePoolSize: 10 });

  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  pc.ontrack = evt => {
    console.log('[caller] Got remote track:', evt.track.kind);
    remoteAudio.srcObject = evt.streams[0];
    remoteAudio.play().catch(() => {});
    setStatus('✅ Connected — talking!', 'connected');
    linkBox.classList.add('hidden');
    callTimer.style.display = 'block';
    startTimer();
  };

  pc.onicecandidate = evt => {
    if (evt.candidate) {
      console.log('[caller] ICE candidate:', evt.candidate.type);
      wsSend({ type: 'signal', data: { candidate: evt.candidate } });
    }
  };

  pc.onicegatheringstatechange = () => {
    console.log('[caller] ICE gathering:', pc.iceGatheringState);
  };

  pc.oniceconnectionstatechange = () => {
    const st = pc.iceConnectionState;
    console.log('[caller] ICE connection:', st);
    if (st === 'connected' || st === 'completed') {
      setStatus('✅ Connected — talking!', 'connected');
      linkBox.classList.add('hidden');
      callTimer.style.display = 'block';
    }
    if (st === 'failed') {
      setStatus('❌ Audio failed — ICE connection failed', 'error');
      // Try ICE restart
      pc.restartIce();
    }
    if (st === 'disconnected') {
      setStatus('⚠️ Connection interrupted...', 'ringing');
    }
  };

  pc.onconnectionstatechange = () => {
    console.log('[caller] PC state:', pc.connectionState);
    if (pc.connectionState === 'connected') {
      setStatus('✅ Connected — talking!', 'connected');
    }
    if (pc.connectionState === 'failed') {
      setStatus('❌ Call failed — try again', 'error');
      cleanup();
    }
  };

  if (initiator) {
    const offer = await pc.createOffer({ offerToReceiveAudio: true });
    await pc.setLocalDescription(offer);
    wsSend({ type: 'signal', data: { sdp: pc.localDescription } });
    console.log('[caller] Offer sent');
  }
}

async function handleSignal(data) {
  if (!pc) return;

  if (data.sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    remoteDescSet = true;
    console.log('[caller] Remote desc set, type:', data.sdp.type);

    // Flush queued candidates
    for (const c of pendingCandidates) {
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) {}
    }
    pendingCandidates = [];

    if (data.sdp.type === 'offer') {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsSend({ type: 'signal', data: { sdp: pc.localDescription } });
      console.log('[caller] Answer sent');
    }
  } else if (data.candidate) {
    if (remoteDescSet) {
      try { await pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch (_) {}
    } else {
      pendingCandidates.push(data.candidate); // queue until remote desc ready
      console.log('[caller] Queued ICE candidate');
    }
  }
}

// ── Controls ──────────────────────────────────────────────────────────
btnHangup.addEventListener('click', () => { wsSend({ type: 'hangup' }); cleanup(); });

btnMute.addEventListener('click', () => {
  if (!localStream) return;
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach(t => t.enabled = !isMuted);
  btnMute.innerText = isMuted ? '🔇' : '🎤';
  btnMute.classList.toggle('muted', isMuted);
});

copyBtn.addEventListener('click', async () => {
  const txt = linkUrl.innerText;
  try { await navigator.clipboard.writeText(txt); copyBtn.innerText = '✓ Copied!'; setTimeout(() => copyBtn.innerText = 'Copy', 2000); }
  catch { prompt('Copy this link:', txt); }
});

// ── Helpers ───────────────────────────────────────────────────────────
function wsSend(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function setStatus(text, cls) {
  callState.innerText = text;
  callState.className = 'call-state' + (cls ? ' ' + cls : '');
  statusLabel.innerText = cls === 'connected' ? '🟢 Live' : cls === 'error' ? '🔴 Error' : '🟡 Calling';
}

function setUI(mode) {
  if (mode === 'active') {
    idleControls.classList.add('hidden');
    activeControls.classList.remove('hidden');
  } else {
    idleControls.classList.remove('hidden');
    activeControls.classList.add('hidden');
    linkBox.classList.add('hidden');
    callTimer.style.display = 'none';
  }
}

function cleanup() {
  if (pc) { pc.close(); pc = null; }
  if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  if (ws) { ws.close(); ws = null; }
  remoteAudio.srcObject = null;
  remoteDescSet = false;
  pendingCandidates = [];
  stopTimer(); callTimer.style.display = 'none';
  setUI('idle');
  setStatus('Call ended', 'ringing');
  statusLabel.innerText = 'Ready';
}

function startTimer() {
  if (timerIv) return;
  timerSec = 0;
  timerIv = setInterval(() => {
    timerSec++;
    callTimer.innerText = `${String(Math.floor(timerSec/60)).padStart(2,'0')}:${String(timerSec%60).padStart(2,'0')}`;
  }, 1000);
}
function stopTimer() { clearInterval(timerIv); timerIv = null; }
