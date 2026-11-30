/**
 * Local timer engine.
 *
 * The Rust backend sends playback state only when it *changes* and otherwise stays
 * silent, so this module advances the timer between packets. It runs the very same
 * `ontime-core` code the server runs, compiled to WebAssembly, which is why the two
 * cannot drift apart the way a second implementation in TypeScript would.
 *
 * Everything here degrades to a no-op if the module fails to load: the store then
 * simply shows whatever the server last sent, which the server's heartbeat keeps
 * roughly current.
 */

import init, { engine_info as engineInfo, OntimeTimer } from 'ontime-timer-engine';

import { patchRuntimeProperty, runtimeStore } from '../stores/runtime';

/**
 * How often the store is patched while something is running. The countdown is read
 * to the second and progress bars interpolate, so there is nothing to gain from
 * patching on every frame — and every patch notifies each subscriber.
 */
const PATCH_INTERVAL_MS = 50;

/**
 * How often the wall clock is patched while nothing is running.
 *
 * The clock has to keep moving even when playback is stopped, or the operator
 * presses start against a display that is up to a second stale and the countdown
 * appears to begin out of step. Doing it here rather than with a server heartbeat
 * keeps an idle room costing nothing.
 */
const IDLE_PATCH_INTERVAL_MS = 200;

/**
 * How often the offset is patched while it moves. Its readers show whole
 * seconds, and they re-render on every patch, so the 50 ms of the timer would
 * be wasted work; the server used to send it once a second.
 */
const OFFSET_PATCH_INTERVAL_MS = 250;

let engine: OntimeTimer | null = null;
let frame: number | null = null;
let lastPatch = 0;
/** The offset block last patched, so an unchanged one does not notify anyone. */
let lastOffset = '';
let lastOffsetPatch = 0;

/**
 * Diagnostics. The failure modes here are all silent by design — the timer keeps
 * working off the server's heartbeat — which makes "is the engine actually driving
 * this?" impossible to answer by looking at the UI. These log once, never per packet.
 */
const announced = { active: false, noPayload: false, rejected: false };

/**
 * Set once the engine has thrown. A throw inside the frame loop would otherwise
 * end the loop with the last patched values on screen: a frozen clock that the
 * server, told this screen counts by itself, no longer corrects. From then on
 * the engine stays out of the way and the server's figures are shown as sent.
 */
let failed = false;
let failureHandler: (() => void) | null = null;

/**
 * Registers what to do when the engine gives up — the socket uses it to tell the
 * server this screen needs the full heartbeat again. Kept as a callback so this
 * module does not import the socket, which imports it.
 */
export function onEngineFailure(handler: () => void) {
  failureHandler = handler;
}

/** Readable from the console: `window.__ontimeTimerEngine.status()` */
export type EngineStatus = {
  loaded: boolean;
  driving: boolean;
  /** The engine threw and has handed the timer back to the server. */
  failed: boolean;
  /** Browser clock minus server clock, in milliseconds. */
  skewMs: number | null;
};

export function getEngineStatus(): EngineStatus {
  return {
    loaded: engine !== null,
    driving: announced.active && !failed,
    failed,
    skewMs: engine && !failed ? engine.skew() : null,
  };
}

/**
 * Loads the WebAssembly engine. Safe to call more than once.
 * Resolves to false when the engine is unavailable.
 */
export async function initTimerEngine(): Promise<boolean> {
  if (engine) {
    return true;
  }
  try {
    await init();
    engine = new OntimeTimer();
    // a handle for checking from the console whether the engine is really driving
    // the timer, which the UI alone cannot tell you
    (window as unknown as Record<string, unknown>).__ontimeTimerEngine = {
      status: getEngineStatus,
      info: () => JSON.parse(engineInfo()),
    };
    return true;
  } catch (error) {
    // not fatal: the server heartbeat still drives the timer, just less smoothly
    console.warn('[ontime] local timer engine unavailable, falling back to server updates', error);
    return false;
  }
}

/**
 * Feeds the `_engine` block of a runtime-data packet and (re)starts the local loop.
 * `receivedAt` is when the packet arrived, for a packet fed late (see socket.ts).
 * Returns false when the block was missing or unreadable, so the caller knows the
 * server's own values are the only source.
 */
export function applyEngineState(enginePayload: unknown, receivedAt = Date.now()): boolean {
  if (!engine || failed) {
    return false;
  }

  if (!enginePayload) {
    if (!announced.noPayload) {
      announced.noPayload = true;
      console.warn(
        '[ontime] runtime-data has no _engine block — the backend is not the Rust worker, ' +
          'or predates it. Falling back to server updates.',
      );
    }
    return false;
  }

  let accepted: boolean;
  try {
    // the time the packet arrived, not now: the clock skew is measured from it
    accepted = engine.update(JSON.stringify(enginePayload), receivedAt);
  } catch (error) {
    fail(error);
    return false;
  }
  if (!accepted) {
    if (!announced.rejected) {
      announced.rejected = true;
      console.warn('[ontime] the _engine block could not be read; falling back to server updates', enginePayload);
    }
    return false;
  }

  if (!announced.active) {
    announced.active = true;
    console.info(`[ontime] local timer engine active (clock skew ${Math.round(engine.skew())}ms)`);
  }

  // patch once immediately so a state change lands without waiting for a frame;
  // the packet has just set the offset, so the next one is compared afresh
  lastPatch = 0;
  lastOffset = '';
  lastOffsetPatch = 0;
  schedule();
  return true;
}

/**
 * Schedules the next frame, replacing any already pending.
 *
 * Every packet restarts the loop, so without cancelling first each one would
 * leave its predecessor running and the loops would accumulate for the length of
 * the event.
 */
function schedule() {
  if (frame !== null) {
    cancelAnimationFrame(frame);
  }
  frame = requestAnimationFrame(tick);
}

/**
 * Stops the engine for the life of the page. Logged once; the values on screen
 * stay until the server's next packet, which the failure handler asks for.
 */
function fail(error: unknown) {
  if (failed) {
    return;
  }
  failed = true;
  if (frame !== null) {
    cancelAnimationFrame(frame);
    frame = null;
  }
  console.error('[ontime] local timer engine failed, falling back to server updates', error);
  failureHandler?.();
}

function tick() {
  frame = null;

  if (!engine || failed) {
    return;
  }

  try {
    advance(engine);
  } catch (error) {
    fail(error);
    return;
  }

  // requestAnimationFrame pauses on a hidden tab, which is what we want: the next
  // frame after it wakes recomputes from the absolute start time, so nothing drifts.
  // The loop continues while idle so the clock does not freeze.
  schedule();
}

/** One frame's worth of patches. Anything thrown here ends the engine, not the page. */
function advance(local: OntimeTimer) {
  const running = local.is_running();
  const now = Date.now();
  const interval = running ? PATCH_INTERVAL_MS : IDLE_PATCH_INTERVAL_MS;

  if (now - lastPatch >= interval) {
    lastPatch = now;

    patchRuntimeProperty('clock', local.clock(now));

    // the day moves on at midnight with no packet to say so; a plain compare, so
    // the rundown block is replaced only on the frame the day changes
    const currentDay = local.current_day(now);
    const { rundown } = runtimeStore.getState();
    if (currentDay !== undefined && currentDay !== rundown.currentDay) {
      patchRuntimeProperty('rundown', { ...rundown, currentDay });
    }

    // there is no timer to advance while nothing is running; the server's last
    // packet already holds the correct idle state
    if (running) {
      const timer = local.tick(now);
      if (timer) {
        patchRuntimeProperty('timer', JSON.parse(timer));
      }
    }

    // the offset keeps moving through overtime and through a pause, computed by
    // the same function the server uses (plan 017, 2a); empty from a server that
    // predates it, or when nothing can move, and then the packet's figures stand
    if (now - lastOffsetPatch >= OFFSET_PATCH_INTERVAL_MS) {
      const offset = local.offset(now);
      if (offset && offset !== lastOffset) {
        lastOffset = offset;
        lastOffsetPatch = now;
        patchRuntimeProperty('offset', JSON.parse(offset));
      }
    }
  }
}
