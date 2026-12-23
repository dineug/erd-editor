import { describe, expect, it } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Signal, Stream } from '@/index';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import { captureUnhandled, recordSignals } from '@/test-utils';

describe('Signal — 현재값 보유 리액티브 셀 (BehaviorSubject 동형)', () => {
  it('A. get — 초기값을 live로 반환한다', () => {
    const s = Signal.make(0);
    expect(s.get()).toBe(0);
  });

  it('B. behavior 구독 — 구독 즉시 현재값 1회 방출', () => {
    const s = Signal.make(7);
    const out: number[] = [];
    s.subscribe({ next: v => out.push(v) });
    expect(out).toEqual([7]); // 구독 즉시 현재값
  });

  it('C. set — 구독자에 통지 + get 반영', () => {
    const s = Signal.make(0);
    const out: number[] = [];
    s.subscribe({ next: v => out.push(v) });
    s.set(1);
    s.set(2);
    expect(out).toEqual([0, 1, 2]); // 초기값 0 + 변경 1, 2
    expect(s.get()).toBe(2);
  });

  it('D. 늦은 구독자 — 즉시 최신 현재값을 받고 이후 변경을 잇는다', () => {
    const s = Signal.make(0);
    const a: number[] = [];
    s.subscribe({ next: v => a.push(v) });
    s.set(1);
    const b: number[] = []; // 늦은 구독자
    s.subscribe({ next: v => b.push(v) });
    s.set(2);
    expect(a).toEqual([0, 1, 2]);
    expect(b).toEqual([1, 2]); // 구독 시점 현재값 1부터
  });

  it('E. dedup — 같은 값(Object.is)이면 방출·get 변화 없음', () => {
    const s = Signal.make(5);
    const out: number[] = [];
    s.subscribe({ next: v => out.push(v) });
    s.set(5); // 무변경 → no-op
    s.set(5);
    expect(out).toEqual([5]); // 초기값만, 중복 없음
    expect(s.get()).toBe(5);
  });

  it('E-2. dedup은 Object.is — NaN은 같다(무방출), 새 객체 참조는 다르다(방출)', () => {
    const nan = Signal.make(Number.NaN);
    const nanOut: number[] = [];
    nan.subscribe({ next: v => nanOut.push(v) });
    nan.set(Number.NaN); // Object.is(NaN, NaN) === true → no-op
    expect(nanOut).toHaveLength(1);

    const obj = Signal.make<{ n: number }>({ n: 1 });
    const objOut: Array<{ n: number }> = [];
    obj.subscribe({ next: v => objOut.push(v) });
    obj.set({ n: 1 }); // 구조 동일하나 참조 다름 → 방출
    expect(objOut).toHaveLength(2);
  });

  it('F. multicast — 여러 구독자가 set을 함께 받는다', () => {
    const s = Signal.make(0);
    const a: number[] = [];
    const b: number[] = [];
    s.subscribe({ next: v => a.push(v) });
    s.subscribe({ next: v => b.push(v) });
    s.set(1);
    expect(a).toEqual([0, 1]);
    expect(b).toEqual([0, 1]);
  });

  it('G. per-subscriber dispose — 해당 구독자만 끊기고 나머지는 계속', () => {
    const s = Signal.make(0);
    const a: number[] = [];
    const b: number[] = [];
    const disposeA = s.subscribe({ next: v => a.push(v) });
    s.subscribe({ next: v => b.push(v) });
    s.set(1);
    disposeA();
    s.set(2);
    expect(a).toEqual([0, 1]); // dispose 후 미수신
    expect(b).toEqual([0, 1, 2]);
  });

  it('H. 재진입 — next 안에서 set하면 throw(가드), 거부된 set은 상태 미변경', () => {
    const s = Signal.make(0);
    let reentryError: unknown;
    s.subscribe({
      next: v => {
        if (v === 1) {
          try {
            s.set(2); // 통지 중 재진입 → throw
          } catch (e) {
            reentryError = e;
          }
        }
      },
    });
    expect(() => s.set(1)).not.toThrow(); // 바깥 set은 정상 완료
    expect(reentryError).toBeInstanceOf(Error);
    expect((reentryError as Error).message).toMatch(
      /^Signal\.set was re-entered/
    );
    expect(s.get()).toBe(1); // 재진입 set(2)는 거부 → 현재값 1 유지
  });

  it('I. asStream — 읽기전용 뷰(.get/.set/.push 미노출, s !== view, 동일 셀 behavior 구독)', () => {
    const s = Signal.make(9);
    const view = s.asStream();
    expect((view as { get?: unknown }).get).toBeUndefined();
    expect((view as { set?: unknown }).set).toBeUndefined();
    expect((view as { push?: unknown }).push).toBeUndefined();
    expect(view).not.toBe(s); // 새 래퍼(뷰)
    const out: number[] = [];
    view.subscribe({ next: v => out.push(v) });
    expect(out).toEqual([9]); // 뷰도 구독 즉시 현재값(behavior)
    s.set(10);
    expect(out).toEqual([9, 10]); // 같은 셀을 구독
  });

  it('J. operator 강등 — map 결과는 base Stream(.get/.set 미노출), behavior 유지', () => {
    const s = Signal.make(2);
    const mapped = s.map(x => x * 10);
    expect((mapped as { get?: unknown }).get).toBeUndefined();
    expect((mapped as { set?: unknown }).set).toBeUndefined();
    const out: number[] = [];
    mapped.subscribe({ next: v => out.push(v) });
    s.set(3);
    expect(out).toEqual([20, 30]); // 구독 즉시 현재값(2*10) + 변경(3*10)
  });

  it('K. facade 파리티 — make 함수 · instanceof Stream · 루트 배럴 배선', () => {
    expect(typeof Signal.make).toBe('function');
    expect(Signal.make(0) instanceof Stream).toBe(true);
    const s = Signal.make(0); // 루트 @dineug/fx(@/index) 배럴에서 import됨
    const out: number[] = [];
    s.subscribe({ next: v => out.push(v) });
    s.set(1);
    expect(out).toEqual([0, 1]);
  });

  it('L. 구독 배달(Start)이 던지면 유령 구독자가 남지 않는다', () => {
    const s = Signal.make(0);
    const ghostSeen: number[] = [];
    const ghost: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) throw new Error('start-throw');
      if (signal.tag === SinkSignalKind.Push) {
        ghostSeen.push(signal.value);
      }
    };
    expect(() => s.run(makeRootEnv(), ghost)).toThrow('start-throw'); // 삼키지 않는다
    s.set(1);
    s.set(2);
    expect(ghostSeen).toEqual([]); // 구독은 실패했다 — 이후 set을 받지 않는다
  });

  it('M. 현재값 배달이 던져도 같다', () => {
    const s = Signal.make(0);
    const seen: number[] = [];
    const ghost: Sink<number, never> = signal => {
      if (signal.tag !== SinkSignalKind.Push) return;
      if (signal.value === 0) throw new Error('current-value-throw');
      seen.push(signal.value);
    };
    expect(() => s.run(makeRootEnv(), ghost)).toThrow('current-value-throw');
    s.set(1);
    s.set(2);
    expect(seen).toEqual([]);
  });

  it('N. asStream 뷰도 같다 — 유령은 산 구독자·set 호출자를 오염시키지 않는다', () => {
    const s = Signal.make(0);
    const ghost: Sink<number, never> = signal => {
      if (signal.tag !== SinkSignalKind.Push) return;
      throw new Error('view-throw'); // 유령이 남으면 이후 set마다 다시 던진다
    };
    expect(() => s.asStream().run(makeRootEnv(), ghost)).toThrow('view-throw');
    const live: number[] = [];
    s.subscribe({ next: v => live.push(v) });
    expect(() => s.set(1)).not.toThrow(); // 걷혔으므로 set은 깨끗하다
    expect(live).toEqual([0, 1]);
  });

  it('O. 재진입 — 최초 replay 안의 set도 throw하고 상태는 그대로다', () => {
    const s = Signal.make(0);
    const seen: number[] = [];
    let replayError: unknown;
    s.subscribe({
      next: v => {
        seen.push(v);
        if (v !== 0) return;
        try {
          s.set(1); // 구독 배달도 통지 구간 — 재진입이다
        } catch (e) {
          replayError = e;
        }
      },
    });
    expect(replayError).toBeInstanceOf(Error);
    expect((replayError as Error).message).toMatch(
      /^Signal\.set was re-entered/
    );
    expect(seen).toEqual([0]); // 가드가 안 서면 [0, 1]
    expect(s.get()).toBe(0);
  });

  it('P. 재진입 — Start 배달 중 set은 throw하고 같은 값을 두 번 내지 않는다', () => {
    const s = Signal.make(0);
    const seen: number[] = [];
    const sink: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        s.set(7); // 등록은 끝났고 현재값 replay는 아직 — 중복 방출의 자리
        return;
      }
      if (signal.tag === SinkSignalKind.Push) {
        seen.push(signal.value);
      }
    };
    expect(() => s.run(makeRootEnv(), sink)).toThrow(
      'Signal.set was re-entered'
    );
    expect(seen).toEqual([]); // 가드가 안 서면 [7, 7]
    expect(s.get()).toBe(0);
  });

  it('Q. 통지 중 재구독은 허용하되 그 뒤의 재진입 set은 여전히 throw한다', () => {
    const s = Signal.make(0);
    const late: number[] = [];
    let reentryError: unknown;
    s.subscribe({
      next: v => {
        if (v !== 1) return;
        s.subscribe({ next: w => late.push(w) }); // 통지 중 새 구독자 — 막지 않는다
        try {
          s.set(2); // 재구독이 바깥 가드를 되돌렸다면 통과한다
        } catch (e) {
          reentryError = e;
        }
      },
    });
    s.set(1);
    expect(late).toEqual([1]); // 늦은 구독자는 현재값을 받는다
    expect(reentryError).toBeInstanceOf(Error);
    expect((reentryError as Error).message).toMatch(
      /^Signal\.set was re-entered/
    );
    expect(s.get()).toBe(1);
  });
});

describe('Signal — 통지 중 구독자 throw와 생존 술어', () => {
  it('구독자가 통지 중 던져도 set은 던지지 않고 그 구독자만 Failure로 끝나며 다음 set은 정상이다', async () => {
    const s = Signal.make(0);
    const a = recordSignals<number, never>(undefined, undefined, {
      onPush: value => {
        if (value === 1) throw new Error('raw-sibling-throw');
      },
    });
    const b: number[] = [];
    s.run(makeRootEnv(), a.sink);
    s.run(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Push) {
        b.push(signal.value);
      }
    });
    const captured = captureUnhandled();
    try {
      expect(() => s.set(1)).not.toThrow();
      expect(() => s.set(2)).not.toThrow();

      // 래퍼가 정산 Failure를 하류로 넘긴다 — 던진 구독자는 그 뒤 값을 받지 않는다.
      expect(a.log).toEqual([
        'Start',
        'Push:0',
        'Push:1',
        'Terminate:Failure:UE(raw-sibling-throw)',
      ]);
      expect(b).toEqual([0, 1, 2]);
      expect(s.get()).toBe(2);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });

  it('raw 구독자 안의 재진입 set은 그 구독자만 Failure(UnknownError)로 끝내고 바깥 set은 완료한다', async () => {
    const s = Signal.make(0);
    const a = recordSignals<number, never>(undefined, undefined, {
      onPush: value => {
        if (value === 1) {
          s.set(2); // 재진입 throw를 잡지 않는다
        }
      },
    });
    s.run(makeRootEnv(), a.sink);
    const captured = captureUnhandled();
    try {
      expect(() => s.set(1)).not.toThrow();

      expect(a.log.slice(0, 2)).toEqual(['Start', 'Push:0']);
      expect(a.log).toHaveLength(4);
      expect(a.log[2]).toBe('Push:1');
      expect(a.log[3]).toMatch(
        /^Terminate:Failure:UE\(Signal\.set was re-entered/
      );
      expect(s.get()).toBe(1); // 거부된 재진입 set은 상태를 바꾸지 않는다
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });

  it('Start 중 Cancel한 sink에는 현재값을 보내지 않는다', () => {
    const s = Signal.make(7);
    const probe = recordSignals<number, never>(undefined, undefined, {
      onStart: talkback => talkback(TalkbackKind.Cancel),
    });
    s.run(makeRootEnv(), probe.sink);
    s.set(1);

    expect(probe.log).toEqual(['Start']);
  });

  it('앞 구독자가 뒤 형제를 Cancel하면 뒤 형제는 그 set을 받지 않는다', () => {
    const s = Signal.make(0);
    const b = recordSignals<number, never>();
    s.run(
      makeRootEnv(),
      recordSignals<number, never>(undefined, undefined, {
        onPush: value => {
          if (value === 1) {
            b.cancel();
          }
        },
      }).sink
    );
    s.run(makeRootEnv(), b.sink);
    s.set(1);

    expect(b.log).toEqual(['Start', 'Push:0']);
  });

  it('같은 sink 함수로 두 번 구독하면 등록이 둘이고 한쪽 Cancel은 다른 쪽을 끊지 않는다', () => {
    const s = Signal.make(0);
    const seen: number[] = [];
    const talkbacks: Talkback[] = [];
    const sink: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkbacks.push(signal.talkback);
      } else if (signal.tag === SinkSignalKind.Push) {
        seen.push(signal.value);
      }
    };
    s.run(makeRootEnv(), sink);
    s.run(makeRootEnv(), sink);
    talkbacks[0]!(TalkbackKind.Cancel);
    s.set(1);
    expect(seen).toEqual([0, 0, 1]);
  });
});

/**
 * 타입 음성 단언 — 강등/asStream 표면이 .get/.set/.push를 타입에서도 막는지 굳힌다. 표면이 열리면 tsc --noEmit이
 * 미사용 ts-expect-error 디렉티브로 붉는다. 런타임 짝은 위 I/J 단언이고, 여기 호출은 실행하지 않는다.
 */
function _typeOnlyNegativeAssertions() {
  const s = Signal.make(0);
  // @ts-expect-error I: asStream 뷰(base Stream)에는 set이 없다
  s.asStream().set(1);
  // @ts-expect-error J: map 강등 결과(base Stream)에는 get이 없다
  s.map(x => x).get();
  // @ts-expect-error J: map 강등 결과(base Stream)에는 set이 없다
  s.map(x => x).set(1);
}
void _typeOnlyNegativeAssertions;
