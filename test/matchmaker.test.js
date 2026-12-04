import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { Matchmaker, sanitizeInput, sanitizeName } from '../server/matchmaker.js';
import { initPhysics } from '../server/sim.js';

before(() => initPhysics());

const CONFIG = {
  FILL_WINDOW_MS: 1000,
  COUNTDOWN_MS: 1000,
  ROUND_MS: 5000,
  RESULT_MS: 500,
  REMATCH_AVOID_MS: 4000,
  MERGE_LONE_MS: 1000,
};

function setup(config = {}) {
  let t = 0;
  const mm = new Matchmaker({ config: { ...CONFIG, ...config }, now: () => t, rng: () => 0 });
  const inbox = new Map();
  const api = {
    mm,
    inbox,
    get now() {
      return t;
    },
    add(id) {
      inbox.set(id, []);
      mm.addPlayer({ id, name: id, send: (m) => inbox.get(id).push(m) });
    },
    /** Advance the fake clock in 1/60s ticks, like the real server loop. */
    advance(ms) {
      const end = t + ms;
      while (t < end) {
        t = Math.min(end, t + 1000 / 60);
        mm.update(t);
      }
    },
    arenaOf(id) {
      return mm.arenas.get(mm.players.get(id).arenaId);
    },
    knockOut(id) {
      const arena = api.arenaOf(id);
      arena.sim.marbles.get(id).body.setTranslation({ x: 50, y: -50, z: 0 }, true);
    },
    last(id, type) {
      return inbox.get(id).filter((m) => m.t === type).at(-1);
    },
  };
  return api;
}

test('a lone player waits in the waiting room', () => {
  const g = setup();
  g.add('a');
  g.advance(3000);
  assert.deepEqual(g.mm.queue, ['a']);
  assert.equal(g.mm.arenas.size, 0);
  assert.equal(g.last('a', 'queued').reason, 'joined');
  assert.equal(g.last('a', 'lobby').you.queuePos, 1);
});

test('two players are matched rapidly and play after a short fill window and countdown', () => {
  const g = setup();
  g.add('a');
  g.add('b');
  g.advance(20);
  const arena = g.arenaOf('a');
  assert.ok(arena);
  assert.equal(arena, g.arenaOf('b'));
  assert.equal(arena.state, 'open');
  g.advance(1000);
  assert.equal(arena.state, 'countdown');
  g.advance(1000);
  assert.equal(arena.state, 'playing');
  assert.ok(g.last('a', 'snap'), 'snapshots are streamed');
  assert.ok(g.last('a', 'arena').map, 'clients receive the arena layout');
});

test('four players start immediately; five are split into balanced games', () => {
  const g = setup();
  for (const id of ['a', 'b', 'c', 'd']) g.add(id);
  g.advance(20);
  assert.equal(g.arenaOf('a').state, 'countdown');
  assert.equal(g.arenaOf('a').playerIds.length, 4);

  const h = setup();
  for (const id of ['a', 'b', 'c', 'd', 'e']) h.add(id);
  h.advance(20);
  const sizes = [...h.mm.arenas.values()].map((a) => a.playerIds.length).sort();
  assert.deepEqual(sizes, [2, 3]);
});

test('winner stays on, losers drop into a different game, newcomers challenge the champion', () => {
  const g = setup();
  for (const id of ['a', 'b', 'c', 'd']) g.add(id);
  g.advance(20);
  const arena = g.arenaOf('a');
  g.advance(1000); // countdown
  assert.equal(arena.state, 'playing');

  for (const id of ['b', 'c', 'd']) g.knockOut(id);
  g.advance(100);
  assert.equal(arena.state, 'results');
  const result = g.last('a', 'result');
  assert.equal(result.winnerId, 'a');
  assert.equal(result.reason, 'knockout');
  assert.equal(g.mm.players.get('a').streak, 1);

  g.add('e'); // a newcomer arrives while results are shown
  g.advance(500);

  // Champion keeps the arena, the newcomer joins them.
  assert.equal(g.arenaOf('a'), arena);
  assert.equal(arena.championId, 'a');
  assert.deepEqual(arena.playerIds.sort(), ['a', 'e']);

  // Losers were dropped together into a brand new game, not back with the champion.
  for (const id of ['b', 'c', 'd']) {
    const other = g.arenaOf(id);
    assert.ok(other, `${id} placed in a game`);
    assert.notEqual(other.id, arena.id);
    assert.equal(g.inbox.get(id).filter((m) => m.t === 'queued').at(-1).reason, 'lost');
  }

  // The champion's next round starts quickly with the new challenger.
  g.advance(1000);
  assert.equal(arena.state, 'countdown');
  assert.equal(arena.round, 2);
});

test('a loser joins a different waiting champion rather than the one who beat them', () => {
  // Cap arenas at 2 so four players form two separate games.
  const h = setup({ MAX_PLAYERS: 2 });
  for (const id of ['a', 'b', 'c', 'd']) h.add(id);
  h.advance(20);
  const arenaAB = h.arenaOf('a');
  const arenaCD = h.arenaOf('c');
  assert.notEqual(arenaAB, arenaCD);
  h.advance(1000);
  h.knockOut('b');
  h.knockOut('d');
  h.advance(600);
  // b lost in a's arena, d lost in c's arena: each loser goes to the other champion.
  assert.equal(h.arenaOf('b'), arenaCD);
  assert.equal(h.arenaOf('d'), arenaAB);
});

test('with nobody else around, a rematch is only allowed after the avoid window', () => {
  const g = setup();
  g.add('a');
  g.add('b');
  g.advance(2100);
  const arena = g.arenaOf('a');
  assert.equal(arena.state, 'playing');
  g.knockOut('b');
  g.advance(600);
  assert.equal(arena.state, 'open');
  assert.deepEqual(g.mm.queue, ['b']);
  g.advance(2000);
  assert.deepEqual(g.mm.queue, ['b'], 'loser is not thrown straight back at the champion');
  g.advance(2000);
  assert.deepEqual(arena.playerIds.sort(), ['a', 'b']);
});

test('lone champions are merged so they are not left waiting', () => {
  const g = setup({ MAX_PLAYERS: 2, REMATCH_AVOID_MS: 60000 });
  for (const id of ['a', 'b', 'c', 'd']) g.add(id);
  g.advance(2100);
  g.knockOut('b');
  g.knockOut('d');
  g.advance(100);
  // Both losers leave instead of re-queueing.
  g.mm.removePlayer('b');
  g.mm.removePlayer('d');
  g.advance(500);
  assert.equal(g.mm.arenas.size, 2);
  g.advance(1100);
  assert.equal(g.mm.arenas.size, 1);
  assert.equal(g.arenaOf('a'), g.arenaOf('c'));
});

test('time-out is won by the marble closest to the centre', () => {
  const g = setup();
  g.add('a');
  g.add('b');
  g.advance(2100);
  const arena = g.arenaOf('a');
  arena.sim.marbles.get('b').body.setTranslation({ x: 0.5, y: 0.6, z: 0.5 }, true);
  g.advance(5000);
  const result = g.last('a', 'result');
  assert.equal(result.reason, 'time');
  assert.equal(result.winnerId, 'b');
});

test('a disconnect mid-round forfeits to the remaining player', () => {
  const g = setup();
  g.add('a');
  g.add('b');
  g.advance(2100);
  g.mm.removePlayer('b');
  g.advance(50);
  const result = g.last('a', 'result');
  assert.equal(result.winnerId, 'a');
  assert.equal(result.reason, 'forfeit');
  g.advance(600);
  assert.equal(g.arenaOf('a').state, 'open');
});

test('a disconnect during countdown returns the arena to waiting', () => {
  const g = setup();
  g.add('a');
  g.add('b');
  g.advance(1100);
  assert.equal(g.arenaOf('a').state, 'countdown');
  g.mm.removePlayer('b');
  assert.equal(g.arenaOf('a').state, 'open');
  assert.equal(g.arenaOf('a').sim, null);
});

test('inputs and names are sanitised', () => {
  assert.deepEqual(sanitizeInput({ x: 5, z: 0, dash: 'yes' }), { x: 1, z: 0, dash: false });
  const d = sanitizeInput({ x: 1, z: 1, dash: true });
  assert.ok(Math.abs(Math.hypot(d.x, d.z) - 1) < 1e-9);
  assert.deepEqual(sanitizeInput({ x: 'NaN', z: null }), { x: 0, z: 0, dash: false });
  assert.equal(sanitizeName('<script>alert(1)</script>', 'x'), 'scriptalert1scri');
  assert.equal(sanitizeName('   ', 'fallback'), 'fallback');
  assert.equal(sanitizeName({ toString: 1 }, 'fallback'), 'fallback');
  assert.deepEqual(sanitizeInput({ x: { toString: 1, valueOf: 1 }, z: '1' }), { x: 0, z: 0, dash: false });
});
