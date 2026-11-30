// @vitest-environment happy-dom
import { MessageTag } from 'ontime-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** What the socket hands the engine, and the failure handler it registers. */
const engine = vi.hoisted(() => ({ accepts: true, failureHandler: null as (() => void) | null }));

vi.mock('../timerEngine', () => ({
  initTimerEngine: async () => true,
  applyEngineState: () => engine.accepts,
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

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    engine.accepts = true;
    engine.failureHandler = null;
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

  it('claims the engine once, after a packet carrying the offset', () => {
    socket.receive(MessageTag.RuntimeData, { _engine: {} });
    expect(engineFlags()).toEqual([]);

    socket.receive(MessageTag.RuntimeData, { _engine: { offsetClock: {} } });
    socket.receive(MessageTag.RuntimeData, { _engine: { offsetClock: {} } });
    expect(engineFlags()).toEqual([true]);
  });

  it('withdraws the claim when the engine fails, so the full heartbeat returns', () => {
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
});
