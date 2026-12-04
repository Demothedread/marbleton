import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { Matchmaker } from './matchmaker.js';
import { initPhysics } from './sim.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BUFFERED_BYTES = 256 * 1024;

/** Start the HTTP + WebSocket game server. Resolves once listening. */
export async function startServer({ port = 3000, host, config = {} } = {}) {
  await initPhysics();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.static(path.join(root, 'public')));
  app.use('/vendor/three', express.static(path.join(root, 'node_modules/three/build')));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 });
  const matchmaker = new Matchmaker({ config });
  let nextId = 1;

  wss.on('connection', (ws) => {
    const id = `p${nextId++}`;
    let joined = false;

    const send = (msg) => {
      if (ws.readyState !== ws.OPEN) return;
      // Drop real-time snapshots for slow clients instead of buffering unboundedly.
      if (msg.t === 'snap' && ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
      ws.send(JSON.stringify(msg));
    };

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      try {
        if (msg.t === 'join' && !joined) {
          joined = true;
          matchmaker.addPlayer({ id, name: msg.name, send });
        } else if (msg.t === 'input' && joined) {
          matchmaker.handleInput(id, msg);
        } else if (msg.t === 'ping') {
          send({ t: 'pong', c: typeof msg.c === 'number' && Number.isFinite(msg.c) ? msg.c : 0 });
        }
      } catch (err) {
        console.error(`Bad message from ${id}:`, err);
      }
    });

    ws.on('close', () => matchmaker.removePlayer(id));
    ws.on('error', () => ws.terminate());
  });

  const loop = setInterval(() => matchmaker.update(Date.now()), 1000 / matchmaker.cfg.TICK_HZ);

  await new Promise((resolve) => server.listen(port, host, resolve));

  return {
    server,
    matchmaker,
    port: server.address().port,
    close: () =>
      new Promise((resolve) => {
        clearInterval(loop);
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.close(() => resolve());
      }),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { port } = await startServer({ port: Number(process.env.PORT) || 3000, host: process.env.HOST });
  console.log(`Marbleton running at http://localhost:${port}`);
}
