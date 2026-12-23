import { describe, expect, it, vi } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, Stream, Subject, type UnknownError } from '@/index';
import { type Sink, SinkSignalKind, TalkbackKind } from '@/stream/types';
import {
  captureUnhandled,
  collect,
  describeExit,
  recordSignals,
} from '@/test-utils';

describe('Subject — 핫 multicast (rxjs plain Subject)', () => {
  it('A. multicast — 두 구독자가 push를 동기로 함께 받는다', () => {
    const subj = Subject.make<number>();
    const a: number[] = [];
    const b: number[] = [];
    subj.subscribe({ next: v => a.push(v) });
    subj.subscribe({ next: v => b.push(v) });
    subj.push(1);
    subj.push(2);
    expect(a).toEqual([1, 2]);
    expect(b).toEqual([1, 2]);
  });

  it('B. lossy — 구독 전 push는 그 구독자가 수신하지 않는다(replay 없음)', () => {
    const subj = Subject.make<number>();
    subj.push(0); // 구독자 0 → 유실
    const a: number[] = [];
    subj.subscribe({ next: v => a.push(v) });
    subj.push(1);
    const b: number[] = []; // 늦은 구독자
    subj.subscribe({ next: v => b.push(v) });
    subj.push(2);
    expect(a).toEqual([1, 2]);
    expect(b).toEqual([2]); // 1은 구독 전이라 미수신(현재값 보유 없음)
  });

  it('C-1. terminal replay(success) — close 후 신규 구독은 즉시 success', () => {
    const subj = Subject.make<number>();
    subj.terminate(Exit.success);
    const { exit, values } = collect(subj); // 동기 종료 → collect로 캡처
    expect(values).toEqual([]); // 값 replay 없음
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('C-2. terminal replay(failure) — close(fail) 후 신규 구독은 즉시 Failure replay', () => {
    const subj = Subject.make<number, string>();
    subj.terminate(Exit.fail('boom'));
    const { exit, values } = collect(subj);
    expect(values).toEqual([]);
    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
  });

  it('D. 멱등 close — terminate 후 push/terminate는 no-op', () => {
    const subj = Subject.make<number, string>();
    const out: number[] = [];
    let terminations = 0;
    let lastExit: Exit<void, string | UnknownError> | undefined;
    subj.subscribe({
      next: v => out.push(v),
      terminate: e => {
        terminations += 1;
        lastExit = e;
      },
    });
    subj.push(1);
    subj.terminate(Exit.success);
    subj.push(2); // no-op
    subj.terminate(Exit.fail('late')); // no-op
    expect(out).toEqual([1]);
    expect(terminations).toBe(1); // 첫 terminate만 관측
    expect(lastExit !== undefined && Exit.isSuccess(lastExit)).toBe(true);
  });

  it('E. 재진입(push-within-push) — next 안에서 push해도 누락/중복/예외 없음', () => {
    const subj = Subject.make<number>();
    const a: number[] = [];
    const b: number[] = [];
    let reentered = false;
    subj.subscribe({
      next: v => {
        a.push(v);
        if (v === 1 && !reentered) {
          reentered = true;
          subj.push(99); // 재진입 push
        }
      },
    });
    subj.subscribe({ next: v => b.push(v) });
    expect(() => subj.push(1)).not.toThrow();
    // 배달은 깊이 우선이다 — a가 1을 받는 중에 흘린 99의 라운드가 먼저 끝나 b는 99를 1보다 먼저 받는다.
    expect(a).toEqual([1, 99]);
    expect(b).toEqual([99, 1]);
  });

  it('E. 재진입(terminate-within-push) — next 안 terminate 시 전 구독자 정확히 1회 terminate, 중복 push 0', () => {
    const subj = Subject.make<number>();
    const aPush: number[] = [];
    const bPush: number[] = [];
    let aTerm = 0;
    let bTerm = 0;
    subj.subscribe({
      next: v => {
        aPush.push(v);
        subj.terminate(Exit.success); // push 처리 중 종료
      },
      terminate: () => {
        aTerm += 1;
      },
    });
    subj.subscribe({
      next: v => bPush.push(v),
      terminate: () => {
        bTerm += 1;
      },
    });
    expect(() => subj.push(1)).not.toThrow();
    expect(aPush).toEqual([1]);
    expect(bPush).toEqual([]); // 발행자가 종료 뒤 Push를 보내지 않는다(중복 0)
    expect(aTerm).toBe(1); // 정확히 1회
    expect(bTerm).toBe(1); // 정확히 1회
  });

  it('F. per-subscriber dispose — 해당 구독자만 제거, 나머지는 계속 수신', () => {
    const subj = Subject.make<number>();
    const a: number[] = [];
    const b: number[] = [];
    const disposeA = subj.subscribe({ next: v => a.push(v) });
    subj.subscribe({ next: v => b.push(v) });
    subj.push(1);
    disposeA();
    subj.push(2);
    expect(a).toEqual([1]);
    expect(b).toEqual([1, 2]);
  });

  it('I. 무자원/누수 없음 — 전 구독 dispose 후 push는 무효과·재구독 정상', () => {
    const subj = Subject.make<number>();
    const a: number[] = [];
    const b: number[] = [];
    const dA = subj.subscribe({ next: v => a.push(v) });
    const dB = subj.subscribe({ next: v => b.push(v) });
    dA();
    dB();
    subj.push(1); // 구독자 0 → 아무에게도 안 감(죽은 슬롯 누수 없음)
    expect(a).toEqual([]);
    expect(b).toEqual([]);
    // 허브 재사용 — 새 구독은 정상 동작
    const c: number[] = [];
    subj.subscribe({ next: v => c.push(v) });
    subj.push(2);
    expect(c).toEqual([2]);
  });

  it('G. operator 강등 — map/pipe/filter 결과는 base Stream(.push 미노출, 런타임)', () => {
    const subj = Subject.make<number>();
    expect((subj.map(x => x) as { push?: unknown }).push).toBeUndefined();
    expect((subj.pipe() as { push?: unknown }).push).toBeUndefined();
    expect(
      (subj.pipe(Stream.map((x: number) => x)) as { push?: unknown }).push
    ).toBeUndefined();
    expect(
      (subj.filter(x => x > 0) as { push?: unknown }).push
    ).toBeUndefined();
  });

  it('H. asStream — 읽기전용 Stream 뷰(.push 미노출, subj !== view, 동일 허브 구독)', () => {
    const subj = Subject.make<number>();
    const view = subj.asStream();
    expect((view as { push?: unknown }).push).toBeUndefined();
    expect(view).not.toBe(subj); // 새 래퍼(뷰)
    const out: number[] = [];
    view.subscribe({ next: v => out.push(v) });
    subj.push(7);
    expect(out).toEqual([7]); // 뷰는 같은 허브를 구독
  });

  it('K. facade 파리티 — make 함수 · instanceof Stream · subscribe · 루트 배럴 배선', () => {
    expect(typeof Subject.make).toBe('function');
    expect(Object.keys(Subject)).toEqual(['make']);
    expect(Subject.make<number>() instanceof Stream).toBe(true);
    const subj = Subject.make<number>(); // 루트 @dineug/fx(@/index) 배럴에서 import됨
    const out: number[] = [];
    subj.subscribe({ next: v => out.push(v) });
    subj.push(5);
    expect(out).toEqual([5]);
  });
});

describe('Subject — 하류 operator 호환(고정 테스트)', () => {
  it('안전 — map/filter/take 동기 passthrough 정상', () => {
    const subj = Subject.make<number>();
    const mapped: number[] = [];
    const filtered: number[] = [];
    const taken: number[] = [];
    let takeTerminated = false;
    subj.map(x => x * 10).subscribe({ next: v => mapped.push(v) });
    subj
      .filter(x => x % 2 === 0)
      .subscribe({
        next: v => filtered.push(v),
      });
    subj.take(2).subscribe({
      next: v => taken.push(v),
      terminate: () => {
        takeTerminated = true;
      },
    });
    subj.push(1);
    subj.push(2);
    subj.push(3);
    expect(mapped).toEqual([10, 20, 30]);
    expect(filtered).toEqual([2]);
    expect(taken).toEqual([1, 2]); // take(2)에서 정확히 종료
    expect(takeTerminated).toBe(true);
  });

  it('안전 — switchMap은 직전 inner를 취소한다(정상)', () => {
    const subj = Subject.make<number>();
    const innerA = Subject.make<string>();
    const innerB = Subject.make<string>();
    const out: string[] = [];
    subj
      .switchMap(n => (n === 1 ? innerA : innerB).asStream())
      .subscribe({ next: s => out.push(s) });
    subj.push(1); // innerA 구독
    innerA.push('a1');
    subj.push(2); // 직전 innerA 취소 + innerB 구독
    innerA.push('a2'); // innerA 취소됨 → 유실
    innerB.push('b1');
    expect(out).toEqual(['a1', 'b1']);
  });

  it.each<
    [
      string,
      (
        source: Subject<number, never>,
        inner: (n: number) => Stream<string, never, never>
      ) => Stream<string, never, never>,
    ]
  >([
    ['concatMap', (source, inner) => source.concatMap(inner)],
    [
      'flatMap({ concurrency: 1 })',
      (source, inner) => source.flatMap(inner, { concurrency: 1 }),
    ],
  ])(
    '%s은 Subject 위에서도 앞 inner가 끝난 뒤에야 다음 inner를 구독한다',
    (_name, chain) => {
      const subj = Subject.make<number>();
      const innerA = Subject.make<string>();
      const innerB = Subject.make<string>();
      const out: string[] = [];
      chain(subj, n => (n === 1 ? innerA : innerB)).subscribe({
        next: s => out.push(s),
      });
      subj.push(1);
      subj.push(2); // Subject는 수요를 기다리지 않는다 — 넘친 값은 줄을 선다
      innerB.push('lost'); // 아직 구독 전이라 유실된다
      innerA.push('a');
      expect(out).toEqual(['a']);
      innerA.terminate(Exit.success);
      innerB.push('b');
      expect(out).toEqual(['a', 'b']);
    }
  );

  it('주의 — debounce는 타이머 기반으로 동작한다(fake-timer 스모크)', () => {
    vi.useFakeTimers();
    try {
      const subj = Subject.make<number>();
      const out: number[] = [];
      subj.debounce(() => 100).subscribe({ next: v => out.push(v) });
      subj.push(1);
      subj.push(2);
      subj.push(3);
      expect(out).toEqual([]); // 타이머 진행 전엔 미방출
      vi.advanceTimersByTime(100);
      expect(out).toEqual([3]); // 잠잠해진 뒤 마지막 값만(trailing)
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Subject — fan-out 격리 (구독자 throw)', () => {
  /** 구독 경계(terminal/subscribe)를 우회하는 raw sink — Stream.run의 공개 저수준 SPI 경로. */
  const siblingSink = <A>(
    seen: unknown[],
    opts: {
      throwOnPush?: boolean;
      throwOnTerminate?: boolean;
      exits?: Array<Exit<void, unknown>>;
    } = {}
  ): Sink<A, never> => {
    return signal => {
      if (signal.tag === SinkSignalKind.Start) return;
      if (signal.tag === SinkSignalKind.Push) {
        if (opts.throwOnPush) throw new Error('sibling-push-throw');
        seen.push(signal.value);
        return;
      }
      opts.exits?.push(signal.exit);
      if (opts.throwOnTerminate) throw new Error('sibling-terminate-throw');
      seen.push('TERMINATED');
    };
  };

  it('I-1. 값 fan-out — 앞 형제가 던져도 뒤 형제가 값을 받는다', async () => {
    const subj = Subject.make<number>();
    const env = makeRootEnv();
    const aExits: Array<Exit<void, unknown>> = [];
    const b: unknown[] = [];
    subj.run(
      env,
      siblingSink<number>([], { throwOnPush: true, exits: aExits })
    );
    subj.run(env, siblingSink<number>(b));
    const captured = captureUnhandled();
    try {
      // 생산자 프레임은 그 구독자의 오류를 받을 자격이 없다 — 던진 형제만 Failure로 끝나고 빠진다.
      expect(() => subj.push(1)).not.toThrow();
      expect(b).toEqual([1]); // 배달은 완주
      expect(aExits.map(describeExit)).toEqual([
        'Failure:UE(sibling-push-throw)',
      ]);
      subj.push(2);
      expect(aExits).toHaveLength(1); // 빠진 형제는 이후 push를 받지 않는다
      expect(b).toEqual([1, 2]);
      await captured.flush();
      expect(captured.errors).toEqual([]); // Failure로 전달한 오류는 보고하지 않는다
    } finally {
      captured.restore();
    }
  });

  it('I-2. 종료 fan-out — 앞 형제가 던져도 뒤 형제가 종료를 받는다', async () => {
    const subj = Subject.make<number>();
    const env = makeRootEnv();
    const b: unknown[] = [];
    subj.run(env, siblingSink<number>([], { throwOnTerminate: true }));
    subj.run(env, siblingSink<number>(b));
    const captured = captureUnhandled();
    try {
      // 종료 라운드의 throw는 더 전할 신호가 없다 — 형제를 막지 않고 훅으로 보고된다.
      expect(() => subj.terminate(Exit.success)).not.toThrow();
      expect(b).toEqual(['TERMINATED']);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('sibling-terminate-throw')]);
    } finally {
      captured.restore();
    }
  });

  it('I-3. 둘이 던지면 각자 Failure로 끝나고 셋째는 받는다', async () => {
    const subj = Subject.make<number>();
    const env = makeRootEnv();
    const c: unknown[] = [];
    const exits: Record<string, string[]> = { first: [], second: [] };
    const thrower =
      (tag: string): Sink<number, never> =>
      signal => {
        if (signal.tag === SinkSignalKind.Terminate) {
          exits[tag].push(describeExit(signal.exit));
          return;
        }
        if (signal.tag === SinkSignalKind.Push) throw new Error(tag);
      };
    subj.run(env, thrower('first'));
    subj.run(env, thrower('second'));
    subj.run(env, siblingSink<number>(c));
    const captured = captureUnhandled();
    try {
      expect(() => subj.push(1)).not.toThrow();
      // 에러 신원 — 각자 자기 throw를 Failure로 본다(삼킴·치환 방지).
      expect(exits).toEqual({
        first: ['Failure:UE(first)'],
        second: ['Failure:UE(second)'],
      });
      expect(c).toEqual([1]); // 둘이 던져도 셋째는 받는다
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });

  it('I-4. 구독 배달이 던지면 유령 구독자가 남지 않는다', () => {
    const subj = Subject.make<number>();
    const env = makeRootEnv();
    const ghostSeen: number[] = [];
    const ghost: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) throw new Error('start-throw');
      if (signal.tag === SinkSignalKind.Push) {
        ghostSeen.push(signal.value);
      }
    };
    expect(() => subj.run(env, ghost)).toThrow('start-throw');
    subj.push(1);
    expect(ghostSeen).toEqual([]); // 구독은 실패했다 — 이후 push를 받지 않는다
  });

  it('I-6. 공개 subscribe 경로는 이미 봉인돼 있다 — next가 던진 구독도 형제도 다음 값을 받는다', async () => {
    const captured = captureUnhandled();
    try {
      const subj = Subject.make<number>();
      const a: number[] = [];
      const b: number[] = [];
      subj.subscribe({
        next: v => {
          a.push(v);
          throw new Error(`consumer-throw ${v}`);
        },
      });
      subj.subscribe({ next: v => b.push(v) });
      expect(() => {
        subj.push(1);
        subj.push(2);
      }).not.toThrow(); // 구독자發 예외는 구독 경계를 넘지 않는다
      expect(a).toEqual([1, 2]);
      expect(b).toEqual([1, 2]);
      await captured.flush();
      // 구독자의 throw는 구독을 끝내지 않고 값마다 훅으로 보고된다.
      expect(captured.errors).toEqual([
        new Error('consumer-throw 1'),
        new Error('consumer-throw 2'),
      ]);
    } finally {
      captured.restore();
    }
  });
});

describe('Subject — 발행자 재검사', () => {
  it('앞 raw 구독자가 Push 처리 중 terminate하면 뒤 raw 구독자는 종료 뒤 값을 받지 않는다', () => {
    const s = Subject.make<number>();
    s.run(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Push) {
        s.terminate(Exit.success);
      }
    });
    const b = recordSignals<number, never>();
    s.run(makeRootEnv(), b.sink);
    s.push(1);

    expect(b.log).toEqual(['Start', 'Terminate:Success']);
  });

  it('앞 구독자가 뒤 형제를 Cancel하면 뒤 형제는 그 push를 받지 않는다', () => {
    const s = Subject.make<number>();
    const b = recordSignals<number, never>();
    s.run(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Push) {
        b.cancel();
      }
    });
    s.run(makeRootEnv(), b.sink);
    s.push(1);

    expect(b.log).toEqual(['Start']);
  });

  it('종료 라운드 중 Cancel한 형제는 종료를 받지 않는다', () => {
    const s = Subject.make<number>();
    const b = recordSignals<number, never>();
    s.run(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Terminate) {
        b.cancel();
      }
    });
    s.run(makeRootEnv(), b.sink);
    s.terminate(Exit.success);

    expect(b.log).toEqual(['Start']);
  });

  it('닫힌 Subject에 Start 중 Cancel하면 종료 replay를 보내지 않는다', () => {
    const s = Subject.make<number>();
    s.terminate(Exit.success);
    const probe = recordSignals<number, never>(undefined, undefined, {
      onStart: talkback => talkback(TalkbackKind.Cancel),
    });
    s.run(makeRootEnv(), probe.sink);

    expect(probe.log).toEqual(['Start']);
  });
});

/**
 * 타입 양성 단언 — Subject<A, E> 표기 대입, push·terminate 호출, E 기본값(never)인 Subject의
 * terminate(Exit.success)가 타입 검사를 지나는지 굳힌다. 판정은 tsc --noEmit이 하고 실행하지 않는다.
 */
function _typeOnlyPositiveSignatures() {
  const subj: Subject<number, string> = Subject.make<number, string>();
  subj.push(1);
  subj.terminate(Exit.fail('e'));
  const sDefault = Subject.make<number>();
  sDefault.terminate(Exit.success);
}
void _typeOnlyPositiveSignatures;

/**
 * 타입 음성 단언 — 강등/asStream 표면이 .push를 타입에서도 막는지 굳힌다. 표면이 열리면 tsc --noEmit이 미사용
 * ts-expect-error 디렉티브로 붉는다. 런타임 짝은 위 G/H 단언이고, 여기 호출은 실행하지 않는다.
 */
function _typeOnlyNegativeAssertions() {
  const subj = Subject.make<number>();
  // @ts-expect-error G: operator 강등 결과(base Stream)에는 push가 없다
  subj.map(x => x).push(1);
  // @ts-expect-error G: pipe 결과(base Stream)에는 push가 없다
  subj.pipe(Stream.map((x: number) => x)).push(1);
  // @ts-expect-error G: 인자 없는 pipe() 결과(base Stream)에도 push가 없다
  subj.pipe().push(1);
  // @ts-expect-error H: asStream 뷰(base Stream)에는 push가 없다
  subj.asStream().push(1);
  // @ts-expect-error Subject에는 현재값 보유 변형이 없다 — Signal.make를 쓴다
  Subject.behavior<number>(0);
}
void _typeOnlyNegativeAssertions;
