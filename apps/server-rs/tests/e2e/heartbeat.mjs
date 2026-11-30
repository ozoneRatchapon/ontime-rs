// Plan 017, 2b: a room slows its heartbeat to a safety net while every screen
// counts by itself, and brings it back the moment one does not.
//
//   node heartbeat.mjs http://127.0.0.1:8787
const base = process.argv[2] ?? 'http://127.0.0.1:8787';
const room = 'beat-' + Math.random().toString(36).slice(2, 10);
const prefixed = `${base}/r/${room}`;

let failed = false;
const check = (label, ok, detail = '') => {
  if (!ok) failed = true;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : ` -> ${detail}`}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const api = (method, path, body) =>
  fetch(`${prefixed}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => (r.status === 204 ? null : r.json()));

/** A socket and the runtime-data packets it hears. */
async function screen() {
  const ws = new WebSocket(base.replace(/^http/, 'ws') + `/ws?room=${room}`);
  const packets = [];
  ws.addEventListener('message', (e) => {
    const p = JSON.parse(e.data);
    if (p.tag === 'runtime-data') packets.push(Date.now());
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('socket error')));
    setTimeout(() => reject(new Error('connect timeout')), 10000);
  });
  return { ws, packets };
}
/** How many packets arrive in `ms`. */
const heard = async (packets, ms) => {
  const from = packets.length;
  await wait(ms);
  return packets.length - from;
};

const list = await api('POST', '/data/rundowns', { title: '__beat__' });
const rid = list.rundowns.filter((r) => r.title === '__beat__').pop().id;
await api('POST', `/data/rundowns/${rid}/load`);
await api('POST', `/data/rundowns/${rid}/entry`, { title: 'BEAT_A', duration: 1_800_000 });

const a = await screen();
a.ws.send(JSON.stringify({ tag: 'start', payload: undefined }));
await wait(500);

console.log('== a screen that has not said it counts by itself ==');
{
  const n = await heard(a.packets, 5000);
  check(`gets the 1 s heartbeat (${n} in 5 s)`, n >= 3 && n <= 7);
}

console.log('== once it says it counts by itself ==');
a.ws.send(JSON.stringify({ tag: 'client-set', payload: { engine: true } }));
await wait(1500);
{
  const n = await heard(a.packets, 6000);
  check(`the room falls quiet (${n} in 6 s)`, n === 0);
}

console.log('== a second screen that counts on the server ==');
const b = await screen();
await wait(500);
{
  const n = await heard(a.packets, 4000);
  check(`brings the heartbeat back at once (${n} in 4 s)`, n >= 2);
}
b.ws.close();
// the next beat finds only the counting screen and steps down again
await wait(2500);
{
  const n = await heard(a.packets, 5000);
  check(`and when it leaves, quiet again (${n} in 5 s)`, n === 0);
}

console.log('== a pause is counted by the screen too ==');
a.ws.send(JSON.stringify({ tag: 'pause', payload: undefined }));
await wait(1500);
{
  const n = await heard(a.packets, 5000);
  check(`no heartbeat while paused (${n} in 5 s)`, n === 0);
}

a.ws.send(JSON.stringify({ tag: 'stop', payload: undefined }));
await wait(300);
a.ws.close();
await api('POST', '/data/rundowns/default/load');
await api('DELETE', `/data/rundowns/${rid}`);

console.log(failed ? '\nSOME CHECKS FAILED' : '\nALL CHECKS PASSED');
process.exit(failed ? 1 : 0);
