// @vitest-environment happy-dom
import { MessageTag } from 'ontime-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** What the socket hands the engine, and the failure handler it registers. */
const engine = vi.hoisted(() => ({
  accepts: true,
  failureHandler: null as (() => void) | null,
  /** Resolves the load; replaced per test so the load can finish late. */
  load: Promise.resolve(true),
  fed: [] as { state: unknown; receivedAt: number }[],
}));

vi.mock('../timerEngine', () => ({
  initTimerEngine: () => engine.load,
  applyEngineState: (state: unknown, receivedAt: number) => {
    engine.fed.push({ state, receivedAt });
    return engine.accepts;
  },
  onEngineFailure: (handler: () => void) => {
    engine.failureHandler = handler;
  },
}));
vi.mock('../../api/utils', () => ({ invalidateAllCaches: vi.fn<() => Promise<void>>() }));
vi.mock('../../stores/logger', () => ({ addLog: vi.fn() }));

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
  receive(tag: MessageTag, payload: unknown) {
    this.onmessage?.({ data: JSON.stringify({ tag, payload }) });
  }
}

describe('what the socket tells the server about the local engine', () => {
  let socket: MockWebSocket;

  /** The `engine` flags sent in client-set packets, in order. */
  const engineFlags = () =>
    socket.sent
      .map((packet) => JSON.parse(packet))
      .filter(({ tag, payload }) => tag === MessageTag.ClientSet && 'engine' in payload)
      .map(({ payload }) => payload.engine);

  /** Lets the engine finish loading when the test says so. */
  let finishLoading: (loaded: boolean) => void;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    engine.accepts = true;
    engine.failureHandler = null;
    engine.fed = [];
    engine.load = new Promise((resolve) => {
      finishLoading = resolve;
    });
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.resetModules();
    const { connectSocket } = await import('../socket');
    connectSocket();
    socket = MockWebSocket.instances[0];
    socket.open();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('claims the engine once, after a packet carrying the offset', async () => {
    finishLoading(true);
    await engine.load;
    socket.receive(MessageTag.RuntimeData, { _engine: {} });
    expect(engineFlags()).toEqual([]);

    socket.receive(MessageTag.RuntimeData, { _engine: { offsetClock: {} } });
    socket.receive(MessageTag.RuntimeData, { _engine: { offsetClock: {} } });
    expect(engineFlags()).toEqual([true]);
  });

  it('withdraws the claim when the engine fails, so the full heartbeat returns', async () => {
    finishLoading(true);
    await engine.load;
    socket.receive(MessageTag.RuntimeData, { _engine: { offsetClock: {} } });

    engine.accepts = false;
    engine.failureHandler?.();
    socket.receive(MessageTag.RuntimeData, { _engine: { offsetClock: {} } });

    expect(engineFlags()).toEqual([true, false]);
  });

  it('says nothing when the engine fails before it was ever claimed', () => {
    engine.failureHandler?.();
    expect(engineFlags()).toEqual([]);
  });

  it('feeds the packet that arrived before the engine loaded, with its arrival time', async () => {
    // a cold load: the wasm is still on its way when the first packet lands
    engine.accepts = false;
    const arrived = Date.now();
    socket.receive(MessageTag.RuntimeData, { _engine: { offsetClock: {} } });
    expect(engineFlags()).toEqual([]);

    vi.advanceTimersByTime(3000);
    engine.accepts = true;
    finishLoading(true);
    await engine.load;
    await Promise.resolve();

    expect(engine.fed.at(-1)).toEqual({ state: { offsetClock: {} }, receivedAt: arrived });
    expect(engineFlags()).toEqual([true]);
  });

  it('feeds nothing late when the engine never loads', async () => {
    engine.accepts = false;
    socket.receive(MessageTag.RuntimeData, { _engine: { offsetClock: {} } });
    finishLoading(false);
    await engine.load;
    await Promise.resolve();

    expect(engine.fed).toHaveLength(1);
  });
});
