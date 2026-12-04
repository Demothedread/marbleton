import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { ArenaSim, initPhysics } from '../server/sim.js';
import { makeConfig } from '../server/config.js';

const cfg = makeConfig();
const fixedRng = () => 0;

before(() => initPhysics());

function run(sim, steps, controls = true) {
  for (let i = 0; i < steps; i++) sim.step(controls);
}

test('marbles spawn on and settle onto the platform', () => {
  const sim = new ArenaSim(['a', 'b', 'c'], cfg, fixedRng);
  run(sim, 120);
  assert.deepEqual(sim.aliveIds(), ['a', 'b', 'c']);
  for (const id of sim.aliveIds()) {
    const p = sim.position(id);
    assert.ok(Math.abs(p.y - cfg.MARBLE_RADIUS) < 0.05, `marble ${id} resting at y=${p.y}`);
  }
  sim.dispose();
});

test('input rolls a marble and controls are frozen during countdown', () => {
  const sim = new ArenaSim(['a', 'b'], cfg, fixedRng);
  run(sim, 30);
  const start = { ...sim.position('a') };
  sim.setInput('a', { x: 1, z: 0, dash: false });
  run(sim, 30, false);
  assert.ok(Math.abs(sim.position('a').x - start.x) < 0.05, 'no movement while frozen');
  run(sim, 30, true);
  assert.ok(sim.position('a').x - start.x > 0.5, 'marble moved along +x');
  sim.dispose();
});

test('dash applies a burst of speed with a cooldown', () => {
  const sim = new ArenaSim(['a', 'b'], cfg, fixedRng);
  run(sim, 30);
  sim.setInput('a', { x: 0, z: 1, dash: true });
  sim.step();
  assert.ok(sim.marbles.get('a').body.linvel().z > cfg.DASH_SPEED * 0.8);
  assert.ok(sim.dashCooldown('a') > 0);
  sim.dispose();
});

test('a marble pushed off the edge is eliminated and removed from snapshots', () => {
  const sim = new ArenaSim(['a', 'b'], cfg, fixedRng);
  const body = sim.marbles.get('a').body;
  body.setTranslation({ x: cfg.ARENA_RADIUS + 2, y: 1, z: 0 }, true);
  run(sim, 120);
  assert.equal(sim.isAlive('a'), false);
  assert.deepEqual(sim.aliveIds(), ['b']);
  assert.equal(sim.eliminations[0].id, 'a');
  assert.ok(!sim.snapshot().some(([id]) => id === 'a'));
  sim.dispose();
});

test('crates are dynamic objects that marbles can push', () => {
  const sim = new ArenaSim(['a', 'b'], cfg, fixedRng);
  run(sim, 30);
  const crate = sim.objects.find((o) => o.kind === 'crate');
  const c = crate.body.translation();
  const dir = Math.hypot(c.x, c.z);
  // Place marble just inside the crate (towards the centre) and roll it outward.
  sim.marbles.get('a').body.setTranslation({ x: (c.x / dir) * (dir - 2), y: cfg.MARBLE_RADIUS, z: (c.z / dir) * (dir - 2) }, true);
  sim.setInput('a', { x: c.x / dir, z: c.z / dir, dash: true });
  for (let i = 0; i < 60; i++) {
    sim.setInput('a', { x: c.x / dir, z: c.z / dir, dash: false });
    sim.step();
  }
  const moved = crate.body.translation();
  assert.ok(Math.hypot(moved.x - c.x, moved.z - c.z) > 0.3, 'crate was pushed');
  sim.dispose();
});

test('describe and snapshot expose arena layout and transforms', () => {
  const sim = new ArenaSim(['a', 'b'], cfg, fixedRng);
  const d = sim.describe();
  assert.equal(d.radius, cfg.ARENA_RADIUS);
  assert.equal(d.statics.length, cfg.BUMPER_COUNT);
  assert.equal(d.objects.length, cfg.CRATE_COUNT + 1);
  const snap = sim.snapshot();
  assert.equal(snap.length, 2 + cfg.CRATE_COUNT + 1);
  for (const row of snap) assert.equal(row.length, 8);
  sim.dispose();
});
