# marbleton

A fast online HTML5 **marble sumo tournament**. Two to four marbles go head-to-head on a floating platform
littered with pushable crates, a heavy boulder and bouncy bumpers. Knock everyone else off to win.
The winner stays on, fresh challengers step up, and the losers get dropped into a different game.

- **Client:** [three.js](https://threejs.org) (served straight from `node_modules`, no build step)
- **Physics:** [Rapier](https://rapier.rs) (`@dimforge/rapier3d-compat`) running **server-authoritative** at 60 Hz,
  so every player sees the same, cheat-resistant result. Clients interpolate 20 Hz snapshots.
- **Networking:** WebSockets (`ws`) + Express for static files.

## Running

```bash
npm install
npm start          # http://localhost:3000  (PORT / HOST env vars are honoured)
npm test           # node:test suite: physics, matchmaker and websocket integration
```

Open the page in two or more browser tabs (or devices) to play.

**Controls:** WASD / arrow keys to roll, Space to dash. On touch screens drag to roll and tap to dash.

## Game flow

| Phase | What happens |
| --- | --- |
| Waiting room | New players queue FIFO. The lobby panel shows the queue, live arenas and best win streaks. |
| Matchmaking | Runs every server tick. Queued players first fill arenas that hold a waiting champion, then form new games of 2–4 (e.g. 5 players → 3 + 2). |
| Fill window | Once an arena has 2+ players it waits up to 2 s for more opponents, or starts immediately at 4. |
| Countdown | 3 s, controls frozen. |
| Round | Up to 45 s. Last marble on the platform wins. At time-out the marble closest to the centre wins. A player who disconnects forfeits. |
| Results | 3 s. **Winner stays on** as champion (👑, streak counted) and new challengers join them. **Losers go back to the queue and are dropped into a different game** — they cannot rejoin the arena they just lost in for 8 s, which only matters when nobody else is around to play. |
| Merging | A champion left alone for 3 s is moved into another open arena so nobody waits long. |

All timings and physics tuning live in [`server/config.js`](server/config.js).

## Layout

```
server/
  config.js      tunable timings & physics constants
  sim.js         ArenaSim – Rapier world for one round (platform, marbles, crates, boulder, bumpers)
  matchmaker.js  waiting room, tournament flow, round lifecycle, client messaging
  index.js       Express static server + WebSocket endpoint (/ws) + 60 Hz loop
public/
  index.html, style.css
  main.js        three.js renderer, snapshot interpolation, input, HUD / lobby
test/            node:test suites
```

### Protocol (JSON over `/ws`)

Client → server: `{t:'join', name}`, `{t:'input', x, z, dash}` (x/z in −1..1), `{t:'ping', c}`.

Server → client: `you`, `queued` (`reason: joined|lost`), `arena` (state, players, champion, arena layout),
`snap` (body transforms `[id,x,y,z,qx,qy,qz,qw]`, alive list, time left, dash cooldown), `result`, `lobby`, `pong`.
