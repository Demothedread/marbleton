import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../server/index.js';

let srv;
let base;

before(async () => {
  srv = await startServer({ port: 0, host: '127.0.0.1', config: { FILL_WINDOW_MS: 100, COUNTDOWN_MS: 200 } });
  base = `127.0.0.1:${srv.port}`;
});
after(() => srv.close());

function client(name) {
  const ws = new WebSocket(`ws://${base}/ws`);
  const messages = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data);
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.pred(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  const opened = new Promise((resolve) => ws.once('open', resolve)).then(() => ws.send(JSON.stringify({ t: 'join', name })));
  return {
    ws,
    messages,
    opened,
    waitFor(pred, ms = 3000) {
      const hit = messages.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error('timed out waiting for message')), ms);
      });
    },
  };
}

test('serves the HTML5 client and three.js', async () => {
  const page = await fetch(`http://${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<canvas id="game">/);
  const three = await fetch(`http://${base}/vendor/three/three.module.js`);
  assert.equal(three.status, 200);
  const traversal = await fetch(`http://${base}/vendor/three/..%2f..%2f..%2fpackage.json`);
  assert.equal(traversal.status, 404);
});

test('two websocket players are matched and receive physics snapshots', async () => {
  const a = client('Alice');
  const b = client('Bob');
  await Promise.all([a.opened, b.opened]);

  const youA = await a.waitFor((m) => m.t === 'you');
  assert.equal(youA.name, 'Alice');
  await a.waitFor((m) => m.t === 'queued');

  const arenaA = await a.waitFor((m) => m.t === 'arena' && m.state === 'countdown');
  assert.deepEqual(arenaA.players.map((p) => p.name).sort(), ['Alice', 'Bob']);
  assert.ok(arenaA.map.objects.length > 0);

  await a.waitFor((m) => m.t === 'arena' && m.state === 'playing');
  a.ws.send(JSON.stringify({ t: 'input', x: 1, z: 0, dash: true }));
  const snap = await a.waitFor((m) => m.t === 'snap' && m.st === 'playing');
  assert.ok(snap.b.some(([id]) => id === youA.id));

  // Bob leaves: Alice wins by forfeit and holds the arena.
  b.ws.close();
  const result = await a.waitFor((m) => m.t === 'result');
  assert.equal(result.winnerId, youA.id);
  assert.equal(result.reason, 'forfeit');

  const lobby = await a.waitFor((m) => m.t === 'lobby' && m.leaders.length > 0);
  assert.equal(lobby.leaders[0].name, 'Alice');
  a.ws.close();
});

test('malformed messages are ignored', async () => {
  const c = client('Carol');
  await c.opened;
  c.ws.send('not json');
  c.ws.send(JSON.stringify(null));
  c.ws.send(JSON.stringify({ t: 'input', x: 'boom' }));
  // Objects that cannot be coerced to primitives must not crash the server.
  const evil = { toString: 1, valueOf: 1 };
  c.ws.send(JSON.stringify({ t: 'ping', c: evil }));
  c.ws.send(JSON.stringify({ t: 'input', x: evil, z: evil }));
  const d = client(evil);
  await d.opened;
  assert.equal((await d.waitFor((m) => m.t === 'you')).name.startsWith('Marble-'), true);
  d.ws.close();
  c.ws.send(JSON.stringify({ t: 'ping', c: 5 }));
  const pong = await c.waitFor((m) => m.t === 'pong' && m.c !== 0);
  assert.equal(pong.c, 5);
  c.ws.close();
});
