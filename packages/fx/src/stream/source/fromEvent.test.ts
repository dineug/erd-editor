import { describe, expect, it, vi } from 'vite-plus/test';

import { makeRootEnv as rootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import type { Callbag } from '@/stream/source/callbag';
import { fromEvent } from '@/stream/source/fromEvent';
import { type Sink, SinkSignalKind, TalkbackKind } from '@/stream/types';
import {
  captureUnhandled,
  defectiveInners,
  defectOf,
  drive,
} from '@/test-utils';

/** add·remove 호출 수와 지금 붙어 있는 리스너 수를 세는 EventTarget. */
const countingTarget = () => {
  const target = new EventTarget();
  const listeners = new Set<EventListenerOrEventListenerObject | null>();
  const counts = { adds: 0, removes: 0 };
  const origAdd = target.addEventListener.bind(target);
  const origRemove = target.removeEventListener.bind(target);
  target.addEventListener = (type, cb, opts) => {
    counts.adds++;
    listeners.add(cb);
    origAdd(type, cb, opts);
  };
  target.removeEventListener = (type, cb, opts) => {
    counts.removes++;
    listeners.delete(cb);
    origRemove(type, cb, opts);
  };
  return {
    target,
    counts,
    get live() {
      return listeners.size;
    },
  };
};

/** fromEvent는 addEventListener처럼 이벤트명에서 이벤트 타입을 추론한다. 추론이 Event로 넓혀지면 대입이 붉다. */
function _typeWitnesses(el: HTMLElement, win: Window) {
  const click: Stream<HTMLElementEventMap['click'], never, never> = fromEvent(
    el,
    'click'
  );
  const key: Stream<WindowEventMap['keydown'], never, never> = fromEvent(
    win,
    'keydown'
  );
  // 일반 EventTarget과 커스텀 이벤트명은 명시 제네릭으로 받는다.
  const custom: Stream<CustomEvent<number>, never, never> = fromEvent<
    CustomEvent<number>
  >(new EventTarget(), 'tick');
  void click;
  void key;
  void custom;
}
void _typeWitnesses;

describe('fromEvent 소스', () => {
  it('이벤트를 도착 즉시 push한다(pull 없이, 순서대로)', () => {
    const target = new EventTarget();
    const d = drive<CustomEvent<number>, never>();
    fromEvent<CustomEvent<number>>(target, 'tick').run(rootEnv(), d.sink);

    target.dispatchEvent(new CustomEvent('tick', { detail: 1 }));
    target.dispatchEvent(new CustomEvent('tick', { detail: 2 }));
    target.dispatchEvent(new CustomEvent('tick', { detail: 3 }));

    expect(d.values.map(e => e.detail)).toEqual([1, 2, 3]);
    expect(d.exits).toEqual([]); // 스스로 완료하지 않는다
  });

  it('Pull은 무시한다(backpressure 없음) — pull 호출이 동작을 바꾸지 않는다', () => {
    const target = new EventTarget();
    const d = drive<CustomEvent<number>, never>();
    fromEvent<CustomEvent<number>>(target, 'tick').run(rootEnv(), d.sink);

    d.pull(); // no-op
    target.dispatchEvent(new CustomEvent('tick', { detail: 42 }));
    d.pull(); // no-op
    expect(d.values.map(e => e.detail)).toEqual([42]);
  });

  it('run 시 리스너를 등록하고 cancel(talkback(2)) 시 제거한다', () => {
    const t = countingTarget();

    const d = drive<Event, never>();
    fromEvent(t.target, 'ping').run(rootEnv(), d.sink);
    expect(t.counts.adds).toBe(1);
    expect(t.live).toBe(1);

    d.cancel();
    expect(t.counts.removes).toBe(1);
    expect(t.live).toBe(0);

    // cancel 후에는 이벤트가 더 이상 전달되지 않는다.
    t.target.dispatchEvent(new Event('ping'));
    expect(d.values).toEqual([]);
  });

  it('scope.close로도 리스너가 제거된다(백스톱)', () => {
    const t = countingTarget();
    const env = rootEnv();
    const d = drive<Event, never>();
    fromEvent(t.target, 'ping').run(env, d.sink);

    env.scope.close({ _tag: 'Interrupt' });
    expect(t.counts.removes).toBe(1);
    expect(t.live).toBe(0);

    t.target.dispatchEvent(new Event('ping'));
    expect(d.values).toEqual([]);
  });

  it('Start 중 동기 cancel 시 리스너를 등록하지 않는다', () => {
    const t = countingTarget();

    // Start 핸드셰이크 도중 곧장 cancel하는 sink.
    const sink: Sink<Event, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Cancel);
      }
    };
    fromEvent(t.target, 'ping').run(rootEnv(), sink);

    expect(t.counts.adds).toBe(0); // 등록 자체를 스킵(불필요한 add/remove 왕복 없음)
    expect(t.live).toBe(0);
    t.target.dispatchEvent(new Event('ping')); // 등록 안 됐으니 무해
  });

  it('Start 중 동기 cancel이면 백스톱도 달지 않는다 — scope에 finalizer를 더하지 않는다', () => {
    const cancelOnStart: Sink<Event, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Cancel);
      }
    };
    const cancelled = rootEnv();
    const cancelledAdds = vi.spyOn(cancelled.scope, 'addFinalizer');
    fromEvent(new EventTarget(), 'ping').run(cancelled, cancelOnStart);

    const live = rootEnv();
    const liveAdds = vi.spyOn(live.scope, 'addFinalizer');
    fromEvent(new EventTarget(), 'ping').run(live, drive<Event, never>().sink);

    expect(cancelledAdds).not.toHaveBeenCalled();
    expect(liveAdds).toHaveBeenCalledTimes(1); // 같은 spy가 살아 있는 구독의 백스톱은 센다
  });

  it('options(capture 등)를 add/removeEventListener에 그대로 전달한다', () => {
    const target = new EventTarget();
    const seen: Array<AddEventListenerOptions | boolean | undefined> = [];
    const origAdd = target.addEventListener.bind(target);
    const origRemove = target.removeEventListener.bind(target);
    target.addEventListener = (type, cb, opts) => {
      seen.push(opts as AddEventListenerOptions | boolean | undefined);
      origAdd(type, cb, opts);
    };
    target.removeEventListener = (type, cb, opts) => {
      seen.push(opts as AddEventListenerOptions | boolean | undefined);
      origRemove(type, cb, opts);
    };

    const opts = { capture: true, passive: true };
    const d = drive<Event, never>();
    fromEvent(target, 'ping', opts).run(rootEnv(), d.sink);
    d.cancel();

    expect(seen).toEqual([opts, opts]); // add + remove 모두 동일 options
  });

  it('이미 닫힌 scope로 run하면 리스너를 등록하지 않고 Start 뒤 아무것도 내지 않는다', () => {
    const t = countingTarget();
    const env = rootEnv();
    env.scope.close(Exit.success);
    const d = drive<Event, never>();
    const tags: number[] = [];
    fromEvent(t.target, 'ping').run(env, signal => {
      tags.push(signal.tag);
      d.sink(signal);
    });

    t.target.dispatchEvent(new Event('ping'));
    expect(t.counts.adds).toBe(0);
    expect(t.live).toBe(0);
    expect(tags).toEqual([SinkSignalKind.Start]);
    expect(d.values).toEqual([]);
    expect(d.exits).toEqual([]);
  });

  it('Cancel 뒤 scope가 닫혀도 리스너를 한 번만 뗀다', () => {
    const t = countingTarget();
    const env = rootEnv();
    const d = drive<Event, never>();
    fromEvent(t.target, 'ping').run(env, d.sink);

    d.cancel();
    env.scope.close(Exit.interrupt); // 백스톱은 이미 뗀 리스너를 다시 떼지 않는다
    expect(t.counts.removes).toBe(1);
    expect(t.live).toBe(0);
  });

  it.each(defectiveInners)(
    'dispatch 프레임이 연 파이프라인 결함(%s)은 구독을 Failure(UnknownError)로 끝내고 리스너를 남기지 않는다',
    (_name, inner) => {
      const t = countingTarget();
      const boom = new Error('inner boom');
      const exits: Array<Exit<void, unknown>> = [];
      fromEvent(t.target, 'ping')
        .flatMap(() => inner(boom))
        .subscribe({ terminate: exit => exits.push(exit) });

      t.target.dispatchEvent(new Event('ping'));
      t.target.dispatchEvent(new Event('ping'));
      expect(exits).toHaveLength(1);
      expect(defectOf(exits[0])).toBe(boom);
      expect(t.live).toBe(0); // 터미널이 scope를 닫아 백스톱이 뗐다
    }
  );

  it('배달 중 소비자가 Cancel하고 던지면 리스너를 떼고 그 throw를 보고한다', async () => {
    const captured = captureUnhandled();
    try {
      const t = countingTarget();
      const boom = new Error('consumer boom');
      const consumer = ((type: number) => {
        if (type === 1) throw boom;
      }) as unknown as Callbag<Event, unknown>;
      fromEvent(t.target, 'ping').toCallbag()(0, consumer);

      t.target.dispatchEvent(new Event('ping'));
      expect(t.counts.removes).toBe(1);
      expect(t.live).toBe(0);
      await captured.flush();
      expect(captured.errors).toEqual([boom]);
    } finally {
      captured.restore();
    }
  });

  it('addEventListener가 던지면 구독은 Failure(UnknownError)로 끝나고, 붙지 않은 리스너는 떼지 않으며 catchAll이 잡는다', () => {
    const t = countingTarget();
    const addBoom = new Error('add boom');
    t.target.addEventListener = () => {
      throw addBoom;
    };
    const exits: Array<Exit<void, unknown>> = [];
    fromEvent(t.target, 'ping').subscribe({
      terminate: exit => exits.push(exit),
    });

    expect(exits).toHaveLength(1);
    expect(defectOf(exits[0])).toBe(addBoom);
    expect(t.counts.removes).toBe(0);

    const recovered: unknown[] = [];
    fromEvent(t.target, 'ping')
      .catchAll(error => {
        recovered.push(error.defect);
        return Stream.of('fallback');
      })
      .subscribe(value => recovered.push(value));
    expect(recovered).toEqual([addBoom, 'fallback']);
  });
});
