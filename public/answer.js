// answer.js — Callee side  v3.0
// Fixes: working TURN servers, ICE candidate queue, robust state machine

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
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

const params  = new URLSearchParams(location.search);
const roomId  = params.get('room');

let ws, pc, localStream, isMuted = false;
let timerIv, timerSec = 0;
let pendingCandidates = [];
let remoteDescSet = false;

// ── DOM ────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const answerStatus   = $('answerStatus');
const answerControls = $('answerControls');
const activeControls = $('activeControls');
const callTimer      = $('callTimer');
const btnAnswer      = $('btnAnswer');
const btnReject      = $('btnReject');
const btnHangup      = $('btnHangup');
const btnMute        = $('btnMute');
const remoteAudio    = $('remoteAudio');

if (!roomId) {
  answerStatus.innerText = '❌ Invalid call link';
  answerStatus.className = 'call-state error';
} else {
  answerStatus.innerText = 'Tap 📞 to answer the call';
}

btnAnswer.addEventListener('click', async () => {
  answerControls.classList.add('hidden');
  answerStatus.innerText = 'Requesting microphone...';

  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch {
    answerStatus.innerText = '❌ Mic access denied — tap Allow in browser';
    answerStatus.className = 'call-state error';
    answerControls.classList.remove('hidden');
    return;
  }

  answerStatus.innerText = 'Joining call...';
  connectWS();
});

btnReject.addEventListener('click', () => {
  answerStatus.innerText = 'Call declined';
  answerControls.classList.add('hidden');
  if (ws) ws.close();
});

function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.onopen  = () => ws.send(JSON.stringify({ type: 'join', roomId }));
  ws.onerror = () => { answerStatus.innerText = '❌ Server error'; answerStatus.className = 'call-state error'; };
  ws.onclose = () => { if (pc) { answerStatus.innerText = 'Call ended'; cleanup(); } };

  ws.onmessage = async evt => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }

    switch (msg.type) {

      case 'ready': {
        answerStatus.innerText = 'Connected — setting up audio...';
        await setupPeer(msg.initiator);
        break;
      }

      case 'signal': {
        await handleSignal(msg.data);
        break;
      }

      case 'hangup': {
        answerStatus.innerText = 'Caller hung up';
        cleanup();
        break;
      }

      case 'error': {
        answerStatus.innerText = '❌ ' + msg.msg;
        answerStatus.className = 'call-state error';
        break;
      }
    }
  };
}

async function setupPeer(initiator) {
  pendingCandidates = [];
  remoteDescSet = false;

  pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceCandidatePoolSize: 10 });

  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  pc.ontrack = evt => {
    console.log('[callee] Got remote track:', evt.track.kind);
    remoteAudio.srcObject = evt.streams[0];
    remoteAudio.play().catch(() => {});
    answerStatus.innerText = '✅ Connected — talking!';
    answerStatus.className = 'call-state connected';
    callTimer.style.display = 'block';
    activeControls.classList.remove('hidden');
    startTimer();
  };

  pc.onicecandidate = evt => {
    if (evt.candidate) {
      console.log('[callee] ICE candidate:', evt.candidate.type);
      wsSend({ type: 'signal', data: { candidate: evt.candidate } });
    }
  };

  pc.onicegatheringstatechange = () => {
    console.log('[callee] ICE gathering:', pc.iceGatheringState);
  };

  pc.oniceconnectionstatechange = () => {
    const st = pc.iceConnectionState;
    console.log('[callee] ICE connection:', st);
    if (st === 'connected' || st === 'completed') {
      answerStatus.innerText = '✅ Connected — talking!';
      answerStatus.className = 'call-state connected';
      callTimer.style.display = 'block';
      activeControls.classList.remove('hidden');
    }
    if (st === 'failed') {
      answerStatus.innerText = '❌ Audio failed — connection lost';
      pc.restartIce();
    }
    if (st === 'disconnected') {
      answerStatus.innerText = '⚠️ Connection interrupted...';
    }
  };

  pc.onconnectionstatechange = () => {
    console.log('[callee] PC state:', pc.connectionState);
    if (pc.connectionState === 'failed') {
      answerStatus.innerText = '❌ Call failed — try again';
      cleanup();
    }
  };

  if (initiator) {
    const offer = await pc.createOffer({ offerToReceiveAudio: true });
    await pc.setLocalDescription(offer);
    wsSend({ type: 'signal', data: { sdp: pc.localDescription } });
    console.log('[callee] Offer sent');
  }
}

async function handleSignal(data) {
  if (!pc) return;

  if (data.sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    remoteDescSet = true;
    console.log('[callee] Remote desc set, type:', data.sdp.type);

    // Flush queued ICE candidates
    for (const c of pendingCandidates) {
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) {}
    }
    pendingCandidates = [];

    if (data.sdp.type === 'offer') {
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      wsSend({ type: 'signal', data: { sdp: pc.localDescription } });
      console.log('[callee] Answer sent');
    }
  } else if (data.candidate) {
    if (remoteDescSet) {
      try { await pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch (_) {}
    } else {
      pendingCandidates.push(data.candidate);
      console.log('[callee] Queued ICE candidate');
    }
  }
}

btnHangup.addEventListener('click', () => { wsSend({ type: 'hangup' }); cleanup(); });

btnMute.addEventListener('click', () => {
  if (!localStream) return;
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach(t => t.enabled = !isMuted);
  btnMute.innerText = isMuted ? '🔇' : '🎤';
  btnMute.classList.toggle('muted', isMuted);
});

function wsSend(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function cleanup() {
  if (pc) { pc.close(); pc = null; }
  if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  remoteAudio.srcObject = null;
  remoteDescSet = false;
  pendingCandidates = [];
  stopTimer(); callTimer.style.display = 'none';
  activeControls.classList.add('hidden');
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
