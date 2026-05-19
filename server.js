const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { exec } = require('child_process');
const os = require('os');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const state = {
  tvIP: process.env.TV_IP || '',
  connected: false,
  cursor: { x: 960, y: 540 },
  screen: {
    w: parseInt(process.env.SCREEN_W || '1920'),
    h: parseInt(process.env.SCREEN_H || '1080'),
  },
  busy: false,
  pendingMove: null,
};

function adb(args) {
  return new Promise((resolve, reject) => {
    exec(`adb ${args}`, { timeout: 8000 }, (err, stdout, stderr) => {
      if (err) reject((stderr || err.message).trim());
      else resolve(stdout.trim());
    });
  });
}

async function flushMove(ws) {
  if (!state.pendingMove || state.busy) return;
  state.busy = true;
  const { dx, dy } = state.pendingMove;
  state.pendingMove = null;
  try {
    await adb(`-s ${state.tvIP}:5555 shell input mouse move ${dx} ${dy}`);
  } catch (e) {
    send(ws, { type: 'error', message: String(e) });
  } finally {
    state.busy = false;
    if (state.pendingMove) flushMove(ws);
  }
}

function send(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

const KEYS = {
  power:    'KEYCODE_POWER',
  back:     'KEYCODE_BACK',
  home:     'KEYCODE_HOME',
  recent:   'KEYCODE_APP_SWITCH',
  up:       'KEYCODE_DPAD_UP',
  down:     'KEYCODE_DPAD_DOWN',
  left:     'KEYCODE_DPAD_LEFT',
  right:    'KEYCODE_DPAD_RIGHT',
  select:   'KEYCODE_DPAD_CENTER',
  volup:    'KEYCODE_VOLUME_UP',
  voldown:  'KEYCODE_VOLUME_DOWN',
  mute:     'KEYCODE_VOLUME_MUTE',
  play:     'KEYCODE_MEDIA_PLAY_PAUSE',
  next:     'KEYCODE_MEDIA_NEXT',
  prev:     'KEYCODE_MEDIA_PREVIOUS',
  rewind:   'KEYCODE_MEDIA_REWIND',
  ff:       'KEYCODE_MEDIA_FAST_FORWARD',
  settings: 'KEYCODE_SETTINGS',
  search:   'KEYCODE_SEARCH',
};

wss.on('connection', (ws) => {
  send(ws, { type: 'status', connected: state.connected, tvIP: state.tvIP });

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    try {
      if (msg.type === 'connect') {
        const ip = (msg.ip || '').trim();
        if (!ip) return;
        try {
          await adb(`disconnect ${ip}:5555`).catch(() => {});
          const out = await adb(`connect ${ip}:5555`);
          state.connected = out.toLowerCase().includes('connected');
          if (state.connected) {
            state.tvIP = ip;
            state.cursor = {
              x: Math.floor(state.screen.w / 2),
              y: Math.floor(state.screen.h / 2),
            };
          }
        } catch (e) {
          state.connected = false;
        }
        send(ws, { type: 'status', connected: state.connected, tvIP: state.tvIP });
        return;
      }

      if (msg.type === 'disconnect') {
        if (state.tvIP) await adb(`disconnect ${state.tvIP}:5555`).catch(() => {});
        state.connected = false;
        send(ws, { type: 'status', connected: false, tvIP: state.tvIP });
        return;
      }

      if (!state.connected) {
        send(ws, { type: 'error', message: 'Not connected to TV' });
        return;
      }

      const dev = `-s ${state.tvIP}:5555`;

      switch (msg.type) {
        case 'key': {
          const kc = KEYS[msg.key];
          if (kc) await adb(`${dev} shell input keyevent ${kc}`);
          break;
        }
        case 'move': {
          const dx = Math.round(msg.dx);
          const dy = Math.round(msg.dy);
          if (dx === 0 && dy === 0) break;
          state.cursor.x = Math.max(0, Math.min(state.screen.w, state.cursor.x + dx));
          state.cursor.y = Math.max(0, Math.min(state.screen.h, state.cursor.y + dy));
          if (state.pendingMove) {
            state.pendingMove.dx += dx;
            state.pendingMove.dy += dy;
          } else {
            state.pendingMove = { dx, dy };
          }
          flushMove(ws);
          break;
        }
        case 'tap': {
          const cx = Math.round(state.cursor.x);
          const cy = Math.round(state.cursor.y);
          await adb(`${dev} shell input mouse tap ${cx} ${cy}`);
          break;
        }
        case 'scroll': {
          const cx = Math.round(state.cursor.x);
          const cy = Math.round(state.cursor.y);
          const sdx = Math.round(msg.dx || 0);
          const sdy = Math.round(msg.dy || 0);
          await adb(`${dev} shell input scroll ${cx} ${cy} ${sdx} ${sdy}`);
          break;
        }
        case 'text': {
          if (!msg.text) break;
          // Escape for ADB shell: spaces → %s, strip shell-special chars
          const safe = msg.text
            .replace(/\s+/g, '%s')
            .replace(/['"\\`$&;|<>(){}[\]!#*?~^]/g, '');
          if (safe) await adb(`${dev} shell input text '${safe}'`);
          break;
        }
      }
    } catch (e) {
      send(ws, { type: 'error', message: String(e) });
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  const ifaces = Object.values(os.networkInterfaces()).flat();
  const ips = ifaces
    .filter((i) => i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);

  console.log('\nTV Remote server started');
  console.log(`  Local:   http://localhost:${PORT}`);
  ips.forEach((ip) => console.log(`  Network: http://${ip}:${PORT}  <-- open this on your phone`));
  console.log('\nMake sure ADB is in your PATH and your TV has network debugging enabled.\n');
});
