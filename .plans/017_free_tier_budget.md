# 017 — Keeping a show inside the free tier (free-tier work, item 2)

Status: **step 1 done and deployed (2026-11-25), Pages `264d9e7e` / `401a4f71`; step 2 (2a + 2b, redesigned with no trade-off) deployed 2026-11-30 (Worker `df58caed`) and measured on production; the engine-failure fallback and the cold-load fix (2026-12-01, `e854c1b45`, `441a65c1b`) deployed as Pages `index-DdYUSj4H.js`.** The user's goal is to pay nothing.

## The limits (Cloudflare docs, read 2026-11-25, pages dated November 2026)

- Durable Objects (Workers Free): **100,000 requests a day** and 13,000 GB-s
  a day, resetting at 00:00 UTC (07:00 in Thailand). Requests include HTTP
  requests, WebSocket connects, incoming WebSocket messages (counted 20:1)
  and **alarm invocations**. Outgoing messages are free. An idle object
  eligible for hibernation is not billed for duration.
- Workers: 100,000 requests a day (REST calls and WebSocket upgrades; alarms
  and socket messages do not pass through the Worker).
- SQLite storage: 100,000 rows written and 5 million rows read a day, 5 GB in
  total.
- Past a limit, further operations of that type **fail**. Nothing is billed.

## Measured on production (one timer screen, 1 minute per state)

| State   | What the screen received or sent | Cost                                                    |
| ------- | -------------------------------- | ------------------------------------------------------- |
| playing | `runtime-data` 61 times          | the 1 s heartbeat alarm: ~3,600 requests an hour a room |
| paused  | `runtime-data` 61 times          | the same                                                |
| stopped | 3 new connections, 18 pings      | **the screen reconnected every ~10 s**                  |

The reconnecting is a bug. The client's watchdog (upstream's) treats 10 s of
silence as a dead connection, because upstream's server publishes every
second. This Worker deliberately sends nothing while nothing runs, and the
client pings only every 30 s once its clock is sampled. So an idle screen
drops and reconnects every 10 s. Each reconnect costs a Worker request, a DO
request and a burst of fast pings.

## Plan

1. **Pings under the watchdog.** On the Worker backend, the settled ping
   interval is 8 s, inside the 10 s silence window. That is about 450
   incoming messages an hour a screen, which counts as about 22 requests.
2. **A 1 s heartbeat only for screens that need it.** A screen running the
   wasm engine counts by itself; the heartbeat is there for clients that do
   not (Companion, scripts, an old bundle). The client says
   `client-set { engine: true }` once its engine is running. While every
   connected socket has the engine, the room wakes only for event ends and a
   60 s safety heartbeat. Any other client brings the 1 s heartbeat back.
3. Measure again, and write down how many screens and hours fit in a day.

## Result of step 1

Measured again on production after the deploy, one screen, a minute each:

| State   | Before                            | After                  |
| ------- | --------------------------------- | ---------------------- |
| stopped | 3 reconnects, 18 pings            | no reconnect, 9 pings  |
| playing | 61 `runtime-data` (1 s heartbeat) | the same, plus 8 pings |
| paused  | 61 `runtime-data`                 | the same, plus 9 pings |

## The budget (Durable Object requests, 100,000 a day)

| What                                  | Requests                       |
| ------------------------------------- | ------------------------------ |
| a room playing or paused, any screens | ~3,600 an hour (the heartbeat) |
| each connected screen                 | ~27 an hour (pings, 20:1)      |
| each connection                       | 1, plus 1 Worker request       |

So a day fits:

- one room running 8 hours with 20 screens: about 28,800 + 4,300 = **~33,000** (a third);
- two such rooms: about 66,000;
- three: about 99,000, at the limit;
- 20 screens left open but stopped all day: about 13,000.

Where the day starts matters: the counters reset at 07:00 Thailand time.

## Step 2, not done: a slower heartbeat

The heartbeat is about nine tenths of a show's cost. A screen with the wasm
engine counts its own timer and clock, but the **offset ("over/under") and the
expected end times come only from the server**, once a second. A slower
heartbeat would make those figures on the editor step every few seconds. The
choice is the user's, and only worth making if more than two rooms run for a
full day.

### Step 2, redesigned (2026-11-30): no trade-off

The user asked to keep working through the plans. The trade-off above goes
away if the browser computes the offset itself, the way it already computes
the timer:

- Between packets, the offset is a function of only two things: the timer's
  `current` (overtime) and, while paused, how long the pause has lasted.
  Everything else (when the event started, its planned slot, added time, the
  run's start) changes only with a command, and every command sends a packet.
- The expected times (`expectedFlagStart`, `expectedGroupEnd`,
  `expectedRundownEnd`) are `expected_start` of a fixed target plus that
  offset.

**2a. The engine carries the offset.** A new `ontime-core` module
`offset_clock.rs` holds the fixed parts (`OffsetClock`) and computes the
whole `offset` block for any `now`. `snapshot` builds it, sends it in
`_engine.offsetClock`, and computes its own `offset` block **with the same
function**, so the server and the browser cannot disagree. The wasm engine
exposes `offset(now)`; `timerEngine.ts` patches `offset` while a run is under
way. Old servers send no `offsetClock`, and the client then keeps the
server's figures, as today. Ships on its own; no change in cost.

**2b. A slow heartbeat while every operator screen has the engine.** The
client sends `client-set { engine: true }` once 2a is active. While every
operator socket says so, and no aux timer runs, the room wakes only at event
ends and every 60 s as a safety net. Anything else (Companion, a script, an
old bundle) brings back `heartbeat_ms`. Aux timers keep the 1 s heartbeat,
because the engine does not count them.

Expected effect for one room playing 8 hours: ~28,800 heartbeat requests →
~480.

### Result (2026-11-30, deployed and measured on production)

- `offset_clock.rs`; `snapshot` builds its `offset` block with it.
  `runtime_offset_tests::the_engine_offset_between_packets_matches_the_server`
  checks the engine against the server over all 58 upstream cases, two
  timezones and gaps up to 13 hours (across midnight); breaking the pause or
  the day count makes it fail.
- `api::Listeners` (`None` / `Engine` / `Ticks`) replaces `has_clients`;
  `ENGINE_HEARTBEAT_MS` = 60 s. Roll's countdown to the next event and aux
  timers keep the configured beat (the browser counts neither). The native
  server always passes `Ticks`: a LAN wake costs nothing.
- The client sends `client-set { engine: true }` once per connection, after
  its engine takes a packet with `offsetClock`. The OBS pages send it on
  connect (they count by themselves).
- Tests: `tests/heartbeat_tests.rs` (6); e2e `engine.mjs` (the wasm offset
  against a later server packet, 2 ms apart locally) and `heartbeat.mjs`
  (1 s → 0 packets once the screen says so, back at once for a second screen,
  quiet again when it leaves, quiet while paused); browser `offset_engine.mjs`
  (the editor's over/under moves 5 s in 5 s with no packet; the real editor
  keeps a 1 s-heartbeat room quiet). Full e2e and browser suites pass.
- Also fixed: browser `custom_view.mjs` read the panel before its list had
  loaded ("the panel lists the demo" failed 3 of 3 locally).
- `rundown.currentDay` moves on at midnight without a packet:
  `OffsetClock::current_day` feeds both the server's packet and the wasm
  `current_day()`, and the client patches `rundown` only on the frame the day
  changes. `the_engine_offset_between_packets_matches_the_server` now also
  compares the day, and asserts some gap crosses midnight.
- Also fixed: `announceEngine` failed `tsc -p tsconfig.app.json` (payload
  type); the earlier "tsc clean" had checked the root config, which skips it.
- Deployed 2026-11-30: `cb0deba94` (Worker `d5141b18`, Pages `index-BGD0AHGN.js`
  on both URLs), then `abd2aab04` (Worker `df58caed`).
- The first production measurement found a bug the 1 s heartbeat had hidden:
  serde_json without `float_roundtrip` echoed a ping such as
  `25565.399999976158` as `25565.39999997616`, a different double. The client
  matches pongs exactly, so it dropped the pong, held its next ping back, and
  the watchdog reconnected after 10 s of silence (once a minute while playing
  or paused). Fixed by turning `float_roundtrip` on in ontime-core's normal
  dependencies (it was on only for its tests, so they could not see it); e2e
  `ws.mjs` sends that value and fails without the fix.

Measured on production after both deploys, one editor screen, a minute each:

| State   | Step 1                     | Step 2                                   |
| ------- | -------------------------- | ---------------------------------------- |
| playing | 61 `runtime-data`, 8 pings | 1 `runtime-data` (the 60 s net), 8 pings |
| paused  | 61 `runtime-data`, 9 pings | 1 `runtime-data`, 8 pings                |
| stopped | 9 pings                    | 8 pings                                  |

No reconnects. `offset_engine.mjs` against production: the over/under moves
5 s in 5 s with no packet, and a 1 s-heartbeat room stays quiet. The first of
four runs, straight after the Pages deploy, failed with the engine not
driving; the next three passed. Not reproduced since. `offset_engine.mjs`
now keeps the page's console, errors and socket frames (both ways) and, on
any failure or throw, prints them with `__ontimeTimerEngine.status()`, so the
next such run says why.

New budget: a room with only engine screens costs ~60 requests an hour plus
~27 a screen, so one room running 8 hours with 20 screens is about
8 x (60 + 540) = **~4,800** a day (was ~33,000). Any screen without the
engine (Companion, a script, an old bundle) brings back the 1 s heartbeat
for that room while it is connected.

### Follow-up: an engine that throws hands the screen back (2026-12-01)

With the 60 s net, an engine that stops is no longer corrected each second:
during local testing one TypeError inside the frame loop ended it, and the
screen kept its last patched clock for good. Now (`timerEngine.ts`):

- `tick()` runs the frame in `advance()` inside a try; a throw there, or in
  `engine.update()`, calls `fail()` once: the loop is cancelled, one
  `console.error`, and the engine stays off for the page (later packets are
  shown as the server sent them).
- `onEngineFailure` lets `socket.ts` send `client-set { engine: false }` if it
  had claimed the engine, so the room's 1 s heartbeat comes back. The server
  already handled `false` (`room.rs`, then `sync_alarm`). A reconnect does not
  claim the engine again.
- `window.__ontimeTimerEngine.status()` reports `failed`.
- Tests: `__tests__/timerEngine.test.ts` (3, a fake engine that throws) and
  `__tests__/socketEngine.test.ts` (3, the `engine` flags sent). Removing the
  try or the `false` packet fails one test each.

### Found by that report: a cold load missed the first packet (2026-12-01)

The first production run after deploying `e854c1b45` failed again, and the new
report showed why: the first `runtime-data` arrived at +0.9 s, before the wasm
had loaded, so `applyEngineState` returned false; with a 60 s heartbeat the
next packet came only when the test changed a setting, 11 s later. Locally
the wasm loads first, which is why only a cold production cache failed (also
the first run on 2026-11-30). A real screen opened on a paused room would
have stood still for up to a minute.

- `socket.ts` keeps the last `_engine` block the engine could not take, with
  its arrival time, and feeds it once `initTimerEngine()` resolves (then
  claims the engine as usual). `applyEngineState` takes the arrival time, so
  the clock skew is not off by the load time.
- Tests: `socketEngine.test.ts` +2 (fed late with the arrival time; nothing
  when the engine never loads). Removing the late feed fails the first.
- Deployed 2026-12-01 as Pages `index-DdYUSj4H.js` (both URLs hash-checked). Production `offset_engine.mjs` passed 3 of 3, the first straight after the deploy, where both earlier failures had been.
