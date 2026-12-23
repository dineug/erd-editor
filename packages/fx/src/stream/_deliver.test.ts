import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { Exit, type UnknownError } from '@/core/exit';
import {
  deliverAll,
  type FanOutRegistry,
  makeSeam,
  type Seam,
} from '@/stream/_deliver';
import { push, terminate } from '@/stream/sink-signal';
import {
  type Sink,
  type SinkSignal,
  SinkSignalKind,
  type Terminate,
} from '@/stream/types';
import { captureUnhandled, defectOf, describeExit } from '@/test-utils';

type Probe = Sink<number, string> & { readonly log: string[] };

function describeSignal(signal: SinkSignal<number, string>): string {
  if (signal.tag === SinkSignalKind.Start) return 'Start';
  if (signal.tag === SinkSignalKind.Push) return `Push:${signal.value}`;
  return `Terminate:${describeExit(signal.exit)}`;
}

/** 받은 신호를 log에 적은 뒤 react를 부른다. react가 던지면 그 throw가 배달 호출부로 나간다. */
function probe(react?: (signal: SinkSignal<number, string>) => void): Probe {
  const log: string[] = [];
  const sink = (signal: SinkSignal<number, string>) => {
    log.push(describeSignal(signal));
    react?.(signal);
  };
  return Object.assign(sink, { log });
}

function throwOn(
  tag: SinkSignalKind,
  error: unknown
): (signal: SinkSignal<number, string>) => void {
  return signal => {
    if (signal.tag === tag) throw error;
  };
}

interface TestRegistry extends FanOutRegistry<number, string> {
  readonly members: Set<Sink<number, string>>;
  readonly drops: Array<Sink<number, string>>;
  closed: boolean;
}

/** Set 기반 registry 더블 — closed는 재진입 terminate가 세우는 발행자 래치 모형이다. */
function registryOf(...sinks: Array<Sink<number, string>>): TestRegistry {
  const registry: TestRegistry = {
    members: new Set(sinks),
    drops: [],
    closed: false,
    isLive: target => !registry.closed && registry.members.has(target),
    drop: target => {
      registry.drops.push(target);
      registry.members.delete(target);
    },
  };
  return registry;
}

/** sink 반응이 자기 이음매를 만질 수 있게 이음매와 기록 sink를 함께 만든다. */
function seamOver(
  react: (
    self: Seam<number, string>,
    signal: SinkSignal<number, string>
  ) => void
): { seam: Seam<number, string>; sink: Probe } {
  const holder: { seam?: Seam<number, string> } = {};
  const sink = probe(signal => {
    if (holder.seam !== undefined) {
      react(holder.seam, signal);
    }
  });
  const seam = makeSeam(sink);
  holder.seam = seam;
  return { seam, sink };
}

let captured: ReturnType<typeof captureUnhandled>;

beforeEach(() => {
  captured = captureUnhandled();
});

afterEach(() => {
  captured.restore();
});

describe('deliverAll', () => {
  it('던진 sink만 Failure(UnknownError) 종료를 받고 떨어지며 형제는 값을 받고 호출부는 throw를 보지 않는다', async () => {
    const boom = new Error('boom');
    const exits: Array<Exit<void, string | UnknownError>> = [];
    const a = probe(signal => {
      if (signal.tag === SinkSignalKind.Push) throw boom;
      if (signal.tag === SinkSignalKind.Terminate) {
        exits.push(signal.exit);
      }
    });
    const b = probe();
    const registry = registryOf(a, b);

    expect(() => deliverAll([a, b], push(1), registry)).not.toThrow();

    expect(a.log).toEqual(['Push:1', 'Terminate:Failure:UE(boom)']);
    expect(exits).toHaveLength(1);
    expect(defectOf(exits[0])).toBe(boom);
    expect(registry.members.has(a)).toBe(false);
    expect(registry.drops).toEqual([a]);
    expect(b.log).toEqual(['Push:1']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('drop은 Failure 종료보다 먼저라 종료 통지 안의 재진입 배달이 던진 sink를 다시 치지 않는다', async () => {
    const registry = registryOf();
    let liveAtTerminate: boolean | undefined;
    const b = probe();
    const a: Probe = probe(signal => {
      if (signal.tag === SinkSignalKind.Push && signal.value === 1) {
        throw new Error('boom');
      }
      if (signal.tag === SinkSignalKind.Terminate) {
        liveAtTerminate = registry.isLive(a);
        deliverAll([a, b], push(2), registry);
      }
    });
    registry.members.add(a).add(b);

    deliverAll([a, b], push(1), registry);

    expect(liveAtTerminate).toBe(false);
    expect(a.log).toEqual(['Push:1', 'Terminate:Failure:UE(boom)']);
    expect(b.log).toEqual(['Push:2', 'Push:1']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('배달 중 스스로 떠난 sink의 throw는 Failure를 보내지 않고 보고한다', async () => {
    const boom = new Error('boom');
    const registry = registryOf();
    const a: Probe = probe(signal => {
      if (signal.tag !== SinkSignalKind.Push) return;
      registry.drop(a);
      throw boom;
    });
    const b = probe();
    registry.members.add(a).add(b);

    expect(() => deliverAll([a, b], push(1), registry)).not.toThrow();

    expect(a.log).toEqual(['Push:1']);
    expect(b.log).toEqual(['Push:1']);
    await captured.flush();
    expect(captured.errors).toEqual([boom]);
  });

  it('Terminate 라운드에서 던지면 보고하고 떼지 않는다', async () => {
    const boom = new Error('term boom');
    const a = probe(throwOn(SinkSignalKind.Terminate, boom));
    const b = probe();
    const registry = registryOf(a, b);

    expect(() =>
      deliverAll([a, b], terminate(Exit.success), registry)
    ).not.toThrow();

    expect(a.log).toEqual(['Terminate:Success']);
    expect(b.log).toEqual(['Terminate:Success']);
    expect(registry.drops).toEqual([]);
    await captured.flush();
    expect(captured.errors).toEqual([boom]);
  });

  it('앞 sink가 뒤 sink를 뗐으면 뒤 sink에는 보내지 않는다', async () => {
    const registry = registryOf();
    const b = probe();
    const a = probe(() => registry.drop(b));
    registry.members.add(a).add(b);

    deliverAll([a, b], push(1), registry);

    expect(a.log).toEqual(['Push:1']);
    expect(b.log).toEqual([]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('앞 sink가 레지스트리를 닫으면 뒤 sink에는 보내지 않는다', async () => {
    const registry = registryOf();
    const b = probe();
    const a = probe(() => {
      registry.closed = true;
    });
    registry.members.add(a).add(b);

    deliverAll([a, b], push(1), registry);

    expect(a.log).toEqual(['Push:1']);
    expect(b.log).toEqual([]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('목록에 없는 sink는 배달 전에 건너뛴다', async () => {
    const a = probe();
    const stranger = probe();
    const registry = registryOf(a);

    deliverAll([stranger, a], push(1), registry);

    expect(stranger.log).toEqual([]);
    expect(a.log).toEqual(['Push:1']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('둘이 던지면 각자 Failure를 받고 셋째는 값을 받는다', async () => {
    const first = probe(throwOn(SinkSignalKind.Push, new Error('first')));
    const second = probe(throwOn(SinkSignalKind.Push, new Error('second')));
    const tail = probe();
    const registry = registryOf(first, second, tail);

    expect(() =>
      deliverAll([first, second, tail], push(1), registry)
    ).not.toThrow();

    expect(first.log).toEqual(['Push:1', 'Terminate:Failure:UE(first)']);
    expect(second.log).toEqual(['Push:1', 'Terminate:Failure:UE(second)']);
    expect(tail.log).toEqual(['Push:1']);
    expect(registry.drops).toEqual([first, second]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('Failure 정산 배달이 다시 던지면 보고 1건이고 drop은 이미 끝났다', async () => {
    const second = new Error('second');
    const a = probe(signal => {
      if (signal.tag === SinkSignalKind.Push) throw new Error('first');
      throw second;
    });
    const b = probe();
    const registry = registryOf(a, b);

    expect(() => deliverAll([a, b], push(1), registry)).not.toThrow();

    expect(a.log).toEqual(['Push:1', 'Terminate:Failure:UE(first)']);
    expect(registry.members.has(a)).toBe(false);
    expect(b.log).toEqual(['Push:1']);
    await captured.flush();
    expect(captured.errors).toEqual([second]);
  });
});

describe('makeSeam', () => {
  it('push가 던지고 구독이 살아 있으면 Failure(UnknownError) 종료 1회 뒤 닫힌다', async () => {
    const boom = new Error('boom');
    const exits: Array<Exit<void, string | UnknownError>> = [];
    const sink = probe(signal => {
      if (signal.tag === SinkSignalKind.Push) throw boom;
      if (signal.tag === SinkSignalKind.Terminate) {
        exits.push(signal.exit);
      }
    });
    const seam = makeSeam(sink);

    expect(seam.closed).toBe(false);
    expect(() => seam.push(1)).not.toThrow();

    expect(sink.log).toEqual(['Push:1', 'Terminate:Failure:UE(boom)']);
    expect(exits).toHaveLength(1);
    expect(defectOf(exits[0])).toBe(boom);
    expect(seam.closed).toBe(true);
    seam.push(2);
    seam.terminate(Exit.success);
    expect(sink.log).toEqual(['Push:1', 'Terminate:Failure:UE(boom)']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('push 중 하류가 close한 뒤 던지면 종료를 지어내지 않고 보고한다', async () => {
    const boom = new Error('consumer boom');
    const { seam, sink } = seamOver(self => {
      self.close();
      throw boom;
    });

    expect(() => seam.push(1)).not.toThrow();

    expect(sink.log).toEqual(['Push:1']);
    expect(seam.closed).toBe(true);
    await captured.flush();
    expect(captured.errors).toEqual([boom]);
  });

  it('닫힌 뒤 push·terminate는 no-op이다', async () => {
    const sink = probe();
    const seam = makeSeam(sink);

    seam.close();
    seam.push(1);
    seam.terminate(Exit.fail('late'));

    expect(sink.log).toEqual([]);
    expect(seam.closed).toBe(true);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('종료는 1회다 — 두 번째 terminate는 보내지 않는다', async () => {
    const sink = probe();
    const seam = makeSeam(sink);

    seam.push(1);
    seam.terminate(Exit.fail('domain'));
    seam.terminate(Exit.success);
    seam.push(2);

    expect(sink.log).toEqual(['Push:1', 'Terminate:Failure:domain']);
    expect(seam.closed).toBe(true);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('종료 배달은 래치를 먼저 세운다 — 종료 통지 안의 재진입 push·terminate는 보내지 않는다', async () => {
    const { seam, sink } = seamOver((self, signal) => {
      if (signal.tag !== SinkSignalKind.Terminate) return;
      self.push(9);
      self.terminate(Exit.success);
    });

    seam.terminate(Exit.fail('done'));

    expect(sink.log).toEqual(['Terminate:Failure:done']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('종료 배달이 던지면 보고하고 닫힌 채 남는다', async () => {
    const boom = new Error('term boom');
    const sink = probe(throwOn(SinkSignalKind.Terminate, boom));
    const seam = makeSeam(sink);

    expect(() => seam.terminate(Exit.success)).not.toThrow();

    expect(seam.closed).toBe(true);
    seam.terminate(Exit.success);
    expect(sink.log).toEqual(['Terminate:Success']);
    await captured.flush();
    expect(captured.errors).toEqual([boom]);
  });

  it('push 정산의 종료 배달까지 던지면 그 둘째 throw 1건만 보고한다', async () => {
    const second = new Error('second');
    const sink = probe(signal => {
      if (signal.tag === SinkSignalKind.Push) throw new Error('first');
      throw second;
    });
    const seam = makeSeam(sink);

    expect(() => seam.push(1)).not.toThrow();

    expect(sink.log).toEqual(['Push:1', 'Terminate:Failure:UE(first)']);
    expect(seam.closed).toBe(true);
    await captured.flush();
    expect(captured.errors).toEqual([second]);
  });

  it('push 배달 안에서 하류가 Cancel(close)하면 소스의 뒤따르는 terminate는 보내지 않는다', async () => {
    const { seam, sink } = seamOver(self => self.close());

    seam.push(1);
    seam.terminate(Exit.success);

    expect(sink.log).toEqual(['Push:1']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });
});

/** 원시 Terminate 신호는 선언된 E 밖의 결함(UnknownError)을 싣는다 — 좁은 E로 읽으면 tsc가 붉는다. */
function _typeOnlyTerminateCarriesUnknownError(signal: Terminate<'typed'>) {
  const wide: Exit<void, 'typed' | UnknownError> = signal.exit;
  // @ts-expect-error exit는 UnknownError도 실으므로 Exit<void, 'typed'>가 아니다
  const narrow: Exit<void, 'typed'> = signal.exit;
  void wide;
  void narrow;
}
void _typeOnlyTerminateCarriesUnknownError;
