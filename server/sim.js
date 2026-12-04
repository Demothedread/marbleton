import RAPIER from '@dimforge/rapier3d-compat';

let ready = null;

/** Initialise the Rapier WASM module once. Must be awaited before creating an ArenaSim. */
export function initPhysics() {
  ready ??= RAPIER.init();
  return ready;
}

const round3 = (v) => Math.round(v * 1000) / 1000;

/**
 * Server-authoritative physics for one round in one arena: a circular platform,
 * one marble per player, pushable crates, a heavy boulder and bouncy bumpers.
 * Marbles knocked off the platform are eliminated.
 */
export class ArenaSim {
  constructor(playerIds, cfg, rng = Math.random) {
    this.cfg = cfg;
    this.dt = 1 / cfg.TICK_HZ;
    this.time = 0; // simulated seconds
    this.world = new RAPIER.World({ x: 0, y: cfg.GRAVITY, z: 0 });
    this.world.timestep = this.dt;
    this.marbles = new Map(); // id -> { body, alive, input, dashReadyAt }
    this.objects = []; // dynamic props: { id, kind, size, body, gone }
    this.statics = []; // static props for the client: { kind, size, pos }
    this.eliminations = []; // [{ id, t }] in order of elimination

    const R = cfg.ARENA_RADIUS;
    const spin = rng() * Math.PI * 2;

    // Platform: top surface at y = 0.
    const platform = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.5, 0));
    this.world.createCollider(RAPIER.ColliderDesc.cylinder(0.5, R).setFriction(0.9), platform);

    // Bumpers: fixed, very bouncy posts near the rim.
    for (let i = 0; i < cfg.BUMPER_COUNT; i++) {
      const a = spin + (i / cfg.BUMPER_COUNT) * Math.PI * 2;
      const pos = [Math.cos(a) * R * 0.75, 0.6, Math.sin(a) * R * 0.75];
      const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(...pos));
      this.world.createCollider(
        RAPIER.ColliderDesc.cylinder(0.6, 0.8)
          .setRestitution(1.4)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max),
        body,
      );
      this.statics.push({ kind: 'bumper', size: [0.8, 1.2], pos: pos.map(round3) });
    }

    // Crates: light enough to shove into opponents.
    for (let i = 0; i < cfg.CRATE_COUNT; i++) {
      const a = spin + Math.PI / cfg.CRATE_COUNT + (i / cfg.CRATE_COUNT) * Math.PI * 2;
      const body = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(Math.cos(a) * R * 0.35, 0.6, Math.sin(a) * R * 0.35)
          .setLinearDamping(0.3)
          .setAngularDamping(0.3)
          .setCcdEnabled(true),
      );
      this.world.createCollider(RAPIER.ColliderDesc.cuboid(0.6, 0.6, 0.6).setDensity(0.6).setFriction(0.6), body);
      this.objects.push({ id: `c${i}`, kind: 'crate', size: [1.2, 1.2, 1.2], body, gone: false });
    }

    // Boulder: a heavy rolling ball in the middle.
    const boulder = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 1.1, 0).setLinearDamping(0.2).setCcdEnabled(true),
    );
    this.world.createCollider(RAPIER.ColliderDesc.ball(1.1).setDensity(0.8).setRestitution(0.3), boulder);
    this.objects.push({ id: 'b0', kind: 'boulder', size: [1.1], body: boulder, gone: false });

    // Marbles on a spawn ring, evenly spaced.
    const n = playerIds.length;
    playerIds.forEach((id, i) => {
      const a = spin + Math.PI / 4 + (i / n) * Math.PI * 2;
      const body = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(Math.cos(a) * R * 0.6, cfg.MARBLE_RADIUS, Math.sin(a) * R * 0.6)
          .setLinearDamping(0.15)
          .setAngularDamping(0.5)
          .setCcdEnabled(true),
      );
      this.world.createCollider(
        RAPIER.ColliderDesc.ball(cfg.MARBLE_RADIUS).setDensity(1).setRestitution(0.5).setFriction(1),
        body,
      );
      this.marbles.set(id, { body, alive: true, input: { x: 0, z: 0, dash: false }, dashReadyAt: 0 });
    });
  }

  /** Static description of the arena for clients to build their scene. */
  describe() {
    return {
      radius: this.cfg.ARENA_RADIUS,
      marbleRadius: this.cfg.MARBLE_RADIUS,
      statics: this.statics,
      objects: this.objects.map(({ id, kind, size }) => ({ id, kind, size })),
    };
  }

  /** Latest control input. `dash` is latched until the next step consumes it. */
  setInput(id, { x, z, dash }) {
    const m = this.marbles.get(id);
    if (!m) return;
    m.input.x = x;
    m.input.z = z;
    m.input.dash = m.input.dash || dash;
  }

  /** Advance the simulation by one fixed tick. Controls are frozen during the countdown. */
  step(controlsEnabled = true) {
    const cfg = this.cfg;
    for (const m of this.marbles.values()) {
      if (!m.alive) continue;
      const { x, z, dash } = m.input;
      m.input.dash = false;
      if (!controlsEnabled) continue;

      const body = m.body;
      const mass = body.mass();
      const p = body.translation();
      const v = body.linvel();
      const grounded = p.y < cfg.MARBLE_RADIUS + 0.25 && Math.hypot(p.x, p.z) <= cfg.ARENA_RADIUS + 0.1;
      const control = grounded ? 1 : cfg.AIR_CONTROL;

      if (x !== 0 || z !== 0) {
        // Only accelerate while below max speed in the input direction.
        const along = v.x * x + v.z * z;
        if (along < cfg.MAX_SPEED) {
          const k = cfg.MOVE_ACCEL * control * mass * this.dt;
          body.applyImpulse({ x: x * k, y: 0, z: z * k }, true);
        }
      }

      if (dash && this.time >= m.dashReadyAt) {
        let dx = x;
        let dz = z;
        let len = Math.hypot(dx, dz);
        if (len < 0.1) {
          dx = v.x;
          dz = v.z;
          len = Math.hypot(dx, dz);
        }
        if (len > 0.1) {
          const k = (cfg.DASH_SPEED * mass) / len;
          body.applyImpulse({ x: dx * k, y: 0, z: dz * k }, true);
          m.dashReadyAt = this.time + cfg.DASH_COOLDOWN_S;
        }
      }
    }

    this.world.step();
    this.time += this.dt;

    for (const [id, m] of this.marbles) {
      if (m.alive && m.body.translation().y < cfg.FALL_Y) this.#eliminate(id, m);
    }
    for (const o of this.objects) {
      if (!o.gone && o.body.translation().y < cfg.FALL_Y * 5) {
        this.world.removeRigidBody(o.body);
        o.gone = true;
      }
    }
  }

  #eliminate(id, m) {
    m.alive = false;
    this.world.removeRigidBody(m.body);
    this.eliminations.push({ id, t: this.time });
  }

  /** A player left mid-round: their marble disappears and counts as eliminated. */
  removePlayer(id) {
    const m = this.marbles.get(id);
    if (m?.alive) this.#eliminate(id, m);
  }

  aliveIds() {
    return [...this.marbles].filter(([, m]) => m.alive).map(([id]) => id);
  }

  isAlive(id) {
    return !!this.marbles.get(id)?.alive;
  }

  position(id) {
    const m = this.marbles.get(id);
    return m?.alive ? m.body.translation() : null;
  }

  /** Horizontal distance from the arena centre (Infinity if eliminated). */
  distanceFromCenter(id) {
    const p = this.position(id);
    return p ? Math.hypot(p.x, p.z) : Infinity;
  }

  dashCooldown(id) {
    const m = this.marbles.get(id);
    return m ? Math.max(0, m.dashReadyAt - this.time) : 0;
  }

  /** Compact transforms of every live dynamic body: [id, x, y, z, qx, qy, qz, qw]. */
  snapshot() {
    const out = [];
    const push = (id, body) => {
      const p = body.translation();
      const q = body.rotation();
      out.push([id, round3(p.x), round3(p.y), round3(p.z), round3(q.x), round3(q.y), round3(q.z), round3(q.w)]);
    };
    for (const [id, m] of this.marbles) if (m.alive) push(id, m.body);
    for (const o of this.objects) if (!o.gone) push(o.id, o.body);
    return out;
  }

  dispose() {
    this.world.free();
    this.world = null;
  }
}
