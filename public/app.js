// app.js — NetCall India Dialer
// WebRTC → JsSIP → Asterisk PBX → SIP Trunk → Indian Mobile
// Caller ID shown to recipient: configured in Asterisk extensions.conf (any number)

// ══════════════════════════════════════════════════════════════
// CONFIG — set these to match your Asterisk server
// ══════════════════════════════════════════════════════════════
const CONFIG = {
  // Asterisk WebSocket address (WSS for production, WS for local test)
  // Format: wss://YOUR_SERVER_IP_OR_DOMAIN:8089/ws
  asteriskWS: window.location.protocol === 'https:'
    ? `wss://${window.location.hostname}:8089/ws`
    : `ws://${window.location.hostname}:8088/ws`,

  // SIP extension and password (matches sip.conf [1000])
  sipUser:    '1000',
  sipPass:    'netcall_secret_change_this',
  sipDomain:  window.location.hostname,

  // SIP server (same as Asterisk host)
  sipServer:  window.location.hostname,
};

// ══════════════════════════════════════════════════════════════
// State
// ══════════════════════════════════════════════════════════════
let ua          = null;   // JsSIP UserAgent
let session     = null;   // Active call session
let isMuted     = false;
let callTimerIv = null;
let callSecs    = 0;

// ══════════════════════════════════════════════════════════════
// DOM
// ══════════════════════════════════════════════════════════════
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
const remoteAudio    = document.getElementById('remoteAudio');

// ══════════════════════════════════════════════════════════════
// Number formatting
// ══════════════════════════════════════════════════════════════
function formatIndianDisplay(num) {
  if (!num) return '+91 __ __ __ __ __';
  const d = num.replace(/\D/g, '').slice(0, 10);
  const parts = [];
  if (d.length > 0) parts.push(d.slice(0, 5));
  if (d.length > 5) parts.push(d.slice(5, 10));
  return '+91 ' + parts.join(' ');
}

function validateIndianNumber(num) {
  const d = num.replace(/\D/g, '');
  if (d.length !== 10) return null;
  if (!/^[6-9]/.test(d)) return null; // Indian mobiles start 6-9
  return d;
}

// ══════════════════════════════════════════════════════════════
// Dialpad
// ══════════════════════════════════════════════════════════════
document.querySelectorAll('.dkey').forEach(k => {
  k.addEventListener('click', () => {
    const digit = k.dataset.n;
    if (/\d/.test(digit) && numberInput.value.length < 10) {
      numberInput.value += digit;
      updateDisplay();
    }
  });
});

backspaceBtn.addEventListener('click', () => {
  numberInput.value = numberInput.value.slice(0, -1);
  updateDisplay();
});

let bkHold;
backspaceBtn.addEventListener('mousedown',  () => { bkHold = setTimeout(() => { numberInput.value = ''; updateDisplay(); }, 600); });
backspaceBtn.addEventListener('mouseup',    () => clearTimeout(bkHold));
backspaceBtn.addEventListener('touchstart', (e) => { e.preventDefault(); bkHold = setTimeout(() => { numberInput.value = ''; updateDisplay(); }, 600); });
backspaceBtn.addEventListener('touchend',   () => clearTimeout(bkHold));

numberInput.addEventListener('input', () => {
  numberInput.value = numberInput.value.replace(/\D/g, '').slice(0, 10);
  updateDisplay();
});

function updateDisplay() {
  callNumber.innerText = formatIndianDisplay(numberInput.value);
}

// ══════════════════════════════════════════════════════════════
// JsSIP — WebRTC SIP Client
// ══════════════════════════════════════════════════════════════
function initSIP() {
  JsSIP.debug.disable('JsSIP:*');

  const socket = new JsSIP.WebSocketInterface(CONFIG.asteriskWS);

  ua = new JsSIP.UA({
    sockets:            [socket],
    uri:                `sip:${CONFIG.sipUser}@${CONFIG.sipDomain}`,
    password:           CONFIG.sipPass,
    registrar_server:   `sip:${CONFIG.sipServer}`,
    contact_uri:        `sip:${CONFIG.sipUser}@${CONFIG.sipDomain};transport=ws`,
    authorization_user: CONFIG.sipUser,
    session_timers:     false,
    register:           true,
  });

  ua.on('registered', () => {
    setRegStatus('online', '✓ Ready to call');
  });

  ua.on('unregistered', () => {
    setRegStatus('offline', 'Disconnected');
  });

  ua.on('registrationFailed', (e) => {
    setRegStatus('error', 'Auth failed — check config');
    console.error('SIP registration failed:', e.cause);
  });

  ua.on('connected', () => {
    setRegStatus('offline', 'Registering...');
  });

  ua.on('disconnected', () => {
    setRegStatus('error', 'Server unreachable');
  });

  ua.start();
}

function setRegStatus(type, text) {
  regDot.className = 'reg-dot ' + type;
  regLabel.innerText = text;
}

// ══════════════════════════════════════════════════════════════
// CALL
// ══════════════════════════════════════════════════════════════
btnCall.addEventListener('click', () => {
  const raw   = numberInput.value.trim();
  const valid = validateIndianNumber(raw);

  if (!valid) {
    setCallState('Enter a valid 10-digit Indian mobile number', 'error');
    return;
  }

  if (!ua || !ua.isRegistered()) {
    setCallState('Not connected to server', 'error');
    return;
  }

  placeCall(valid);
});

function placeCall(number) {
  // Dial as 91XXXXXXXXXX — Asterisk extensions.conf handles both formats
  const target = `sip:91${number}@${CONFIG.sipServer}`;

  const options = {
    mediaConstraints: { audio: true, video: false },
    pcConfig: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
      ]
    },
    sessionTimersExpires: 120,
    extraHeaders: [
      `X-Custom-Header: netcall`
    ]
  };

  session = ua.call(target, options);
  bindSessionEvents(session);
  setUI('calling');
  setCallState('Calling...', 'ringing');
}

// ══════════════════════════════════════════════════════════════
// Session Events
// ══════════════════════════════════════════════════════════════
function bindSessionEvents(s) {
  s.on('progress', () => {
    setCallState('Ringing... 📳', 'ringing');
  });

  s.on('accepted', () => {
    setCallState('Connected', 'connected');
    callTimer.style.display = 'block';
    startTimer();
    // Attach remote audio
    const pc = s.connection;
    pc.ontrack = (evt) => {
      remoteAudio.srcObject = evt.streams[0];
    };
  });

  s.on('failed', (e) => {
    const reason = e.cause || 'Call failed';
    const labels = {
      'Busy':          '🔴 Busy',
      'Rejected':      'Call Rejected',
      'No Answer':     'No Answer',
      'Unavailable':   'Unavailable',
      'Not Found':     'Number Not Found',
      'Request Timeout': 'Timeout',
    };
    setCallState(labels[reason] || reason, 'error');
    endCallUI();
  });

  s.on('ended', () => {
    setCallState('Call Ended', '');
    endCallUI();
  });
}

// ══════════════════════════════════════════════════════════════
// HANGUP
// ══════════════════════════════════════════════════════════════
btnHangup.addEventListener('click', () => {
  if (session) {
    try { session.terminate(); } catch (_) {}
    session = null;
  }
  endCallUI();
});

// ══════════════════════════════════════════════════════════════
// MUTE
// ══════════════════════════════════════════════════════════════
btnMute.addEventListener('click', () => {
  if (!session) return;
  isMuted = !isMuted;
  isMuted ? session.mute() : session.unmute();
  btnMute.innerText = isMuted ? '🔇' : '🎤';
  btnMute.classList.toggle('muted', isMuted);
});

// ══════════════════════════════════════════════════════════════
// UI State Helpers
// ══════════════════════════════════════════════════════════════
function setUI(state) {
  if (state === 'calling') {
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
  stopTimer();
  callTimer.style.display = 'none';
  isMuted = false;
  btnMute.innerText = '🎤';
  btnMute.classList.remove('muted');
  setUI('idle');
  remoteAudio.srcObject = null;
}

function setCallState(text, cls) {
  callState.innerText = text;
  callState.className = 'call-state ' + (cls || '');
}

// ══════════════════════════════════════════════════════════════
// Timer
// ══════════════════════════════════════════════════════════════
function startTimer() {
  stopTimer();
  callSecs = 0;
  callTimerIv = setInterval(() => {
    callSecs++;
    const m = String(Math.floor(callSecs / 60)).padStart(2, '0');
    const s = String(callSecs % 60).padStart(2, '0');
    callTimer.innerText = `${m}:${s}`;
  }, 1000);
}

function stopTimer() {
  clearInterval(callTimerIv);
  callTimerIv = null;
}

// ══════════════════════════════════════════════════════════════
// Boot
// ══════════════════════════════════════════════════════════════
updateDisplay();
setRegStatus('offline', 'Connecting...');
initSIP();
