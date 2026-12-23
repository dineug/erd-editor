import * as rx from 'rxjs';
import { describe, expect, it } from 'vite-plus/test';

import {
  boomOn,
  type Probe,
  runBoth,
  type Scenario,
} from '@/conformance/harness';
import { type Group, Stream } from '@/index';

type AnyStream = Stream<any, any, never>;
type AnyObservable = rx.Observable<any>;

/** 두 쪽이 구독(+이름)과 해제(-이름)를 적는 칸 — 값 기록과 따로 두어 해제 순서만 견준다. */
const makeLives = () => {
  const lives = { rxjs: [] as string[], fx: [] as string[] };
  return {
    lives,
    rx: (name: string, source: AnyObservable): AnyObservable =>
      rx.defer(() => {
        lives.rxjs.push(`+${name}`);
        return source.pipe(rx.finalize(() => lives.rxjs.push(`-${name}`)));
      }),
    fx: (name: string, source: AnyStream): AnyStream =>
      Stream.defer(() => {
        lives.fx.push(`+${name}`);
        return source.finalize(() => lives.fx.push(`-${name}`));
      }),
  };
};

const boom = (): never => {
  throw new Error('boom');
};

/** 바깥은 입력 0이고 값 i가 입력 i를 inner로 고르는 세 연산자. */
const flatteners: Array<
  [
    string,
    (f: (v: number) => AnyObservable) => rx.OperatorFunction<any, any>,
    (s: AnyStream, f: (v: number) => AnyStream) => AnyStream,
  ]
> = [
  ['flatMap', f => rx.mergeMap(f), (s, f) => s.flatMap(f)],
  [
    'flatMap(concurrency 2)',
    f => rx.mergeMap(f, 2),
    (s, f) => s.flatMap(f, { concurrency: 2 }),
  ],
  ['concatMap', f => rx.concatMap(f), (s, f) => s.concatMap(f)],
  ['switchMap', f => rx.switchMap(f), (s, f) => s.switchMap(f)],
];

describe.each(flatteners)('rxjs 대조 — %s', (name, op, chain) => {
  /** 입력 0이 고른 입력을 펼친다. 구독과 해제도 함께 견준다. */
  const play = async (
    scenario: Pick<Scenario, 'script' | 'onNext'>,
    settle: (lives: string[]) => string[] = lives => lives
  ) => {
    const track = makeLives();
    const { rxjs, fx } = await runBoth({
      inputs: 4,
      rx: (outer, ...inner) =>
        track
          .rx('outer', outer)
          .pipe(op(i => track.rx(String(i), inner[i - 1]))),
      fx: (outer, ...inner) =>
        chain(track.fx('outer', outer), i => track.fx(String(i), inner[i - 1])),
      ...scenario,
    });
    expect(fx).toEqual(rxjs);
    expect(settle(track.lives.fx)).toEqual(settle(track.lives.rxjs));
    return { trace: rxjs, lives: track.lives.rxjs };
  };

  // 실패에서 fx는 실패한 쪽이 자기 Exit으로 먼저 닫히고 rxjs는 구독한 순서로 놓는다 — 짝이 맞는지만 견준다.
  const sorted = (lives: string[]) => [...lives].sort();

  it('핫 소스의 값이 겹쳐 와도 자리와 순서가 같다', async () => {
    const { trace, lives } = await play({
      script: p => {
        [1, 2, 3].forEach(v => p.next(v));
        [1, 2, 3].forEach(i => p.next(`a${i}`, i));
        p.mark('1 끝');
        p.complete(1);
        [1, 2, 3].forEach(i => p.next(`b${i}`, i));
        p.mark('바깥 끝');
        p.complete();
        p.complete(3);
        p.next('c2', 2);
        p.complete(2);
      },
    });
    const expected: Record<string, unknown[]> = {
      flatMap: [
        ...['a1', 'a2', 'a3', '-- 1 끝', 'b2', 'b3', '-- 바깥 끝'],
        ...['c2', 'complete'],
      ],
      'flatMap(concurrency 2)': [
        ...['a1', 'a2', '-- 1 끝', 'b2', 'b3', '-- 바깥 끝'],
        ...['c2', 'complete'],
      ],
      // 3은 2가 끝난 뒤에야 구독되고, 그때 이미 끝난 입력이라 곧장 완료한다.
      concatMap: ['a1', '-- 1 끝', 'b2', '-- 바깥 끝', 'c2', 'complete'],
      switchMap: ['a3', '-- 1 끝', 'b3', '-- 바깥 끝', 'complete'],
    };
    expect(trace.log).toEqual(expected[name]);
    expect(lives.filter(life => life === '+3')).toEqual(['+3']);
  });

  it('바깥이 먼저 끝나면 남은 inner까지 기다려 완료한다', async () => {
    const { trace } = await play({
      script: p => {
        p.next(1);
        p.complete();
        p.mark('바깥 끝');
        p.next('a', 1);
        p.complete(1);
      },
    });
    expect(trace.log).toEqual(['-- 바깥 끝', 'a', 'complete']);
  });

  it('inner가 실패하면 바깥과 형제를 놓고 error로 끝난다', async () => {
    const { trace } = await play(
      {
        script: p => {
          [1, 2].forEach(v => p.next(v));
          p.error('inner', name === 'switchMap' ? 2 : 1);
          p.next('늦은 값', 2);
          p.next(3);
        },
      },
      sorted
    );
    expect(trace).toEqual({ log: ['error: inner'], reported: [] });
  });

  it('바깥이 실패하면 도는 inner를 놓고 바로 error로 끝난다', async () => {
    const { trace, lives } = await play(
      {
        script: p => {
          p.next(1);
          p.next('a', 1);
          p.error('outer');
          p.next('늦은 값', 1);
        },
      },
      sorted
    );
    expect(trace).toEqual({ log: ['a', 'error: outer'], reported: [] });
    expect(lives).toContain('-1');
  });

  it('next 안에서 떠나면 inner와 바깥이 함께 놓이고 아무것도 더 오지 않는다', async () => {
    const { trace, lives } = await play({
      onNext: (value, p) => {
        if (value === 'b') p.unsubscribe();
      },
      script: p => {
        p.next(1);
        p.next('a', 1);
        p.next('b', 1);
        p.next('c', 1);
        p.next(2);
        p.complete();
      },
    });
    expect(trace.log).toEqual(['a', 'b']);
    expect(sorted(lives)).toEqual(['+1', '+outer', '-1', '-outer']);
  });

  it('구독자가 next 안에서 바깥 값을 되보내도 순서가 같다', async () => {
    const { trace } = await play({
      onNext: (value, p) => {
        if (value === 'a') p.next(2);
        if (value === 'a') p.next('재진입', 2);
        p.mark(`end ${value}`);
      },
      script: p => {
        p.next(1);
        p.next('a', 1);
        p.next('b', 1);
        p.complete(1);
        p.next('c', 2);
      },
    });
    const early = ['a', '재진입', '-- end 재진입', '-- end a'];
    const tail = ['c', '-- end c'];
    const expected: Record<string, unknown[]> = {
      flatMap: [...early, 'b', '-- end b', ...tail],
      'flatMap(concurrency 2)': [...early, 'b', '-- end b', ...tail],
      concatMap: ['a', '-- end a', 'b', '-- end b', ...tail],
      switchMap: [...early, ...tail],
    };
    expect(trace.log).toEqual(expected[name]);
  });

  it('투영 함수가 던지면 도는 inner를 놓고 error로 끝난다', async () => {
    const { rxjs, fx } = await runBoth({
      inputs: 2,
      rx: (outer, inner) => outer.pipe(op(v => (v === 1 ? inner : boom()))),
      fx: (outer, inner) => chain(outer, v => (v === 1 ? inner : boom())),
      script: p => {
        p.next(1);
        p.next('a', 1);
        p.next(2);
        p.mark('2 뒤');
        p.next('b', 1);
        p.complete(1);
        p.next(1);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(
      name === 'concatMap'
        ? ['a', '-- 2 뒤', 'b', 'error: boom']
        : ['a', 'error: boom', '-- 2 뒤']
    );
  });
});

describe('rxjs 대조 — 투영 함수 안의 재진입', () => {
  /** 값 1을 펼치는 중에 act가 바깥을 건드린다. */
  const playInside = (
    [, op, chain]: (typeof flatteners)[number],
    act: (probe: Probe) => void
  ) => {
    let probe: Probe;
    const touch = (v: number) => {
      if (v === 1) act(probe);
    };
    return runBoth({
      rx: a => a.pipe(op(v => (touch(v), rx.of(`inner ${v}`)))),
      fx: a => chain(a, v => (touch(v), Stream.of(`inner ${v}`))),
      script: p => {
        probe = p;
        p.next(1);
        p.mark('1 뒤');
      },
    });
  };

  it.each(flatteners)(
    '%s — 투영 함수가 바깥을 끝내도 자리가 차 있으면 그 inner를 마저 낸다',
    async (...row) => {
      const { rxjs, fx } = await playInside(row, p => p.complete());
      expect(fx).toEqual(rxjs);
      expect(rxjs.log).toEqual(
        // switchMap의 자리는 첫 inner가 서야 찬다.
        row[0] === 'switchMap'
          ? ['complete', '-- 1 뒤']
          : ['inner 1', 'complete', '-- 1 뒤']
      );
    }
  );

  it.each(flatteners)(
    '%s — 투영 함수가 되보낸 바깥 값의 순서가 같다',
    async (...row) => {
      const { rxjs, fx } = await playInside(row, p => p.next(2));
      expect(fx).toEqual(rxjs);
      expect(rxjs.log).toEqual(
        row[0] === 'concatMap'
          ? ['inner 1', 'inner 2', '-- 1 뒤']
          : ['inner 2', 'inner 1', '-- 1 뒤']
      );
    }
  );

  it('switchMap — 직전 inner가 돌던 자리에서는 투영 함수가 바깥을 끝내도 새 inner를 낸다', async () => {
    let probe: Probe;
    const finishOn2 = (v: number) => {
      if (v === 2) probe.complete();
    };
    const { rxjs, fx } = await runBoth({
      rx: a =>
        a.pipe(
          rx.switchMap(v => {
            finishOn2(v);
            return v === 1 ? rx.interval(1e9) : rx.of('inner 2');
          })
        ),
      fx: a =>
        a.switchMap(v => {
          finishOn2(v);
          return (
            v === 1 ? Stream.interval(1e9) : Stream.of('inner 2')
          ) as AnyStream;
        }),
      script: p => {
        probe = p;
        p.next(1);
        p.next(2);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['inner 2', 'complete']);
  });
});

describe('rxjs 대조 — switchMap의 갈아치움', () => {
  it('직전 inner를 놓은 뒤에 투영 함수를 부르고 새 inner를 구독한다', async () => {
    const track = makeLives();
    const { rxjs, fx } = await runBoth({
      inputs: 3,
      rx: (outer, ...inner) =>
        outer.pipe(
          rx.switchMap(i => {
            track.lives.rxjs.push(`f${i}`);
            return track.rx(String(i), inner[i - 1]!);
          })
        ),
      fx: (outer, ...inner) =>
        outer.switchMap(i => {
          track.lives.fx.push(`f${i}`);
          return track.fx(String(i), inner[i - 1]!);
        }),
      script: p => [1, 2].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(track.lives.fx).toEqual(track.lives.rxjs);
    expect(track.lives.rxjs).toEqual(['f1', '+1', '-1', 'f2', '+2']);
  });
});

describe('rxjs 대조 — merge·concat', () => {
  it('merge는 멤버를 순서대로 모두 구독하고 전부 끝나야 완료한다', async () => {
    const { rxjs, fx } = await runBoth({
      inputs: 2,
      rx: (a, b) => rx.merge(a, rx.of('동기'), b),
      fx: (a, b) => Stream.merge(a, Stream.of('동기'), b),
      script: p => {
        p.next('b1', 1);
        p.next('a1');
        p.complete();
        p.next('b2', 1);
        p.complete(1);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['동기', 'b1', 'a1', 'b2', 'complete']);
  });

  it('merge의 한 멤버가 실패하면 나머지를 놓고 error로 끝난다', async () => {
    const { rxjs, fx } = await runBoth({
      inputs: 2,
      rx: (a, b) => rx.merge(a, b),
      fx: (a, b) => Stream.merge(a, b),
      script: p => {
        p.next('a1');
        p.error('b', 1);
        p.next('a2');
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['a1', 'error: b']);
  });

  it('merge의 앞 멤버가 동기로 실패하면 뒤 멤버는 구독하지 않는다', async () => {
    const track = makeLives();
    const { rxjs, fx } = await runBoth({
      rx: a =>
        rx.merge(
          rx.throwError(() => 'a'),
          track.rx('b', a)
        ),
      fx: a => Stream.merge(Stream.fail('a'), track.fx('b', a)),
      script: () => {},
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['error: a']);
    expect(track.lives).toEqual({ rxjs: [], fx: [] });
  });

  it('merge(sleep, notifier).take(1)은 race와 같이 먼저 온 쪽 하나만 내고 다른 쪽을 놓는다', async () => {
    const play = (script: Scenario['script']) =>
      runBoth({
        rx: a =>
          rx.race(rx.timer(100).pipe(rx.map(() => '시한')), a).pipe(rx.take(1)),
        fx: a =>
          Stream.merge(
            Stream.sleep(100).map(() => '시한'),
            a
          ).take(1),
        script,
      });

    const early = await play(async p => {
      await p.advance(99);
      p.next('알림');
      p.next('늦은 알림');
      await p.advance(100);
    });
    expect(early.fx).toEqual(early.rxjs);
    expect(early.rxjs.log).toEqual(['알림', 'complete']);

    const late = await play(async p => {
      await p.advance(100);
      p.next('늦은 알림');
    });
    expect(late.fx).toEqual(late.rxjs);
    expect(late.rxjs.log).toEqual(['시한', 'complete']);
  });

  it('concat은 앞 스트림을 놓은 뒤에 다음을 구독하고, 그 전에 온 핫 값은 받지 못한다', async () => {
    const track = makeLives();
    const { rxjs, fx } = await runBoth({
      inputs: 2,
      rx: (a, b) => rx.concat(rx.of(0), track.rx('a', a), track.rx('b', b)),
      fx: (a, b) =>
        Stream.concat(Stream.of(0), track.fx('a', a), track.fx('b', b)),
      script: p => {
        p.next('b1', 1);
        p.next('a1');
        p.complete();
        p.next('b2', 1);
        p.complete(1);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([0, 'a1', 'b2', 'complete']);
    expect(track.lives.fx).toEqual(track.lives.rxjs);
    expect(track.lives.rxjs).toEqual(['+a', '-a', '+b', '-b']);
  });

  it('concat의 앞 스트림이 실패하면 뒤를 구독하지 않는다', async () => {
    const track = makeLives();
    const { rxjs, fx } = await runBoth({
      inputs: 2,
      rx: (a, b) => rx.concat(a, track.rx('b', b)),
      fx: (a, b) => Stream.concat(a, track.fx('b', b)),
      script: p => p.error('a'),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['error: a']);
    expect(track.lives).toEqual({ rxjs: [], fx: [] });
  });
});

describe('rxjs 대조 — zip·combine', () => {
  const zipped = {
    inputs: 2,
    rx: (a: AnyObservable, b: AnyObservable) => rx.zip(a, b),
    fx: (a: AnyStream, b: AnyStream) => Stream.zip(a, b),
  };
  const combined = {
    inputs: 2,
    rx: (a: AnyObservable, b: AnyObservable) => rx.combineLatest([a, b]),
    fx: (a: AnyStream, b: AnyStream) => Stream.combine(a, b),
  };

  it('zip은 같은 자리끼리 묶고, 끝난 쪽의 큐가 비는 순간 완료한다', async () => {
    const { rxjs, fx } = await runBoth({
      ...zipped,
      script: p => {
        [1, 2].forEach(v => p.next(v));
        p.complete();
        p.next('a', 1);
        p.mark('짝 하나 남음');
        p.next('b', 1);
        p.next('c', 1);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      [1, 'a'],
      '-- 짝 하나 남음',
      [2, 'b'],
      'complete',
    ]);
  });

  it('zip은 큐가 빈 채 한쪽이 끝나면 바로 완료하고, 실패는 남은 큐를 버린다', async () => {
    const ended = await runBoth({
      ...zipped,
      script: p => {
        p.next(1);
        p.complete(1);
        p.next(2);
      },
    });
    expect(ended.fx).toEqual(ended.rxjs);
    expect(ended.rxjs.log).toEqual(['complete']);

    const failed = await runBoth({
      ...zipped,
      script: p => {
        p.next(1);
        p.error('b', 1);
      },
    });
    expect(failed.fx).toEqual(failed.rxjs);
    expect(failed.rxjs.log).toEqual(['error: b']);
  });

  it('zip의 구독자가 되보낸 값은 바로 묶여 나가고, next 안에서 떠나면 끝이다', async () => {
    const { rxjs, fx } = await runBoth({
      ...zipped,
      onNext: ([a], p) => {
        if (a === 1) p.next(2);
        if (a === 1) p.next('b', 1);
        if (a === 3) p.unsubscribe();
        p.mark(`end ${a}`);
      },
      script: p => {
        p.next(1);
        p.next('a', 1);
        [3, 4].forEach(v => p.next(v));
        ['c', 'd'].forEach(v => p.next(v, 1));
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      [1, 'a'],
      [2, 'b'],
      '-- end 2',
      '-- end 1',
      [3, 'c'],
      '-- end 3',
    ]);
  });

  it('combine은 모두 첫 값을 낸 뒤 최신값을 묶고, 전부 끝나야 완료한다', async () => {
    const { rxjs, fx } = await runBoth({
      ...combined,
      script: p => {
        [1, 2].forEach(v => p.next(v));
        p.next('a', 1);
        p.complete();
        p.next('b', 1);
        p.mark('한쪽 끝');
        p.complete(1);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([[2, 'a'], [2, 'b'], '-- 한쪽 끝', 'complete']);
  });

  it('combine은 값 없이 완료한 입력이 있어도 나머지가 끝날 때까지 완료하지 않는다', async () => {
    const { rxjs, fx } = await runBoth({
      ...combined,
      script: p => {
        p.complete();
        p.mark('빈 완료');
        p.next('a', 1);
        p.complete(1);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['-- 빈 완료', 'complete']);
  });

  it('combine은 한쪽 실패를 바로 전하고, 되보낸 값은 깊이 우선으로 묶는다', async () => {
    const { rxjs, fx } = await runBoth({
      ...combined,
      onNext: ([a], p) => {
        if (a === 1) p.next(2);
        p.mark(`end ${a}`);
      },
      script: p => {
        p.next('a', 1);
        p.next(1);
        p.error('b', 1);
        p.next(3);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      [1, 'a'],
      [2, 'a'],
      '-- end 2',
      '-- end 1',
      'error: b',
    ]);
  });
});

describe('rxjs 대조 — share', () => {
  /** share된 한 스트림을 모든 구독이 나눠 쓴다. */
  const shared = () => {
    const track = makeLives();
    return {
      lives: track.lives,
      rx: (a: AnyObservable) => track.rx('src', a).pipe(rx.share()),
      fx: (a: AnyStream) => track.fx('src', a).share(),
    };
  };

  it('첫 구독이 잇고 마지막 이탈이 끊으며, 다시 구독하면 새로 잇는다', async () => {
    const { lives, ...ops } = shared();
    const { rxjs, fx } = await runBoth({
      ...ops,
      script: p => {
        p.next(1);
        const leaveB = p.subscribeAgain('b');
        p.next(2);
        p.unsubscribe();
        p.next(3);
        leaveB();
        p.next(4);
        p.subscribeAgain('c');
        p.next(5);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 2, ['b', 2], ['b', 3], ['c', 5]]);
    expect(lives.fx).toEqual(lives.rxjs);
    expect(lives.rxjs).toEqual(['+src', '-src', '+src']);
  });

  it('종료는 구독자 모두에게 가고 늦은 구독자는 새로 잇는다', async () => {
    const { lives, ...ops } = shared();
    const { rxjs, fx } = await runBoth({
      ...ops,
      script: p => {
        p.subscribeAgain('b');
        p.error('boom');
        p.mark('늦은 구독');
        p.subscribeAgain('c');
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      'error: boom',
      'berror: boom',
      '-- 늦은 구독',
      'cerror: boom',
    ]);
    expect(lives.fx).toEqual(lives.rxjs);
    expect(lives.rxjs).toEqual(['+src', '-src', '+src', '-src']);
  });

  it('동기로 끝나는 소스는 구독마다 새로 흐른다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: () => rx.of(1, 2).pipe(rx.share()),
      fx: () => Stream.of(1, 2).share(),
      script: p => void p.subscribeAgain('b'),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      1,
      2,
      'complete',
      ['b', 1],
      ['b', 2],
      'bcomplete',
    ]);
  });

  it('라운드 도중 합류한 구독자는 다음 값부터, 떠난 구독자는 그 자리까지 받는다', async () => {
    let joined = false;
    const { rxjs, fx } = await runBoth({
      ...shared(),
      onNext: (value, p) => {
        if (value === 1 && !joined) {
          joined = true;
          p.subscribeAgain('b');
        }
        if (value === 2) {
          joined = false; // 두 번째 연주도 같은 대본을 탄다
          p.unsubscribe();
        }
      },
      script: p => [1, 2, 3].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 2, ['b', 2], ['b', 3]]);
  });

  it('구독자가 던져도 공유 연결은 끊기지 않고 모두 다음 값을 받는다', async () => {
    const { rxjs, fx } = await runBoth({
      ...shared(),
      onNext: boomOn(1),
      script: p => {
        p.subscribeAgain('b');
        [1, 2].forEach(v => p.next(v));
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: [1, ['b', 1], 2, ['b', 2]],
      reported: ['boom', 'boom'],
    });
  });

  it('구독자가 되보낸 값은 형제에게 깊이 우선으로 간다', async () => {
    let echoed = new Set<unknown>();
    const { rxjs, fx } = await runBoth({
      ...shared(),
      // 값마다 먼저 받은 구독자만 되보낸다 — 형제는 듣기만 한다.
      onNext: (value, p) => {
        if (echoed.has(value)) return;
        echoed.add(value);
        if (value < 3) p.next(value + 1);
      },
      script: p => {
        echoed = new Set(); // 두 번째 연주도 같은 대본을 탄다
        p.subscribeAgain('b');
        p.next(1);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 2, 3, ['b', 3], ['b', 2], ['b', 1]]);
  });
});

describe('rxjs 대조 — takeUntil', () => {
  const until = {
    inputs: 2,
    rx: (a: AnyObservable, b: AnyObservable) => a.pipe(rx.takeUntil(b)),
    fx: (a: AnyStream, b: AnyStream) => a.takeUntil(b),
  };

  it('notifier의 첫 값에 완료하고, notifier의 완료는 무시한다', async () => {
    const fired = await runBoth({
      ...until,
      script: p => {
        p.next(1);
        p.next('끝', 1);
        p.next(2);
      },
    });
    expect(fired.fx).toEqual(fired.rxjs);
    expect(fired.rxjs.log).toEqual([1, 'complete']);

    const silent = await runBoth({
      ...until,
      script: p => {
        p.complete(1);
        p.next(1);
        p.complete();
      },
    });
    expect(silent.fx).toEqual(silent.rxjs);
    expect(silent.rxjs.log).toEqual([1, 'complete']);
  });

  it('notifier의 실패는 error로 전한다', async () => {
    const { rxjs, fx } = await runBoth({
      ...until,
      script: p => {
        p.next(1);
        p.error('notifier', 1);
        p.next(2);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 'error: notifier']);
  });

  it('소스와 notifier가 같은 Subject면 같은 값에 notifier가 먼저 서서 그 값이 나가지 않는다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.takeUntil(a.pipe(rx.filter(v => v === 2)))),
      fx: a => a.takeUntil(a.filter(v => v === 2)),
      script: p => [1, 2, 3].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 'complete']);
  });

  it('구독하자마자 값을 내는 notifier면 소스를 구독하지 않고 완료한다', async () => {
    const track = makeLives();
    const { rxjs, fx } = await runBoth({
      rx: a => track.rx('src', a).pipe(rx.takeUntil(rx.of(0))),
      fx: a => track.fx('src', a).takeUntil(Stream.of(0)),
      script: p => p.next(1),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['complete']);
    expect(track.lives).toEqual({ rxjs: [], fx: [] });
  });

  it('구독자가 next 안에서 notifier를 울리면 그 자리에서 완료한다', async () => {
    const { rxjs, fx } = await runBoth({
      ...until,
      onNext: (value, p) => {
        if (value === 1) p.next('끝', 1);
        p.mark(`end ${value}`);
      },
      script: p => [1, 2].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 'complete', '-- end 1']);
  });

  it('투영한 drag 모양 — switchMap(takeUntil)은 떼는 신호마다 다시 시작한다', async () => {
    const { rxjs, fx } = await runBoth({
      inputs: 3,
      rx: (down, move, up) =>
        down.pipe(rx.switchMap(() => move.pipe(rx.takeUntil(up)))),
      fx: (down, move, up) => down.switchMap(() => move.takeUntil(up)),
      script: p => {
        p.next('안 눌림', 1);
        p.next(0, 0);
        p.next('m1', 1);
        p.next(0, 2);
        p.next('뗀 뒤', 1);
        p.next(0, 0);
        p.next('m2', 1);
        p.complete();
        p.next('m3', 1);
        p.next(0, 2);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['m1', 'm2', 'm3', 'complete']);
  });
});

describe('rxjs 대조 — groupBy', () => {
  const headOf = (v: string) => {
    if (v === '!') boom();
    return v[0]!;
  };
  type G = Group<string, string, unknown>;

  /** 그룹 키를 적고 그룹 값에 키를 붙여 병합한다. */
  const labelled = {
    rx: (a: AnyObservable) =>
      a.pipe(
        rx.groupBy(headOf),
        rx.mergeMap(g =>
          rx.concat(rx.of(`<${g.key}>`), g.pipe(rx.map(v => `${g.key}:${v}`)))
        )
      ),
    fx: (a: AnyStream) =>
      a.groupBy(headOf).flatMap(({ key, stream }) =>
        Stream.concat(
          Stream.of(`<${key}>`),
          stream.map(v => `${key}:${v}`)
        )
      ),
  };

  /** 구독자가 그룹을 직접 구독해 그룹과 바깥의 신호를 한 기록에 섞는다. */
  const playGroups = async (options: {
    script: Scenario['script'];
    onGroup?: (key: string, probe: Probe) => void;
    onValue?: (value: string, probe: Probe, leave: () => void) => void;
    listen?: (key: string) => boolean;
  }) => {
    const track = makeLives();
    let side: 'rxjs' | 'fx' = 'rxjs';
    const { rxjs, fx } = await runBoth({
      rx: a => {
        side = 'rxjs';
        return track.rx('src', a).pipe(rx.groupBy(headOf));
      },
      fx: a => {
        side = 'fx';
        return track.fx('src', a).groupBy(headOf);
      },
      onNext: (group, p) => {
        const { key } = group;
        options.onGroup?.(key, p);
        if (options.listen?.(key) === false) return;
        listenTo(side, group, key, p, options.onValue);
      },
      script: options.script,
    });
    // 기록에 남는 그룹 객체는 두 쪽이 다르다 — 키로 갈아 견준다.
    const keyed = (log: unknown[]) =>
      log.map(entry =>
        typeof entry === 'object' && entry !== null && 'key' in entry
          ? `<${(entry as { key: string }).key}>`
          : entry
      );
    const traces = {
      rxjs: { ...rxjs, log: keyed(rxjs.log) },
      fx: { ...fx, log: keyed(fx.log) },
    };
    expect(traces.fx).toEqual(traces.rxjs);
    expect(track.lives.fx).toEqual(track.lives.rxjs);
    return { trace: traces.rxjs, lives: track.lives.rxjs };
  };

  const listenTo = (
    side: 'rxjs' | 'fx',
    group: unknown,
    key: string,
    p: Probe,
    onValue?: (value: string, probe: Probe, leave: () => void) => void
  ): void => {
    let leave = () => {};
    const next = (value: string) => {
      p.mark(`${key}:${value}`);
      onValue?.(value, p, () => leave());
    };
    const end = (label: string) => p.mark(`${key} ${label}`);
    if (side === 'rxjs') {
      const subscription = (group as rx.Observable<string>).subscribe({
        next,
        complete: () => end('complete'),
        error: () => end('error'),
      });
      leave = () => subscription.unsubscribe();
      return;
    }
    leave = (group as G).stream.subscribe({
      next,
      terminate: exit => end(exit._tag === 'Success' ? 'complete' : 'error'),
    });
  };

  it('키를 처음 본 순서로 그룹을 내고, 받는 즉시 구독하면 첫 값부터 받는다', async () => {
    const { rxjs, fx } = await runBoth({
      ...labelled,
      script: p => {
        ['a1', 'b1', 'a2'].forEach(v => p.next(v));
        p.complete();
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      '<a>',
      'a:a1',
      '<b>',
      'b:b1',
      'a:a2',
      'complete',
    ]);
  });

  it('콜드 소스를 첫 구독에서 끝까지 흘린다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: () => labelled.rx(rx.of('a1', 'b1', 'a2')),
      fx: () => labelled.fx(Stream.of('a1', 'b1', 'a2')),
      script: () => {},
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      '<a>',
      'a:a1',
      '<b>',
      'b:b1',
      'a:a2',
      'complete',
    ]);
  });

  it.each<[string, (p: Probe) => void]>([
    ['complete', p => p.complete()],
    ['error', p => p.error('src')],
  ])(
    '%s는 만든 순서로 그룹에 먼저 가고 바깥에 나중에 간다',
    async (kind, end) => {
      const { trace, lives } = await playGroups({
        script: p => {
          ['b1', 'a1'].forEach(v => p.next(v));
          end(p);
          p.next('a2');
        },
      });
      expect(trace.log).toEqual([
        '<b>',
        '-- b:b1',
        '<a>',
        '-- a:a1',
        `-- b ${kind}`,
        `-- a ${kind}`,
        kind === 'complete' ? 'complete' : 'error: src',
      ]);
      expect(lives).toEqual(['+src', '-src']);
    }
  );

  it('key가 던지면 그룹들이 먼저, 바깥이 나중에 error로 끝나고 소스를 놓는다', async () => {
    const { trace, lives } = await playGroups({
      script: p => ['a1', '!', 'a2'].forEach(v => p.next(v)),
    });
    expect(trace).toEqual({
      log: ['<a>', '-- a:a1', '-- a error', 'error: boom'],
      reported: [],
    });
    expect(lives).toEqual(['+src', '-src']);
  });

  it('바깥이 떠나도 듣는 그룹이 있으면 소스를 붙들고, 새 그룹은 내지 않으며, 마지막 그룹이 떠날 때 놓는다', async () => {
    const { trace, lives } = await playGroups({
      onValue: (value, _p, leave) => {
        if (value === 'a3') leave();
      },
      script: p => {
        p.next('a1');
        p.unsubscribe();
        ['b1', 'a2', 'a3', 'a4'].forEach(v => p.next(v));
      },
    });
    expect(trace.log).toEqual(['<a>', '-- a:a1', '-- a:a2', '-- a:a3']);
    expect(lives).toEqual(['+src', '-src']);
  });

  it('바깥이 떠난 뒤에도 남은 그룹은 소스의 종료와 key의 throw를 받는다', async () => {
    const ended = await playGroups({
      script: p => {
        p.next('a1');
        p.unsubscribe();
        p.complete();
      },
    });
    expect(ended.trace.log).toEqual(['<a>', '-- a:a1', '-- a complete']);

    const thrown = await playGroups({
      script: p => {
        p.next('a1');
        p.unsubscribe();
        p.next('!');
      },
    });
    expect(thrown.trace.log).toEqual(['<a>', '-- a:a1', '-- a error']);
    expect(thrown.lives).toEqual(['+src', '-src']);
  });

  it('듣는 그룹이 없으면 바깥이 떠날 때 소스를 바로 놓는다', async () => {
    const { trace, lives } = await playGroups({
      listen: () => false,
      script: p => {
        ['a1', 'b1'].forEach(v => p.next(v));
        p.unsubscribe();
        p.next('a2');
      },
    });
    expect(trace.log).toEqual(['<a>', '<b>']);
    expect(lives).toEqual(['+src', '-src']);
  });

  it('바깥이 떠난 뒤에도 타이머로 도는 소스가 듣는 그룹에 이어 흐른다', async () => {
    const parity = (v: number) => v % 2;
    const { rxjs, fx } = await runBoth({
      rx: () =>
        rx.interval(10).pipe(
          rx.map(v => v + 1),
          rx.groupBy(parity),
          rx.take(1),
          rx.mergeMap(g => g),
          rx.take(3)
        ),
      fx: () =>
        Stream.interval(10)
          .map(v => v + 1)
          .groupBy(parity)
          .take(1)
          .flatMap(({ stream }) => stream)
          .take(3),
      script: p => p.advance(100),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 3, 5, 'complete']);
  });

  it('늦은 구독자는 산 그룹에서는 다음 값부터, 끝난 그룹에서는 종료만 받는다', async () => {
    const late = (script: (p: Probe, join: () => void) => void) => {
      const seen: { group?: unknown } = {};
      let side: 'rxjs' | 'fx' = 'rxjs';
      return runBoth({
        rx: a => {
          side = 'rxjs';
          return a.pipe(
            rx.groupBy(headOf),
            rx.tap(g => void (seen.group = g)),
            rx.map(g => g.key)
          );
        },
        fx: a => {
          side = 'fx';
          return a
            .groupBy(headOf)
            .tap(g => void (seen.group = g))
            .map(g => g.key);
        },
        script: p => script(p, () => listenTo(side, seen.group, 'a', p)),
      });
    };

    const alive = await late((p, join) => {
      p.next('a1');
      join();
      p.next('a2');
    });
    expect(alive.fx).toEqual(alive.rxjs);
    expect(alive.rxjs.log).toEqual(['a', '-- a:a2']);

    const completed = await late((p, join) => {
      p.next('a1');
      p.complete();
      join();
    });
    expect(completed.fx).toEqual(completed.rxjs);
    expect(completed.rxjs.log).toEqual(['a', 'complete', '-- a complete']);

    const failed = await late((p, join) => {
      p.next('a1');
      p.error('src');
      join();
    });
    expect(failed.fx).toEqual(failed.rxjs);
    expect(failed.rxjs.log).toEqual(['a', 'error: src', '-- a error']);
  });

  it('그룹을 받는 자리에서 되보낸 같은 키의 값이 그 그룹의 첫 값보다 먼저 간다', async () => {
    const { trace } = await playGroups({
      onValue: (value, p) => {
        if (value === 'a1') p.next('b1');
      },
      onGroup: (key, p) => {
        if (key === 'b') p.next('a2');
      },
      script: p => p.next('a1'),
    });
    expect(trace.log).toEqual(['<a>', '-- a:a1', '<b>', '-- a:a2', '-- b:b1']);
  });

  it('그룹마다 debounce로 모아 내는 묶음이 같다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a =>
        a.pipe(
          rx.groupBy(headOf),
          rx.mergeMap(g => g.pipe(rx.buffer(g.pipe(rx.debounceTime(10)))))
        ),
      fx: a =>
        a
          .groupBy(headOf)
          .flatMap(({ stream }) => stream.buffer(stream.debounce(10))),
      script: async p => {
        ['a1', 'b1', 'a2'].forEach(v => p.next(v));
        await p.advance(5);
        p.next('b2');
        await p.advance(5);
        p.mark('a만 조용했다');
        await p.advance(5);
        ['a3', 'b3'].forEach(v => p.next(v));
        await p.advance(3);
        p.mark('소스 끝');
        p.complete();
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      ['a1', 'a2'],
      '-- a만 조용했다',
      ['b1', 'b2'],
      '-- 소스 끝',
      ['a3'],
      ['b3'],
      'complete',
    ]);
  });
});

describe('rxjs 대조 — defer', () => {
  it('구독마다 새로 만들고, 던지면 하류가 되살릴 수 있는 error다', async () => {
    let made = 0;
    const { rxjs, fx } = await runBoth({
      rx: () =>
        rx
          .defer(() => (++made % 2 === 1 ? rx.of(made % 2) : boom()))
          .pipe(rx.catchError(() => rx.of('되살림'))),
      fx: () =>
        Stream.defer(() =>
          ++made % 2 === 1 ? Stream.of(made % 2) : boom()
        ).catchAll(() => Stream.of('되살림')),
      script: p => void p.subscribeAgain('b'),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 'complete', ['b', '되살림'], 'bcomplete']);
  });
});

describe('rxjs 대조 — finalize', () => {
  const endings: Array<[string, (p: Probe) => void, unknown[]]> = [
    ['완료', p => p.complete(), [1, 'complete']],
    ['실패', p => p.error('src'), [1, 'error: src']],
    ['해지', p => p.unsubscribe(), [1]],
  ];

  it.each(endings)('%s하면 한 번 부른다', async (_name, end, log) => {
    const track = makeLives();
    const { rxjs, fx } = await runBoth({
      rx: a => track.rx('src', a),
      fx: a => track.fx('src', a),
      script: p => {
        p.next(1);
        end(p);
        p.unsubscribe();
        p.complete();
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(log);
    expect(track.lives.fx).toEqual(track.lives.rxjs);
    expect(track.lives.rxjs).toEqual(['+src', '-src']);
  });

  it.each(endings)(
    '%s에서 겹친 finalize는 상류 것부터 부른다',
    async (_, end) => {
      const track = makeLives();
      await runBoth({
        rx: a => track.rx('바깥', track.rx('안', a).pipe(rx.map(v => v))),
        fx: a =>
          track.fx(
            '바깥',
            track.fx('안', a).map(v => v)
          ),
        script: end,
      });
      expect(track.lives.fx).toEqual(track.lives.rxjs);
      expect(track.lives.rxjs).toEqual(['+바깥', '+안', '-안', '-바깥']);
    }
  );
});

/** README의 차이 표에 적은 자리 — 두 기록을 모두 적어 어느 쪽이 바뀌어도 드러나게 한다. */
describe('rxjs 대조 — 의도한 차이의 두 기록', () => {
  it('catchAll이 merge로 넘어갈 때 하류의 당김이 없으면 그 사이의 핫 값은 받지 못한다', async () => {
    const { rxjs, fx } = await runBoth({
      inputs: 3,
      rx: (a, b, c) =>
        a.pipe(
          rx.catchError(() => rx.merge(b, c)),
          rx.delay(100)
        ),
      fx: (a, b, c) => a.catchAll(() => Stream.merge(b, c)).delay(100),
      script: async p => {
        p.next('a');
        p.error('lost');
        p.next('b1', 1);
        await p.advance(200);
        p.next('b2', 1);
        await p.advance(200);
      },
    });
    expect(rxjs.log).toEqual(['a', 'b1', 'b2']);
    expect(fx.log).toEqual(['a', 'b2']);
  });

  it('같은 순간에 끝나는 debounce는 rxjs가 처음 값, fx가 마지막 값을 받은 차례로 낸다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a =>
        a.pipe(
          rx.groupBy(x => x[0]),
          rx.mergeMap(group => group.pipe(rx.debounceTime(200)))
        ),
      fx: a =>
        a.groupBy(x => x[0]).flatMap(({ stream }) => stream.debounce(200)),
      script: async p => {
        ['a1', 'b1', 'a2'].forEach(value => p.next(value));
        await p.advance(200);
      },
    });
    expect(rxjs.log).toEqual(['a2', 'b1']);
    expect(fx.log).toEqual(['b1', 'a2']);
  });

  it('trailing을 받은 구독자가 되보내면 fx는 창마다 하나씩 낸다', async () => {
    const trailing = { leading: false, trailing: true };
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.throttleTime(10, undefined, trailing)),
      fx: a => a.throttle(10, trailing),
      onNext: (value, p) => {
        if (value < 4) p.next(value + 1);
      },
      script: async p => {
        p.next(1);
        for (const window of [1, 2, 3, 4]) {
          await p.advance(10);
          p.mark(`창 ${window}`);
        }
      },
    });
    expect(rxjs.log).toEqual([
      1,
      '-- 창 1',
      2,
      '-- 창 2',
      3,
      4,
      '-- 창 3',
      '-- 창 4',
    ]);
    expect(fx.log).toEqual([
      1,
      '-- 창 1',
      2,
      '-- 창 2',
      3,
      '-- 창 3',
      4,
      '-- 창 4',
    ]);
  });

  it('상류가 끊긴 뒤에 구독한 그룹은 fx에서 완료한다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a =>
        a.pipe(
          rx.groupBy(x => x % 2),
          rx.take(2),
          rx.concatMap(group => group)
        ),
      fx: a =>
        a
          .groupBy(x => x % 2)
          .take(2)
          .concatMap(({ stream }) => stream),
      script: p => {
        [1, 2, 3].forEach(value => p.next(value));
        p.complete();
      },
    });
    expect(rxjs.log).toEqual([1, 3]);
    expect(fx.log).toEqual([1, 3, 'complete']);
  });
});
