// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A working stand-in for the compiled engine, unlike the shared mock (which
 * refuses to load). `throwOn` makes one method throw, as a bug in the engine or
 * a malformed packet would.
 */
const fake = vi.hoisted(() => ({ throwOn: null as string | null, ticks: 0 }));

vi.mock('ontime-timer-engine', () => {
  const guard = (name: string) => {
    if (fake.throwOn === name) {
      throw new TypeError(`${name} failed`);
    }
  };
  class OntimeTimer {
    free() {}
    update() {
      guard('update');
      return true;
    }
    is_running() {
      return true;
    }
    clock(now: number) {
      fake.ticks += 1;
      guard('clock');
      return now;
    }
    current_day() {
      return undefined;
    }
    tick() {
      return '';
    }
    offset() {
      return '';
    }
    skew() {
      return 0;
    }
  }
  return { default: async () => undefined, engine_info: () => '{}', OntimeTimer };
});

vi.mock('../../stores/runtime', () => ({
  patchRuntimeProperty: vi.fn(),
  runtimeStore: { getState: () => ({ rundown: {} }) },
}));

type Engine = typeof import('../timerEngine');

/** The module keeps its state in module scope, so each test gets a fresh copy. */
async function loadEngine(): Promise<Engine> {
  vi.resetModules();
  const module = await import('../timerEngine');
  await module.initTimerEngine();
  return module;
}

describe('timer engine loop', () => {
  let frames: FrameRequestCallback[];

  /** Runs the frames queued so far, as the browser would on its next paint. */
  const flushFrames = (count = 1) => {
    for (let i = 0; i < count; i++) {
      const pending = frames;
      frames = [];
      pending.forEach((callback) => callback(0));
    }
  };

  beforeEach(() => {
    fake.throwOn = null;
    fake.ticks = 0;
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal('cancelAnimationFrame', () => {
      frames = [];
    });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps scheduling frames while the engine works', async () => {
    const engine = await loadEngine();
    expect(engine.applyEngineState({ offsetClock: {} })).toBe(true);

    flushFrames(3);

    expect(frames).toHaveLength(1);
    expect(engine.getEngineStatus()).toMatchObject({ driving: true, failed: false });
  });

  it('stops for good and reports once when a frame throws', async () => {
    const engine = await loadEngine();
    const onFailure = vi.fn();
    engine.onEngineFailure(onFailure);
    engine.applyEngineState({ offsetClock: {} });

    fake.throwOn = 'clock';
    flushFrames();

    expect(frames).toHaveLength(0);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledOnce();
    expect(engine.getEngineStatus()).toMatchObject({ driving: false, failed: true, skewMs: null });

    // later packets are left to the server's own figures and restart nothing
    fake.throwOn = null;
    const ticksAtFailure = fake.ticks;
    expect(engine.applyEngineState({ offsetClock: {} })).toBe(false);
    flushFrames();
    expect(fake.ticks).toBe(ticksAtFailure);
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it('treats a throwing update like a failed frame', async () => {
    const engine = await loadEngine();
    const onFailure = vi.fn();
    engine.onEngineFailure(onFailure);

    fake.throwOn = 'update';
    expect(engine.applyEngineState({ offsetClock: {} })).toBe(false);

    expect(onFailure).toHaveBeenCalledOnce();
    expect(engine.getEngineStatus().failed).toBe(true);
  });
});
