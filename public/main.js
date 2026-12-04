import * as THREE from 'three';

const $ = (id) => document.getElementById(id);
const INTERP_DELAY_MS = 100;
const INPUT_INTERVAL_MS = 50;
const DASH_COOLDOWN_MS = 1200;

// ------------------------------------------------------------------ renderer

const renderer = new THREE.WebGLRenderer({ canvas: $('game'), antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color('#0d1020');
scene.fog = new THREE.Fog('#0d1020', 35, 70);

const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
const cameraHome = new THREE.Vector3(0, 23, 14);
camera.position.copy(cameraHome);
const lookTarget = new THREE.Vector3();

scene.add(new THREE.HemisphereLight('#bcd4ff', '#1a1030', 1.1));
const sun = new THREE.DirectionalLight('#ffffff', 2.2);
sun.position.set(8, 20, 6);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -15, right: 15, top: 15, bottom: -15, near: 1, far: 50 });
scene.add(sun);

const arenaGroup = new THREE.Group();
scene.add(arenaGroup);

const youRing = new THREE.Mesh(
  new THREE.TorusGeometry(0.9, 0.06, 8, 32),
  new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.8 }),
);
youRing.rotation.x = Math.PI / 2;
youRing.visible = false;
scene.add(youRing);

function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  // Pull the camera back on narrow screens so the whole arena width fits.
  const halfFovX = Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect);
  const needed = 13 / Math.tan(halfFovX);
  camera.position.copy(cameraHome).multiplyScalar(Math.max(1, needed / cameraHome.length()));
  const dist = camera.position.length();
  scene.fog.near = dist + 10;
  scene.fog.far = dist + 45;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

// --------------------------------------------------------------------- scene

const meshes = new Map(); // body id -> Object3D
let sceneKey = null;

function disposeGroup(group) {
  group.traverse((o) => {
    o.geometry?.dispose();
    if (o.material) {
      o.material.map?.dispose();
      o.material.dispose();
    }
  });
  group.clear();
}

function makeLabel(text, color) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.font = 'bold 34px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 6;
  ctx.strokeStyle = 'rgba(0,0,0,0.75)';
  ctx.strokeText(text, 128, 32);
  ctx.fillStyle = color;
  ctx.fillText(text, 128, 32);
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthTest: false, transparent: true }),
  );
  sprite.scale.set(3, 0.75, 1);
  sprite.renderOrder = 10;
  return sprite;
}

function addPlatform(radius) {
  const platform = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius * 0.9, 1, 64),
    new THREE.MeshStandardMaterial({ color: '#2a3566', roughness: 0.7 }),
  );
  platform.position.y = -0.5;
  platform.receiveShadow = true;
  arenaGroup.add(platform);

  const rim = new THREE.Mesh(
    new THREE.TorusGeometry(radius, 0.08, 8, 96),
    new THREE.MeshBasicMaterial({ color: '#ff5a5f' }),
  );
  rim.rotation.x = Math.PI / 2;
  arenaGroup.add(rim);

  const centre = new THREE.Mesh(
    new THREE.RingGeometry(1.6, 1.8, 48),
    new THREE.MeshBasicMaterial({ color: '#ffd23f', transparent: true, opacity: 0.5 }),
  );
  centre.rotation.x = -Math.PI / 2;
  centre.position.y = 0.01;
  arenaGroup.add(centre);
}

function buildIdle() {
  if (sceneKey === 'idle') return;
  sceneKey = 'idle';
  disposeGroup(arenaGroup);
  meshes.clear();
  snaps.length = 0;
  addPlatform(11);
}

function buildArena(key, map, players, championId) {
  sceneKey = key;
  disposeGroup(arenaGroup);
  meshes.clear();
  snaps.length = 0;
  clockOffset = null;
  addPlatform(map.radius);

  for (const s of map.statics) {
    if (s.kind !== 'bumper') continue;
    const [r, h] = s.size;
    const bumper = new THREE.Mesh(
      new THREE.CylinderGeometry(r, r, h, 24),
      new THREE.MeshStandardMaterial({ color: '#ff6fb5', emissive: '#5a1038', roughness: 0.3 }),
    );
    bumper.position.set(...s.pos);
    bumper.castShadow = true;
    arenaGroup.add(bumper);
  }

  for (const o of map.objects) {
    let mesh;
    if (o.kind === 'crate') {
      mesh = new THREE.Mesh(
        new THREE.BoxGeometry(...o.size),
        new THREE.MeshStandardMaterial({ color: '#c58b4a', roughness: 0.8 }),
      );
    } else {
      mesh = new THREE.Mesh(
        new THREE.SphereGeometry(o.size[0], 32, 16),
        new THREE.MeshStandardMaterial({ color: '#8a8f9c', roughness: 0.9, flatShading: true }),
      );
    }
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.visible = false;
    arenaGroup.add(mesh);
    meshes.set(o.id, mesh);
  }

  for (const p of players) {
    const marble = new THREE.Mesh(
      new THREE.SphereGeometry(map.marbleRadius, 32, 16),
      new THREE.MeshStandardMaterial({ color: p.color, roughness: 0.15, metalness: 0.2 }),
    );
    // A stripe so rolling is visible.
    const stripe = new THREE.Mesh(
      new THREE.TorusGeometry(map.marbleRadius * 0.99, 0.05, 6, 32),
      new THREE.MeshBasicMaterial({ color: '#ffffff' }),
    );
    marble.add(stripe);
    marble.castShadow = true;
    marble.visible = false;
    arenaGroup.add(marble);
    meshes.set(p.id, marble);

    const label = makeLabel(`${p.id === championId ? '👑 ' : ''}${p.name}`, p.id === myId ? '#ffffff' : p.color);
    label.visible = false;
    arenaGroup.add(label);
    meshes.set(`label:${p.id}`, label);
  }
}

// -------------------------------------------------------- network & state

let ws = null;
let myId = null;
let myName = '';
let arena = null; // latest 'arena' message
let deadline = 0; // performance.now() at which the current arena phase ends
let alive = new Set();
let dashCd = 0;
let lastQueued = null;
let lastResult = null;
let bannerUntil = 0;
let clockOffset = null;
const snaps = []; // { time, bodies: Map }

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect() {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  ws = new WebSocket(url);
  $('conn').textContent = 'connecting…';
  ws.addEventListener('open', () => {
    $('conn').textContent = 'connected';
    send({ t: 'join', name: myName });
  });
  ws.addEventListener('message', (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    if (typeof msg?.t === 'string' && Object.hasOwn(handlers, msg.t)) handlers[msg.t](msg);
  });
  ws.addEventListener('close', () => {
    $('conn').textContent = 'disconnected — reconnecting…';
    arena = null;
    buildIdle();
    setTimeout(connect, 1500);
  });
}

const handlers = {
  you(msg) {
    myId = msg.id;
  },
  queued(msg) {
    arena = null;
    lastQueued = msg;
    buildIdle();
  },
  arena(msg) {
    arena = msg;
    deadline = performance.now() + msg.msLeft;
    if (msg.map) {
      const key = `${msg.id}:${msg.round}`;
      if (key !== sceneKey) {
        buildArena(key, msg.map, msg.players, msg.championId);
        alive = new Set(msg.players.map((p) => p.id));
      }
    } else if (msg.state === 'open') {
      buildIdle();
    }
  },
  snap(msg) {
    if (`${msg.arenaId}:${msg.round}` !== sceneKey) return;
    const now = performance.now();
    const est = now - msg.ts;
    // Track the smallest observed latency, drifting slowly to absorb clock skew.
    clockOffset = clockOffset === null || est < clockOffset ? est : clockOffset + (est - clockOffset) * 0.02;
    snaps.push({ time: msg.ts + clockOffset, bodies: new Map(msg.b.map((row) => [row[0], row])) });
    if (snaps.length > 60) snaps.shift();
    alive = new Set(msg.alive);
    dashCd = msg.dashCd ?? 0;
    deadline = now + msg.msLeft;
  },
  result(msg) {
    lastResult = msg;
    bannerUntil = performance.now() + 2500;
  },
  lobby(msg) {
    renderLobby(msg);
  },
  pong(msg) {
    $('conn').textContent = `ping ${Math.round(performance.now() - msg.c)} ms`;
  },
};

setInterval(() => send({ t: 'ping', c: performance.now() }), 2000);

// ------------------------------------------------------------------ lobby UI

function li(text, extra) {
  const el = document.createElement('li');
  el.textContent = text;
  if (extra) {
    const span = document.createElement('span');
    span.className = 'state';
    span.textContent = extra;
    el.append(span);
  }
  return el;
}

function renderLobby(msg) {
  const you = msg.you;
  $('me').textContent = `Wins ${you.wins} · streak ${you.streak} · best ${you.best}`;
  $('queue-count').textContent = `(${msg.queue.length})`;
  $('queue').replaceChildren(...(msg.queue.length ? msg.queue.map((n) => li(n)) : [li('empty')]));
  $('arenas').replaceChildren(
    ...(msg.arenas.length
      ? msg.arenas.map((a) =>
          li(
            a.players.map((p) => (p.name === a.champion ? `👑${p.name}` : p.name)).join(' vs '),
            `#${a.id} ${a.state}${a.round ? ` r${a.round}` : ''}`,
          ),
        )
      : [li('none yet')]),
  );
  $('leaders').replaceChildren(...msg.leaders.map((l) => li(`${l.name} — ${l.best}`, `${l.wins} wins`)));
  lobbyQueuePos = you.queuePos;
}
let lobbyQueuePos = null;

// ------------------------------------------------------------------- status

const fmt = (ms) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function updateHud(now) {
  const msLeft = Math.max(0, deadline - now);
  let status = '';
  let banner = '';
  let timer = '';

  if (!arena) {
    status =
      lastQueued?.reason === 'lost'
        ? 'Knocked out — dropping you into a new game…'
        : `Waiting room${lobbyQueuePos ? ` · #${lobbyQueuePos} in line` : ''} — finding opponents…`;
  } else if (arena.state === 'open') {
    const champ = arena.championId === myId;
    if (arena.players.length < 2) {
      status = champ ? '👑 You won! Holding the arena — waiting for challengers…' : 'Waiting for opponents…';
    } else {
      status = `${arena.players.length} players found — match starting…`;
    }
  } else if (arena.state === 'countdown') {
    status = `Round ${arena.round} · ${arena.players.map((p) => p.name).join(' vs ')}`;
    banner = String(Math.max(1, Math.ceil(msLeft / 1000)));
  } else if (arena.state === 'playing') {
    timer = fmt(msLeft);
    status = alive.has(myId) ? 'Knock them off the platform!' : 'Knocked out — spectating';
    if (msLeft > arena.msLeft - 800 && msLeft > 0) banner = 'GO!';
  } else if (arena.state === 'results') {
    status = 'Round over';
  }

  if (lastResult && now < bannerUntil) {
    const how = { time: ' (closest to centre)', forfeit: ' (forfeit)', 'last-fall': ' (last to fall)' }[lastResult.reason] ?? '';
    banner = lastResult.winnerId === myId ? `YOU WIN!${how}` : `${lastResult.winnerName ?? 'Nobody'} wins${how}`;
  }

  $('status').textContent = status;
  $('banner').textContent = banner;
  $('timer').textContent = timer;
  $('dash-fill').style.width = `${(1 - Math.min(1, dashCd / DASH_COOLDOWN_MS)) * 100}%`;
}

// -------------------------------------------------------------------- input

const keys = new Set();
let dashQueued = false;
let pointer = null; // { id, x0, y0, x, y, t0 }

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  keys.add(e.code);
  if (e.code === 'Space' && !e.repeat) dashQueued = true;
  if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
});
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => keys.clear());

const canvas = $('game');
canvas.addEventListener('pointerdown', (e) => {
  pointer = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, t0: performance.now() };
});
canvas.addEventListener('pointermove', (e) => {
  if (pointer?.id === e.pointerId) Object.assign(pointer, { x: e.clientX, y: e.clientY });
});
const endPointer = (e) => {
  if (pointer?.id !== e.pointerId) return;
  const moved = Math.hypot(pointer.x - pointer.x0, pointer.y - pointer.y0);
  if (moved < 12 && performance.now() - pointer.t0 < 250) dashQueued = true;
  pointer = null;
};
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

function readInput() {
  // The camera looks toward -z, so "up" on screen is -z in the world.
  let x = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
  let z = (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0) - (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0);
  if (pointer) {
    const dx = pointer.x - pointer.x0;
    const dy = pointer.y - pointer.y0;
    const len = Math.hypot(dx, dy);
    if (len > 12) {
      x = dx / len;
      z = dy / len;
    }
  }
  const len = Math.hypot(x, z);
  if (len > 1) {
    x /= len;
    z /= len;
  }
  return { x, z };
}

setInterval(() => {
  if (!arena || (arena.state !== 'countdown' && arena.state !== 'playing')) {
    dashQueued = false;
    return;
  }
  const { x, z } = readInput();
  send({ t: 'input', x, z, dash: dashQueued });
  dashQueued = false;
}, INPUT_INTERVAL_MS);

// ------------------------------------------------------------------- render

const qa = new THREE.Quaternion();
const qb = new THREE.Quaternion();

function applySnapshots(now) {
  if (snaps.length === 0) return;
  const renderTime = now - INTERP_DELAY_MS;
  let i = snaps.length - 1;
  while (i > 0 && snaps[i - 1].time > renderTime) i--;
  const s1 = snaps[i];
  const s0 = i > 0 ? snaps[i - 1] : s1;
  const span = s1.time - s0.time;
  const alpha = span > 0 ? Math.min(1, Math.max(0, (renderTime - s0.time) / span)) : 1;
  // Drop snapshots we no longer need.
  if (i > 1) snaps.splice(0, i - 1);

  for (const [id, mesh] of meshes) {
    if (id.startsWith('label:')) continue;
    const a = s0.bodies.get(id);
    const b = s1.bodies.get(id);
    if (!a || !b) {
      const only = alpha < 0.5 ? a : b;
      mesh.visible = !!only;
      if (only) {
        mesh.position.set(only[1], only[2], only[3]);
        mesh.quaternion.set(only[4], only[5], only[6], only[7]);
      }
      continue;
    }
    mesh.visible = true;
    mesh.position.set(a[1] + (b[1] - a[1]) * alpha, a[2] + (b[2] - a[2]) * alpha, a[3] + (b[3] - a[3]) * alpha);
    qa.set(a[4], a[5], a[6], a[7]);
    qb.set(b[4], b[5], b[6], b[7]);
    mesh.quaternion.slerpQuaternions(qa, qb, alpha);
  }

  for (const [id, mesh] of meshes) {
    if (!id.startsWith('label:')) continue;
    const marble = meshes.get(id.slice(6));
    mesh.visible = marble.visible;
    mesh.position.set(marble.position.x, marble.position.y + 1.4, marble.position.z);
  }
}

function frame() {
  const now = performance.now();
  applySnapshots(now);

  const mine = meshes.get(myId);
  youRing.visible = !!mine?.visible;
  if (mine?.visible) {
    youRing.position.set(mine.position.x, 0.03, mine.position.z);
    lookTarget.lerp(new THREE.Vector3(mine.position.x * 0.2, 0, mine.position.z * 0.2), 0.05);
  } else {
    lookTarget.lerp(new THREE.Vector3(), 0.05);
  }
  if (sceneKey === 'idle') arenaGroup.rotation.y += 0.002;
  else arenaGroup.rotation.y = 0;
  camera.lookAt(lookTarget);

  updateHud(now);
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

buildIdle();
requestAnimationFrame(frame);

// --------------------------------------------------------------------- join

$('name').value = localStorage.getItem('marbleton:name') ?? '';
$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  myName = $('name').value.trim();
  localStorage.setItem('marbleton:name', myName);
  $('join').hidden = true;
  $('hud').hidden = false;
  connect();
});
