// answer.js — Callee side (runs when recipient taps the SMS link)

const ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'turn:openrelay.metered.ca:80',      username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443',     username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
];

const params   = new URLSearchParams(location.search);
const roomId   = params.get('room');

let ws          = null;
let pc          = null;
let localStream = null;
let isMuted     = false;
let timerIv     = null;
let timerSec    = 0;

const answerStatus   = document.getElementById('answerStatus');
const answerControls = document.getElementById('answerControls');
const activeControls = document.getElementById('activeControls');
const callTimer      = document.getElementById('callTimer');
const btnAnswer      = document.getElementById('btnAnswer');
const btnReject      = document.getElementById('btnReject');
const btnHangup      = document.getElementById('btnHangup');
const btnMute        = document.getElementById('btnMute');
const remoteAudio    = document.getElementById('remoteAudio');

if (!roomId) {
  answerStatus.innerText = 'Invalid link';
} else {
  answerStatus.innerText = 'Tap 📞 to answer';
}

btnAnswer.addEventListener('click', async () => {
  answerControls.classList.add('hidden');
  answerStatus.innerText = 'Connecting...';
  answerStatus.className = 'call-state ringing';
  connectWS();
});

btnReject.addEventListener('click', () => {
  answerStatus.innerText = 'Call rejected';
  answerStatus.className = 'call-state error';
  if (ws) ws.close();
});

function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'callee-join', roomId }));
  };

  ws.onmessage = async (evt) => {
    const msg = JSON.parse(evt.data);

    if (msg.type === 'error') {
      answerStatus.innerText = msg.msg;
      answerStatus.className = 'call-state error';
      return;
    }

    if (msg.type === 'start-webrtc') {
      await startWebRTC(msg.initiator);
    }

    if (msg.type === 'signal') {
      await handleSignal(msg.signal);
    }

    if (msg.type === 'hangup') {
      answerStatus.innerText = 'Call Ended';
      answerStatus.className = 'call-state';
      endCall();
    }
  };

  ws.onclose = () => { endCall(); };
}

async function startWebRTC(initiator) {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation:true, noiseSuppression:true }, video: false
    });
  } catch {
    answerStatus.innerText = 'Mic access denied';
    return;
  }

  pc = new RTCPeerConnection({ iceServers: ICE });
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  pc.ontrack = evt => {
    remoteAudio.srcObject = evt.streams[0];
    answerStatus.innerText = 'Connected ✓';
    answerStatus.className = 'call-state connected';
    callTimer.style.display = 'block';
    activeControls.classList.remove('hidden');
    startTimer();
  };

  pc.onicecandidate = evt => {
    if (evt.candidate) wsSend({ type:'signal', signal:{ candidate: evt.candidate } });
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
    if (signal.sdp.type==='offer') {
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      wsSend({ type:'signal', signal:{ sdp: pc.localDescription } });
    }
  } else if (signal.candidate) {
    try { await pc.addIceCandidate(new RTCIceCandidate(signal.candidate)); } catch(_){}
  }
}

btnHangup.addEventListener('click', () => { wsSend({type:'hangup'}); endCall(); });

btnMute.addEventListener('click', () => {
  if (!localStream) return;
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach(t => t.enabled = !isMuted);
  btnMute.innerText = isMuted ? '🔇' : '🎤';
  btnMute.classList.toggle('muted', isMuted);
});

function wsSend(obj) { if (ws && ws.readyState===1) ws.send(JSON.stringify(obj)); }

function endCall() {
  if (pc) { pc.close(); pc=null; }
  if (localStream) { localStream.getTracks().forEach(t=>t.stop()); localStream=null; }
  remoteAudio.srcObject = null;
  stopTimer();
  callTimer.style.display = 'none';
}

function startTimer() {
  timerSec=0;
  timerIv = setInterval(()=>{
    timerSec++;
    const m=String(Math.floor(timerSec/60)).padStart(2,'0'), s=String(timerSec%60).padStart(2,'0');
    callTimer.innerText=`${m}:${s}`;
  },1000);
}
function stopTimer() { clearInterval(timerIv); }
