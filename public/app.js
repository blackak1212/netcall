// app.js — NetCall India Caller Side
// Flow: dial number → WebSocket room created → server SMSes the link
// → callee taps link → WebRTC P2P voice connects

const ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'turn:openrelay.metered.ca:80',      username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443',     username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
];

let ws          = null;
let pc          = null;
let localStream = null;
let roomId      = null;
let isMuted     = false;
let timerIv     = null;
let timerSec    = 0;

// ── DOM ──────────────────────────────────────────────────────
const numberInput   = document.getElementById('numberInput');
const callNumber    = document.getElementById('callNumber');
const callState     = document.getElementById('callState');
const callTimer     = document.getElementById('callTimer');
const btnCall       = document.getElementById('btnCall');
const btnHangup     = document.getElementById('btnHangup');
const btnMute       = document.getElementById('btnMute');
const backspaceBtn  = document.getElementById('backspaceBtn');
const idleControls  = document.getElementById('idleControls');
const activeControls= document.getElementById('activeControls');
const statusLabel   = document.getElementById('statusLabel');
const linkBox       = document.getElementById('linkBox');
const linkUrl       = document.getElementById('linkUrl');
const copyBtn       = document.getElementById('copyBtn');
const remoteAudio   = document.getElementById('remoteAudio');

// ── Dialpad ──────────────────────────────────────────────────
document.querySelectorAll('.dkey').forEach(k => {
  k.addEventListener('click', () => {
    if (/\d/.test(k.dataset.n) && numberInput.value.length < 10) {
      numberInput.value += k.dataset.n; updateDisplay();
    }
  });
});
backspaceBtn.addEventListener('click', () => { numberInput.value = numberInput.value.slice(0,-1); updateDisplay(); });
let bkH; backspaceBtn.addEventListener('mousedown',()=>{bkH=setTimeout(()=>{numberInput.value='';updateDisplay();},600);}); backspaceBtn.addEventListener('mouseup',()=>clearTimeout(bkH));
numberInput.addEventListener('input',()=>{ numberInput.value=numberInput.value.replace(/\D/g,'').slice(0,10); updateDisplay(); });

function updateDisplay() {
  const d = numberInput.value;
  callNumber.innerText = '+91 ' + (d.slice(0,5) + (d.length>5?' '+d.slice(5):'')) || '+91 __ __ __ __ __';
}

function isValidIndian(n) { return /^[6-9]\d{9}$/.test(n.replace(/\D/g,'')); }

// ── CALL ─────────────────────────────────────────────────────
btnCall.addEventListener('click', async () => {
  const phone = numberInput.value.trim();
  if (!isValidIndian(phone)) { setStatus('Enter valid 10-digit Indian number','error'); return; }

  setStatus('Connecting...','ringing');
  idleControls.classList.add('hidden');
  activeControls.classList.remove('hidden');
  btnCall.disabled = true;

  // 1. Connect WebSocket and create room
  connectWS(phone);
});

function connectWS(phone) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'caller-join', to: phone }));
  };

  ws.onmessage = async (evt) => {
    const msg = JSON.parse(evt.data);

    if (msg.type === 'room-created') {
      roomId = msg.roomId;
      // 2. Tell server to SMS the callee
      const res  = await fetch('/api/ring', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, roomId }),
      });
      const data = await res.json();

      if (data.smsSent) {
        setStatus('📳 Ringing — SMS sent to +91' + phone,'ringing');
      } else {
        // SMS quota used — show shareable link
        setStatus('Share the link below — SMS quota used today','ringing');
        linkBox.classList.remove('hidden');
        linkUrl.innerText = data.link;
      }
    }

    if (msg.type === 'callee-joined') {
      setStatus('Peer connected — establishing audio...','ringing');
    }

    if (msg.type === 'start-webrtc' && msg.initiator) {
      await startWebRTC(true);
    }

    if (msg.type === 'signal') {
      await handleSignal(msg.signal);
    }

    if (msg.type === 'hangup') {
      setStatus('Call Ended','');
      endCall();
    }
  };

  ws.onclose = () => { if (roomId) { setStatus('Disconnected','error'); endCall(); } };
}

// ── WebRTC ───────────────────────────────────────────────────
async function startWebRTC(initiator) {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation:true, noiseSuppression:true, autoGainControl:true },
      video: false,
    });
  } catch {
    setStatus('Mic access denied','error');
    endCall(); return;
  }

  pc = new RTCPeerConnection({ iceServers: ICE });
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  pc.ontrack = evt => {
    remoteAudio.srcObject = evt.streams[0];
    setStatus('Connected ✓','connected');
    callTimer.style.display = 'block';
    linkBox.classList.add('hidden');
    startTimer();
  };

  pc.onicecandidate = evt => {
    if (evt.candidate) wsSend({ type:'signal', signal:{ candidate: evt.candidate } });
  };

  pc.onconnectionstatechange = () => {
    if (pc && (pc.connectionState==='failed'||pc.connectionState==='disconnected')) {
      setStatus('Connection lost','error'); endCall();
    }
  };

  if (initiator) {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsSend({ type:'signal', signal:{ sdp: pc.localDescription } });
  }
}

async function handleSignal(signal) {
  if (!pc) await startWebRTC(false);
  if (signal.sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
    if (signal.sdp.type === 'offer') {
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      wsSend({ type:'signal', signal:{ sdp: pc.localDescription } });
    }
  } else if (signal.candidate) {
    try { await pc.addIceCandidate(new RTCIceCandidate(signal.candidate)); } catch(_){}
  }
}

// ── Controls ─────────────────────────────────────────────────
btnHangup.addEventListener('click', () => { wsSend({type:'hangup'}); endCall(); });
btnMute.addEventListener('click', () => {
  if (!localStream) return;
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach(t => t.enabled = !isMuted);
  btnMute.innerText = isMuted ? '🔇' : '🎤';
  btnMute.classList.toggle('muted', isMuted);
});

copyBtn.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(linkUrl.innerText); copyBtn.innerText = 'Copied!'; setTimeout(()=>copyBtn.innerText='Copy Link',2000); }
  catch { linkUrl.select && linkUrl.select(); }
});

// ── Helpers ──────────────────────────────────────────────────
function wsSend(obj) { if (ws && ws.readyState===1) ws.send(JSON.stringify(obj)); }

function setStatus(text, cls) {
  callState.innerText = text;
  callState.className = 'call-state ' + (cls||'');
}

function endCall() {
  if (pc) { pc.close(); pc = null; }
  if (localStream) { localStream.getTracks().forEach(t=>t.stop()); localStream=null; }
  if (ws) { ws.close(); ws=null; }
  remoteAudio.srcObject = null;
  roomId = null; isMuted = false;
  btnMute.innerText = '🎤';
  btnMute.classList.remove('muted');
  stopTimer();
  callTimer.style.display = 'none';
  linkBox.classList.add('hidden');
  idleControls.classList.remove('hidden');
  activeControls.classList.add('hidden');
  btnCall.disabled = false;
}

function startTimer() {
  stopTimer(); timerSec=0;
  timerIv = setInterval(()=>{ timerSec++; const m=String(Math.floor(timerSec/60)).padStart(2,'0'),s=String(timerSec%60).padStart(2,'0'); callTimer.innerText=`${m}:${s}`; },1000);
}
function stopTimer() { clearInterval(timerIv); timerIv=null; }

updateDisplay();
