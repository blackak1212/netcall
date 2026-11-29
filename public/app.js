// app.js — NetCall India
// Uses Plivo Browser SDK for WebRTC voice to Indian mobile numbers
// Caller ID shown to recipient: set by SPOOF_CALLERID env var on server

// Plivo Browser SDK loaded via CDN in index.html
let plivoClient = null;
let activeCallUUID = null;
let isMuted  = false;
let timerIv  = null;
let timerSec = 0;
let pollIv   = null;

// ── DOM ──────────────────────────────────────────────────────────
const numberInput    = document.getElementById('numberInput');
const callNumber     = document.getElementById('callNumber');
const callState      = document.getElementById('callState');
const callTimer      = document.getElementById('callTimer');
const btnCall        = document.getElementById('btnCall');
const btnHangup      = document.getElementById('btnHangup');
const btnMute        = document.getElementById('btnMute');
const backspaceBtn   = document.getElementById('backspaceBtn');
const idleControls   = document.getElementById('idleControls');
const activeControls = document.getElementById('activeControls');
const regDot         = document.getElementById('regStatus');
const regLabel       = document.getElementById('regLabel');

// ── Number helpers ───────────────────────────────────────────────
function formatDisplay(num) {
  if (!num) return '+91 __ __ __ __ __';
  const d = num.replace(/\D/g, '').slice(0, 10);
  return '+91 ' + (d.slice(0, 5) + (d.length > 5 ? ' ' + d.slice(5) : ''));
}

function isValidIndian(num) {
  const d = num.replace(/\D/g, '');
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

// ── Dialpad ──────────────────────────────────────────────────────
document.querySelectorAll('.dkey').forEach(k => {
  k.addEventListener('click', () => {
    if (/\d/.test(k.dataset.n) && numberInput.value.length < 10) {
      numberInput.value += k.dataset.n;
      updateDisplay();
    }
  });
});

backspaceBtn.addEventListener('click', () => {
  numberInput.value = numberInput.value.slice(0, -1);
  updateDisplay();
});

let bkHold;
backspaceBtn.addEventListener('mousedown', () => {
  bkHold = setTimeout(() => { numberInput.value = ''; updateDisplay(); }, 600);
});
backspaceBtn.addEventListener('mouseup', () => clearTimeout(bkHold));

numberInput.addEventListener('input', () => {
  numberInput.value = numberInput.value.replace(/\D/g, '').slice(0, 10);
  updateDisplay();
});

function updateDisplay() {
  callNumber.innerText = formatDisplay(numberInput.value);
}

// ── Init Plivo SDK ───────────────────────────────────────────────
async function initPlivo() {
  setReg('offline', 'Connecting to server...');

  try {
    const res  = await fetch('/api/health');
    const data = await res.json();

    if (!data.configured) {
      setReg('error', 'Server needs Plivo credentials');
      return;
    }
  } catch (e) {
    setReg('error', 'Server unreachable');
    return;
  }

  // Plivo browser SDK requires a token from server
  try {
    const r   = await fetch('/api/token');
    const tok = await r.json();

    if (!tok.token) {
      setReg('error', 'Token error — check server config');
      return;
    }

    // Initialize Plivo Phone object
    plivoClient = new Plivo.Phone();
    plivoClient.setRingTone(false);
    plivoClient.setRingToneBack(false);

    plivoClient.on('onLogin', () => {
      setReg('online', '✓ Ready — Enter Indian Number');
    });

    plivoClient.on('onLoginFailed', () => {
      setReg('error', 'Auth failed');
    });

    plivoClient.on('onCallRemoteRinging', () => {
      setStatus('Ringing... 📳', 'ringing');
    });

    plivoClient.on('onCallAnswered', () => {
      setStatus('Connected', 'connected');
      callTimer.style.display = 'block';
      startTimer();
    });

    plivoClient.on('onCallTerminated', () => {
      setStatus('Call Ended', '');
      endCallUI();
    });

    plivoClient.on('onCallFailed', (cause) => {
      const msg = {
        'BUSY':          '🔴 Busy',
        'REJECTED':      'Call Rejected',
        'NO_ANSWER':     'No Answer',
        'USER_DENIED_MEDIA_ACCESS': 'Mic Permission Denied',
      }[cause] || 'Call Failed';
      setStatus(msg, 'error');
      endCallUI();
    });

    plivoClient.login(tok.username, tok.token);

  } catch (err) {
    setReg('error', 'Init failed: ' + err.message);
  }
}

// ── CALL ─────────────────────────────────────────────────────────
btnCall.addEventListener('click', async () => {
  const valid = isValidIndian(numberInput.value);
  if (!valid) {
    setStatus('Enter valid 10-digit Indian number', 'error');
    return;
  }

  if (!plivoClient) {
    setStatus('Not connected — reload page', 'error');
    return;
  }

  setUI('active');
  setStatus('Initiating call...', 'ringing');

  try {
    // POST to our server which calls Plivo REST API
    // Server applies SPOOF_CALLERID from env variable
    const res  = await fetch('/api/call', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ to: valid }),
    });
    const data = await res.json();

    if (!res.ok) {
      setStatus('❌ ' + (data.error || 'Call failed'), 'error');
      endCallUI();
      return;
    }

    activeCallUUID = data.request_uuid || data.call_uuid || null;
    setStatus('Ringing... 📳', 'ringing');

    // Poll status every 2s
    if (activeCallUUID) {
      pollIv = setInterval(() => pollCallStatus(activeCallUUID), 2000);
    }

  } catch (err) {
    setStatus('❌ ' + err.message, 'error');
    endCallUI();
  }
});

async function pollCallStatus(uuid) {
  try {
    const res  = await fetch(`/api/status/${uuid}`);
    const data = await res.json();
    const st   = data.call_state || data.status || '';

    if (st === 'ANSWER') {
      clearInterval(pollIv);
      setStatus('Connected', 'connected');
      callTimer.style.display = 'block';
      startTimer();
    } else if (['HANGUP', 'FAILED', 'BUSY', 'NO_ANSWER'].includes(st)) {
      clearInterval(pollIv);
      setStatus(st === 'HANGUP' ? 'Call Ended' : st, '');
      endCallUI();
    }
  } catch (_) {}
}

// ── HANGUP ───────────────────────────────────────────────────────
btnHangup.addEventListener('click', async () => {
  if (activeCallUUID) {
    fetch(`/api/hangup/${activeCallUUID}`, { method: 'POST' }).catch(() => {});
  }
  if (plivoClient) {
    try { plivoClient.hangup(); } catch (_) {}
  }
  endCallUI();
});

// ── MUTE ─────────────────────────────────────────────────────────
btnMute.addEventListener('click', () => {
  if (!plivoClient) return;
  isMuted = !isMuted;
  isMuted ? plivoClient.mute() : plivoClient.unmute();
  btnMute.innerText = isMuted ? '🔇' : '🎤';
  btnMute.classList.toggle('muted', isMuted);
});

// ── UI helpers ───────────────────────────────────────────────────
function setReg(type, text) {
  regDot.className = 'reg-dot ' + type;
  regLabel.innerText = text;
}

function setStatus(text, cls) {
  callState.innerText = text;
  callState.className = 'call-state ' + (cls || '');
}

function setUI(state) {
  if (state === 'active') {
    idleControls.classList.add('hidden');
    activeControls.classList.remove('hidden');
    btnCall.disabled = true;
  } else {
    idleControls.classList.remove('hidden');
    activeControls.classList.add('hidden');
    btnCall.disabled = false;
  }
}

function endCallUI() {
  clearInterval(pollIv);
  stopTimer();
  callTimer.style.display = 'none';
  isMuted = false;
  btnMute.innerText = '🎤';
  btnMute.classList.remove('muted');
  activeCallUUID = null;
  setUI('idle');
}

function startTimer() {
  stopTimer();
  timerSec = 0;
  timerIv  = setInterval(() => {
    timerSec++;
    const m = String(Math.floor(timerSec / 60)).padStart(2, '0');
    const s = String(timerSec % 60).padStart(2, '0');
    callTimer.innerText = `${m}:${s}`;
  }, 1000);
}

function stopTimer() {
  clearInterval(timerIv);
  timerIv = null;
}

// ── Boot ─────────────────────────────────────────────────────────
updateDisplay();
initPlivo();
