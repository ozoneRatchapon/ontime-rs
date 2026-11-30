// The editor's over/under keeps moving between packets (plan 017, 2a).
//
// The room's heartbeat is set to a minute, so the server stays silent while a
// pause goes on. The pause adds to the offset second by second; only the
// browser's engine can show that, from `_engine.offsetClock`. Without it the
// figure would stand still until the next packet.
//
// Run with ./run.sh (see there); BROWSER_APP, BROWSER_API and ADMIN_PASSWORD
// override the local defaults.
import { launch } from './support.mjs';
const app = process.env.BROWSER_APP ?? 'http://localhost:4199';
const api = process.env.BROWSER_API ?? 'http://127.0.0.1:8788';
const password = process.env.ADMIN_PASSWORD ?? 'admin-e2e';
const room = `ui-offset-${Math.random().toString(36).slice(2, 8)}`;
let failed = false;
const check = (label, ok, detail = '') => {
  if (!ok) failed = true;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` ${detail}`}`);
};
const note = (label, value) => console.log(`  ..   ${label}: ${value}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const login = await fetch(`${api}/admin/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ password }),
});
const master = login.ok ? (await login.json()).token : null;
const auth = master ? { Authorization: `Bearer ${master}` } : {};
const call = (path, { method = 'GET', body } = {}) =>
  fetch(`${api}/r/${room}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...auth },
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => r.json().catch(() => null));

// a minute between packets: the longest the server allows
const settings = await call('/data/settings', { method: 'POST', body: { heartbeatMs: 60_000 } });
check('the heartbeat is a minute', (await call('/data/settings')).heartbeatMs === 60_000, JSON.stringify(settings));

const created = await call('/data/rundowns', { method: 'POST', body: { title: 'Offset' } });
const rundown = created.rundowns.find((r) => r.title === 'Offset').id;
await call(`/data/rundowns/${rundown}/entry`, {
  method: 'POST',
  body: { id: 'ev-a', type: 'event', cue: '1', title: 'Keynote', duration: 1_800_000 },
});
await call(`/data/rundowns/${rundown}/load`, { method: 'POST' });
await call('/api/start');
await wait(1000);
await call('/api/pause');

/** "+00:05" or "-01:02:03" on screen, as signed seconds; null when not a time. */
const seconds = (text) => {
  const trimmed = text.trim();
  const sign = trimmed.startsWith('-') ? -1 : 1;
  const parts = trimmed.replace(/^[-+]/, '').split(':').map(Number);
  if (parts.length < 2 || parts.some(Number.isNaN)) return null;
  return sign * parts.reduce((total, part) => total * 60 + part, 0);
};

const browser = await launch();
/** Prints what the page saw; replaced once the page exists. */
let report = async () => {};
try {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const packets = [];
  // kept for the report printed on failure: the one failing production run
  // (plan 017) left nothing to say why the engine was not driving
  const evidence = [];
  const started = Date.now();
  const record = (kind, text) => evidence.push(`+${Date.now() - started}ms ${kind} ${String(text).slice(0, 300)}`);
  page.on('console', (message) => record(`console.${message.type()}`, message.text()));
  page.on('pageerror', (error) => record('pageerror', error.stack ?? error.message));
  page.on('websocket', (socket) => {
    record('ws.open', new URL(socket.url()).pathname);
    socket.on('close', () => record('ws.close', ''));
    socket.on('framesent', (frame) => record('ws.sent', frame.payload));
    socket.on('framereceived', (frame) => {
      if (typeof frame.payload !== 'string') return;
      if (frame.payload.includes('"runtime-data"')) packets.push(Date.now());
      record('ws.received', frame.payload);
    });
  });
  page.on('close', () => record('page.close', ''));
  report = async () => {
    if (!failed) return;
    const status = await page.evaluate(() => window.__ontimeTimerEngine?.status()).catch((error) => error.message);
    console.log(`  --   engine status: ${JSON.stringify(status)}`);
    console.log(`  --   last ${Math.min(evidence.length, 80)} of ${evidence.length} page events:`);
    evidence.slice(-80).forEach((line) => console.log(`       ${line}`));
  };
  await page.goto(`${app}/editor?room=${room}`);
  const offset = page.getByTestId('offset').first();
  await offset.waitFor({ timeout: 20000 });
  await wait(1500);

  const startPackets = packets.length;
  const first = seconds(await offset.innerText());
  await wait(5000);
  const second = seconds(await offset.innerText());
  const quiet = packets.length - startPackets;
  note('over/under, 5 s apart while paused', `${first} → ${second}`);
  note('runtime-data packets in between', quiet);

  check('the editor shows the offset', first !== null && second !== null, `(${first}, ${second})`);
  check('no packet arrived meanwhile, so only the engine could move it', quiet === 0, `(${quiet})`);
  // shown as how far behind (negative) or ahead; the pause adds to the debt
  const moved = first !== null && second !== null ? Math.abs(second - first) : 0;
  check(`it moved with the pause (${moved} s in 5 s)`, moved >= 4 && moved <= 6);

  const status = await page.evaluate(() => window.__ontimeTimerEngine?.status());
  check('the engine is driving', status?.driving === true, JSON.stringify(status));

  // plan 017, 2b: back to the default beat, the editor's own word that it
  // counts by itself is what keeps the room quiet
  await call('/data/settings', { method: 'POST', body: { heartbeatMs: 1_000 } });
  await call('/api/start');
  await wait(2500);
  const playingFrom = packets.length;
  await wait(5000);
  const playingQuiet = packets.length - playingFrom;
  note('runtime-data packets in 5 s while playing at a 1 s heartbeat', playingQuiet);
  check('the editor said it counts by itself, so the room stays quiet', playingQuiet === 0, `(${playingQuiet})`);
  await call('/api/stop');
} catch (error) {
  check('the run finished', false, error.message);
} finally {
  await report();
  await browser.close();
  if (master) await fetch(`${api}/admin/rooms/${room}`, { method: 'DELETE', headers: auth });
}

process.exit(failed ? 1 : 0);
