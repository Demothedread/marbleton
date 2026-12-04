// Tunable game, matchmaking and physics settings. Times are in milliseconds
// unless the name says otherwise.
export const DEFAULT_CONFIG = Object.freeze({
  // Matchmaking / tournament flow
  MIN_PLAYERS: 2,
  MAX_PLAYERS: 4,
  FILL_WINDOW_MS: 2000, // once 2+ players are in an arena, wait this long for more (skipped at 4)
  COUNTDOWN_MS: 3000,
  ROUND_MS: 45000, // short rounds; at time-out the marble closest to the centre wins
  RESULT_MS: 3000, // results screen before winner-stays-on / losers re-queued
  REMATCH_AVOID_MS: 8000, // losers are kept out of the arena they lost in for this long
  MERGE_LONE_MS: 3000, // lone champions waiting this long are merged into another open arena
  LOBBY_BROADCAST_MS: 500,

  // Simulation
  TICK_HZ: 60,
  SNAPSHOT_HZ: 20,
  MAX_STEPS_PER_UPDATE: 5,

  // Arena & physics
  GRAVITY: -20,
  ARENA_RADIUS: 11,
  FALL_Y: -4,
  MARBLE_RADIUS: 0.6,
  MOVE_ACCEL: 18, // m/s^2 while grounded
  AIR_CONTROL: 0.3,
  MAX_SPEED: 9,
  DASH_SPEED: 9, // instantaneous delta-v
  DASH_COOLDOWN_S: 1.2,
  CRATE_COUNT: 6,
  BUMPER_COUNT: 3,
});

export function makeConfig(overrides = {}) {
  return { ...DEFAULT_CONFIG, ...overrides };
}
