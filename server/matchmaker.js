import { makeConfig } from './config.js';
import { ArenaSim } from './sim.js';

const COLORS = ['#ff5a5f', '#3fa7ff', '#ffd23f', '#5ce07a', '#c77dff', '#ff8c42', '#2ee6d6', '#ff6fb5'];

export function sanitizeName(name, fallback) {
  const clean = (typeof name === 'string' ? name : '')
    .replace(/[^\p{L}\p{N} _.-]/gu, '')
    .trim()
    .slice(0, 16);
  return clean || fallback;
}

function clampAxis(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
}

/** Normalise untrusted client input into { x, z, dash } with |(x, z)| <= 1. */
export function sanitizeInput(raw) {
  let x = clampAxis(raw?.x);
  let z = clampAxis(raw?.z);
  const len = Math.hypot(x, z);
  if (len > 1) {
    x /= len;
    z /= len;
  }
  return { x, z, dash: raw?.dash === true };
}

/**
 * Tournament-style matchmaker ("winner stays on").
 *
 * - New players enter the waiting room (a FIFO queue).
 * - Open arenas are filled from the queue (2-4 players). Arenas holding a champion are filled first.
 * - Once an arena has 2+ players it starts after a short fill window (immediately at 4).
 * - When a round ends the winner stays in the arena as champion and new challengers join them;
 *   losers go back to the queue and are dropped into a *different* game (they may not rejoin the
 *   arena they just lost in until REMATCH_AVOID_MS has passed, which only matters when nobody else
 *   is around).
 * - Champions left waiting alone are merged into another open arena to keep matchmaking fast.
 *
 * Time is injected via update(now) so the whole flow can be tested deterministically.
 */
export class Matchmaker {
  constructor({ config = {}, now = Date.now, rng = Math.random } = {}) {
    this.cfg = makeConfig(config);
    this.rng = rng;
    this.players = new Map();
    this.queue = []; // player ids, FIFO
    this.arenas = new Map();
    this.nextArenaId = 1;
    this.colorIndex = 0;
    this.lastLobbyAt = -Infinity;
    this.lastNow = now();
  }

  // ---------------------------------------------------------------- players

  addPlayer({ id, name, send }) {
    if (this.players.has(id)) return this.players.get(id);
    const player = {
      id,
      name: sanitizeName(name, `Marble-${String(id).slice(-4)}`),
      color: COLORS[this.colorIndex++ % COLORS.length],
      send,
      arenaId: null,
      avoidArenaId: null,
      avoidUntil: 0,
      queuedAt: this.lastNow,
      wins: 0,
      streak: 0,
      bestStreak: 0,
    };
    this.players.set(id, player);
    player.send({ t: 'you', id, name: player.name, color: player.color });
    this.#enqueue(player, this.lastNow, 'joined');
    this.broadcastLobby(this.lastNow);
    return player;
  }

  removePlayer(id) {
    const player = this.players.get(id);
    if (!player) return;
    this.players.delete(id);
    const qi = this.queue.indexOf(id);
    if (qi !== -1) this.queue.splice(qi, 1);

    const arena = this.arenas.get(player.arenaId);
    if (arena) {
      arena.playerIds = arena.playerIds.filter((pid) => pid !== id);
      if (arena.championId === id) arena.championId = null;
      arena.sim?.removePlayer(id);
      if (arena.playerIds.length === 0) {
        this.#closeArena(arena);
      } else if (arena.state === 'countdown' && arena.playerIds.length < this.cfg.MIN_PLAYERS) {
        // Not enough opponents left to play: back to waiting for challengers.
        arena.sim.dispose();
        arena.sim = null;
        arena.state = 'open';
        this.#refreshReady(arena, this.lastNow);
        this.#sendArena(arena);
      } else {
        if (arena.state === 'open') this.#refreshReady(arena, this.lastNow);
        this.#sendArena(arena);
      }
    }
    this.broadcastLobby(this.lastNow);
  }

  handleInput(id, raw) {
    const player = this.players.get(id);
    const arena = player && this.arenas.get(player.arenaId);
    if (arena?.sim) arena.sim.setInput(id, sanitizeInput(raw));
  }

  // ------------------------------------------------------------------- loop

  update(now) {
    this.lastNow = now;
    for (const arena of [...this.arenas.values()]) this.#updateArena(arena, now);
    this.#matchmake(now);
    if (now - this.lastLobbyAt >= this.cfg.LOBBY_BROADCAST_MS) this.broadcastLobby(now);
  }

  #updateArena(arena, now) {
    if (arena.state === 'countdown' || arena.state === 'playing') {
      this.#stepSim(arena, now, arena.state === 'playing');
      if (arena.state === 'countdown' && now >= arena.stateEndsAt) {
        arena.state = 'playing';
        arena.stateEndsAt = now + this.cfg.ROUND_MS;
        this.#sendArena(arena);
      } else if (arena.state === 'playing') {
        const alive = arena.sim.aliveIds();
        if (alive.length <= 1) this.#endRound(arena, now);
        else if (now >= arena.stateEndsAt) this.#endRound(arena, now);
      }
      if (arena.sim && now - arena.lastSnapshotAt >= 1000 / this.cfg.SNAPSHOT_HZ) {
        arena.lastSnapshotAt = now;
        this.#sendSnapshot(arena, now);
      }
    } else if (arena.state === 'results' && now >= arena.stateEndsAt) {
      this.#finishResults(arena, now);
    }
  }

  #stepSim(arena, now, controls) {
    const stepMs = 1000 / this.cfg.TICK_HZ;
    let steps = 0;
    while (now - arena.lastStepAt >= stepMs && steps < this.cfg.MAX_STEPS_PER_UPDATE) {
      arena.sim.step(controls);
      arena.lastStepAt += stepMs;
      steps++;
    }
    // Drop any backlog rather than spiralling if the server stalls.
    if (now - arena.lastStepAt >= stepMs) arena.lastStepAt = now;
  }

  #endRound(arena, now) {
    const sim = arena.sim;
    const alive = sim.aliveIds().filter((id) => arena.playerIds.includes(id));
    let winnerId = null;
    let reason;
    if (alive.length === 1) {
      winnerId = alive[0];
      reason = sim.eliminations.length > 0 && arena.playerIds.length === 1 ? 'forfeit' : 'knockout';
    } else if (alive.length > 1) {
      // Time-out: the marble holding the centre wins.
      alive.sort((a, b) => sim.distanceFromCenter(a) - sim.distanceFromCenter(b));
      winnerId = alive[0];
      reason = 'time';
    } else {
      // Everyone fell: the last marble standing wins.
      const remaining = sim.eliminations.filter((e) => arena.playerIds.includes(e.id));
      winnerId = remaining.length ? remaining[remaining.length - 1].id : null;
      reason = 'last-fall';
    }

    for (const pid of arena.playerIds) {
      const p = this.players.get(pid);
      if (!p) continue;
      if (pid === winnerId) {
        p.wins++;
        p.streak++;
        p.bestStreak = Math.max(p.bestStreak, p.streak);
      } else {
        p.streak = 0;
      }
    }

    this.#sendSnapshot(arena, now);
    arena.state = 'results';
    arena.stateEndsAt = now + this.cfg.RESULT_MS;
    arena.championId = winnerId;
    const winner = this.players.get(winnerId);
    const msg = {
      t: 'result',
      arenaId: arena.id,
      round: arena.round,
      winnerId,
      winnerName: winner?.name ?? null,
      streak: winner?.streak ?? 0,
      reason,
    };
    for (const pid of arena.playerIds) this.players.get(pid)?.send(msg);
    this.#sendArena(arena);
  }

  #finishResults(arena, now) {
    arena.sim?.dispose();
    arena.sim = null;
    const losers = arena.playerIds.filter((pid) => pid !== arena.championId);
    arena.playerIds = arena.playerIds.filter((pid) => pid === arena.championId);
    arena.state = 'open';
    for (const pid of losers) {
      const p = this.players.get(pid);
      if (!p) continue;
      p.avoidArenaId = arena.id;
      p.avoidUntil = now + this.cfg.REMATCH_AVOID_MS;
      this.#enqueue(p, now, 'lost');
    }
    if (arena.playerIds.length === 0) {
      this.#closeArena(arena);
    } else {
      this.#refreshReady(arena, now);
      this.#sendArena(arena);
    }
  }

  // ------------------------------------------------------------ matchmaking

  #canJoin(player, arena, now) {
    return !(player.avoidArenaId === arena.id && now < player.avoidUntil);
  }

  #openArenas() {
    return [...this.arenas.values()]
      .filter((a) => a.state === 'open' && a.playerIds.length < this.cfg.MAX_PLAYERS)
      .sort((a, b) => (b.championId ? 1 : 0) - (a.championId ? 1 : 0) || a.id - b.id);
  }

  #matchmake(now) {
    const { MIN_PLAYERS, MAX_PLAYERS } = this.cfg;

    // 1. Challengers join waiting champions / open arenas first.
    for (const arena of this.#openArenas()) {
      for (let i = 0; i < this.queue.length && arena.playerIds.length < MAX_PLAYERS; ) {
        const p = this.players.get(this.queue[i]);
        if (this.#canJoin(p, arena, now)) {
          this.queue.splice(i, 1);
          this.#join(p, arena, now);
        } else {
          i++;
        }
      }
    }

    // 2. Remaining queued players form brand new games (balanced, 2-4 each).
    while (this.queue.length >= MIN_PLAYERS) {
      const n = this.queue.length;
      const take = n >= MAX_PLAYERS + MIN_PLAYERS ? MAX_PLAYERS : n > MAX_PLAYERS ? Math.ceil(n / 2) : n;
      const arena = this.#createArena(now);
      for (const pid of this.queue.splice(0, take)) this.#join(this.players.get(pid), arena, now);
    }

    // 3. A champion left alone too long moves into another open arena.
    for (const arena of this.#openArenas()) {
      if (arena.playerIds.length !== 1 || now - arena.loneSince < this.cfg.MERGE_LONE_MS) continue;
      const target = this.#openArenas().find((a) => a !== arena && a.playerIds.length > 0);
      if (!target) continue;
      const p = this.players.get(arena.playerIds[0]);
      arena.playerIds = [];
      this.#closeArena(arena);
      this.#join(p, target, now);
    }

    // 4. Start any arena that is full or whose fill window has elapsed.
    for (const arena of this.arenas.values()) {
      if (arena.state !== 'open' || arena.playerIds.length < MIN_PLAYERS) continue;
      if (arena.playerIds.length >= MAX_PLAYERS || now - arena.readySince >= this.cfg.FILL_WINDOW_MS) {
        this.#startCountdown(arena, now);
      }
    }
  }

  #createArena(now) {
    const arena = {
      id: this.nextArenaId++,
      state: 'open',
      playerIds: [],
      championId: null,
      round: 0,
      readySince: null,
      loneSince: now,
      stateEndsAt: 0,
      sim: null,
      lastStepAt: now,
      lastSnapshotAt: -Infinity,
    };
    this.arenas.set(arena.id, arena);
    return arena;
  }

  #closeArena(arena) {
    arena.sim?.dispose();
    arena.sim = null;
    this.arenas.delete(arena.id);
  }

  #join(player, arena, now) {
    player.arenaId = arena.id;
    arena.playerIds.push(player.id);
    this.#refreshReady(arena, now);
    this.#sendArena(arena);
  }

  #refreshReady(arena, now) {
    const n = arena.playerIds.length;
    if (n >= this.cfg.MIN_PLAYERS) {
      arena.readySince ??= now;
    } else {
      arena.readySince = null;
      arena.loneSince = now;
    }
  }

  #enqueue(player, now, reason) {
    player.arenaId = null;
    player.queuedAt = now;
    if (!this.queue.includes(player.id)) this.queue.push(player.id);
    player.send({ t: 'queued', reason, avoidArenaId: reason === 'lost' ? player.avoidArenaId : null });
  }

  #startCountdown(arena, now) {
    arena.round++;
    arena.sim = new ArenaSim(arena.playerIds, this.cfg, this.rng);
    arena.state = 'countdown';
    arena.stateEndsAt = now + this.cfg.COUNTDOWN_MS;
    arena.lastStepAt = now;
    arena.lastSnapshotAt = -Infinity;
    this.#sendArena(arena);
  }

  // -------------------------------------------------------------- messaging

  #sendArena(arena) {
    const msg = {
      t: 'arena',
      id: arena.id,
      state: arena.state,
      round: arena.round,
      championId: arena.championId,
      msLeft: Math.max(0, arena.stateEndsAt - this.lastNow),
      players: arena.playerIds.map((pid) => {
        const p = this.players.get(pid);
        return { id: pid, name: p.name, color: p.color, wins: p.wins, streak: p.streak };
      }),
      map: arena.sim ? arena.sim.describe() : null,
    };
    for (const pid of arena.playerIds) this.players.get(pid)?.send(msg);
  }

  #sendSnapshot(arena, now) {
    const sim = arena.sim;
    const msg = {
      t: 'snap',
      arenaId: arena.id,
      round: arena.round,
      st: arena.state,
      ts: Math.round(sim.time * 1000),
      msLeft: Math.max(0, arena.stateEndsAt - now),
      alive: sim.aliveIds(),
      b: sim.snapshot(),
    };
    for (const pid of arena.playerIds) {
      const p = this.players.get(pid);
      if (p) p.send({ ...msg, dashCd: Math.round(sim.dashCooldown(pid) * 1000) });
    }
  }

  lobbyState() {
    return {
      online: this.players.size,
      queue: this.queue.map((pid) => this.players.get(pid).name),
      arenas: [...this.arenas.values()].map((a) => ({
        id: a.id,
        state: a.state,
        round: a.round,
        champion: this.players.get(a.championId)?.name ?? null,
        players: a.playerIds.map((pid) => {
          const p = this.players.get(pid);
          return { name: p.name, streak: p.streak };
        }),
      })),
      leaders: [...this.players.values()]
        .filter((p) => p.bestStreak > 0)
        .sort((a, b) => b.bestStreak - a.bestStreak || b.wins - a.wins)
        .slice(0, 5)
        .map((p) => ({ name: p.name, best: p.bestStreak, wins: p.wins })),
    };
  }

  broadcastLobby(now) {
    this.lastLobbyAt = now;
    const lobby = this.lobbyState();
    for (const p of this.players.values()) {
      const queuePos = this.queue.indexOf(p.id);
      p.send({
        t: 'lobby',
        ...lobby,
        you: {
          arenaId: p.arenaId,
          queuePos: queuePos === -1 ? null : queuePos + 1,
          wins: p.wins,
          streak: p.streak,
          best: p.bestStreak,
        },
      });
    }
  }
}
