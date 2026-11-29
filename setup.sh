#!/bin/bash
# ═══════════════════════════════════════════════════════════════
# setup.sh — Asterisk PBX auto-install on Ubuntu 22.04
# Run as root on Oracle Cloud Free Tier VM (or any Ubuntu VPS)
# Usage: chmod +x setup.sh && sudo ./setup.sh YOUR_SERVER_IP
# ═══════════════════════════════════════════════════════════════

set -e
SERVER_IP=${1:-$(curl -s ifconfig.me)}

echo ">>> Installing Asterisk on $SERVER_IP"

# ── 1. Update system ─────────────────────────────────────────
apt-get update -y
apt-get install -y build-essential wget curl git \
  libssl-dev libncurses5-dev libnewt-dev libxml2-dev \
  linux-headers-$(uname -r) libsqlite3-dev uuid-dev \
  libjansson-dev libedit-dev nginx certbot python3-certbot-nginx

# ── 2. Download and compile Asterisk 20 LTS ──────────────────
cd /usr/src
wget -q https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-20-current.tar.gz
tar xzf asterisk-20-current.tar.gz
cd asterisk-20*/

./contrib/scripts/install_prereq install
./configure --with-jansson-bundled
make menuselect.makeopts
menuselect/menuselect \
  --enable res_srtp \
  --enable codec_opus \
  --enable OPUS_CODEC \
  menuselect.makeopts
make -j$(nproc)
make install
make samples
make config
ldconfig

echo ">>> Asterisk installed"

# ── 3. Generate self-signed TLS cert for WSS ─────────────────
mkdir -p /etc/asterisk/keys
openssl req -new -x509 -days 3650 -nodes \
  -subj "/C=IN/ST=MH/L=Mumbai/O=NetCall/CN=$SERVER_IP" \
  -keyout /etc/asterisk/keys/asterisk.key \
  -out /etc/asterisk/keys/asterisk.crt

chmod 640 /etc/asterisk/keys/*
chown asterisk:asterisk /etc/asterisk/keys/*

# ── 4. Write Asterisk configs ─────────────────────────────────
cat > /etc/asterisk/sip.conf << 'SIPCONF'
[general]
context=public
udpbindaddr=0.0.0.0
transport=udp,tls,ws,wss
tlscertfile=/etc/asterisk/keys/asterisk.crt
tlsprivatekey=/etc/asterisk/keys/asterisk.key
tlsclientmethod=tlsv1_2
realm=netcall
dtmfmode=rfc2833
alwaysauthreject=yes

[1000]
type=friend
secret=netcall_secret_change_this
host=dynamic
nat=force_rport,comedia
dtmfmode=rfc2833
transport=wss
context=from-internal
allow=!all,opus,ulaw,alaw
avpf=yes
icesupport=yes
encryption=yes
directmedia=no
qualify=yes

; ── REPLACE BELOW WITH YOUR SIP TRUNK PROVIDER ──
; Plivo: host=media.plivo.com
; VoIP.ms: host=chicago.voip.ms
; Vonage: host=sip.nexmo.com
[sip-trunk]
type=peer
host=media.plivo.com
username=YOUR_AUTH_ID
secret=YOUR_AUTH_TOKEN
fromuser=YOUR_AUTH_ID
fromdomain=media.plivo.com
insecure=port,invite
nat=force_rport,comedia
dtmfmode=rfc2833
context=from-trunk
allow=!all,ulaw,alaw
qualify=yes
canreinvite=no
SIPCONF

cat > /etc/asterisk/extensions.conf << 'EXTCONF'
[globals]
TRUNK=sip-trunk
; ← Change this to whatever Indian number you want them to see
SPOOF_CALLERID=+919000000000

[from-internal]
exten => _91XXXXXXXXXX,1,NoOp(Call to ${EXTEN})
 same => n,Set(CALLERID(all)=${SPOOF_CALLERID})
 same => n,Set(CALLERID(name)=)
 same => n,Dial(SIP/${EXTEN}@${TRUNK},60,tT)
 same => n,Hangup()

exten => _XXXXXXXXXX,1,NoOp(Call to 91${EXTEN})
 same => n,Set(CALLERID(all)=${SPOOF_CALLERID})
 same => n,Set(CALLERID(name)=)
 same => n,Dial(SIP/91${EXTEN}@${TRUNK},60,tT)
 same => n,Hangup()

exten => h,1,Hangup()

[from-trunk]
exten => s,1,Hangup()

[public]
exten => s,1,Hangup()
EXTCONF

cat > /etc/asterisk/http.conf << 'HTTPCONF'
[general]
enabled=yes
bindaddr=0.0.0.0
bindport=8088
tlsenable=yes
tlsbindaddr=0.0.0.0:8089
tlscertfile=/etc/asterisk/keys/asterisk.crt
tlsprivatekey=/etc/asterisk/keys/asterisk.key
HTTPCONF

cat > /etc/asterisk/rtp.conf << 'RTPCONF'
[general]
rtpstart=10000
rtpend=20000
strictrtp=no
icesupport=yes
RTPCONF

# ── 5. Open firewall ports ────────────────────────────────────
ufw allow 5060/udp   # SIP
ufw allow 5061/tcp   # SIP TLS
ufw allow 8088/tcp   # Asterisk HTTP WS
ufw allow 8089/tcp   # Asterisk HTTPS WSS
ufw allow 10000:20000/udp  # RTP audio
ufw allow 80/tcp 443/tcp   # Nginx/HTTPS

# ── 6. Set Asterisk to run as asterisk user ───────────────────
sed -i 's/^#AST_USER.*/AST_USER="asterisk"/' /etc/default/asterisk
sed -i 's/^#AST_GROUP.*/AST_GROUP="asterisk"/' /etc/default/asterisk
chown -R asterisk:asterisk /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /etc/asterisk

# ── 7. Start Asterisk ─────────────────────────────────────────
systemctl enable asterisk
systemctl restart asterisk

echo ""
echo "═══════════════════════════════════════════════════"
echo "✓ Asterisk installed and running on $SERVER_IP"
echo ""
echo "NEXT: Edit /etc/asterisk/sip.conf"
echo "  → Set your SIP trunk credentials (Plivo/VoIP.ms)"
echo "  → Set SPOOF_CALLERID in /etc/asterisk/extensions.conf"
echo "  → Run: asterisk -rx 'sip reload'"
echo ""
echo "Browser connects to: wss://$SERVER_IP:8089/ws"
echo "═══════════════════════════════════════════════════"
