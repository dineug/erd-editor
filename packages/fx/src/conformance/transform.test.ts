import * as rx from 'rxjs';
import { describe, expect, it } from 'vite-plus/test';

import { boomOn, type Probe, runBoth } from '@/conformance/harness';
import { Exit, Stream } from '@/index';

type RxChain = (a: rx.Observable<any>) => rx.Observable<any>;
type FxChain = (a: Stream<any, any, never>) => Stream<any, any, never>;

const add = (acc: number, value: number) => acc + value;

/** 대조하는 사슬 — slice는 skip과 take로, mapError는 다시 던지는 catchError로, concurrent는 원본으로 견준다. */
const chains = {
  map: [a => a.pipe(rx.map(v => v * 10)), a => a.map((v: number) => v * 10)],
  filter: [
    a => a.pipe(rx.filter(v => v % 2 === 1)),
    a => a.filter((v: number) => v % 2 === 1),
  ],
  tap: [a => a.pipe(rx.tap(() => {})), a => a.tap(() => {})],
  scan: [a => a.pipe(rx.scan(add, 0)), a => a.scan(add, 0)],
  'take(2)': [a => a.pipe(rx.take(2)), a => a.take(2)],
  'take(Infinity)': [
    a => a.pipe(rx.take(Number.POSITIVE_INFINITY)),
    a => a.take(Number.POSITIVE_INFINITY),
  ],
  takeWhile: [
    a => a.pipe(rx.takeWhile(v => v < 3)),
    a => a.takeWhile((v: number) => v < 3),
  ],
  'takeWhile inclusive': [
    a => a.pipe(rx.takeWhile(v => v < 3, true)),
    a => a.takeWhile((v: number) => v < 3, { inclusive: true }),
  ],
  'skip(1)': [a => a.pipe(rx.skip(1)), a => a.skip(1)],
  'skip(Infinity)': [
    a => a.pipe(rx.skip(Number.POSITIVE_INFINITY)),
    a => a.skip(Number.POSITIVE_INFINITY),
  ],
  'slice(1, 3)': [a => a.pipe(rx.skip(1), rx.take(2)), a => a.slice(1, 3)],
  'slice(2)': [a => a.pipe(rx.skip(2)), a => a.slice(2)],
  distinctUntilChanged: [
    a => a.pipe(rx.distinctUntilChanged()),
    a => a.distinctUntilChanged(),
  ],
  'chunk(2)': [a => a.pipe(rx.bufferCount(2)), a => a.chunk(2)],
  'chunk(3)': [a => a.pipe(rx.bufferCount(3)), a => a.chunk(3)],
  catchAll: [
    a => a.pipe(rx.catchError(() => rx.of(99))),
    a => a.catchAll(() => Stream.of(99)),
  ],
  mapError: [
    a => a.pipe(rx.catchError(error => rx.throwError(() => `mapped ${error}`))),
    a => a.mapError(error => `mapped ${error}`),
  ],
  concurrent: [a => a, a => a.concurrent(2)],
} satisfies Record<string, [RxChain, FxChain]>;

type ChainName = keyof typeof chains;

const pair = (name: ChainName) => {
  const [rxjs, fx] = chains[name];
  return { rx: rxjs, fx };
};

describe('rxjs 대조 — 변환 연산자의 값과 종료', () => {
  it.each<[ChainName, unknown[]]>([
    ['map', [10, 10, 20, 30, 'complete']],
    ['filter', [1, 1, 3, 'complete']],
    ['tap', [1, 1, 2, 3, 'complete']],
    ['scan', [1, 2, 4, 7, 'complete']],
    ['take(2)', [1, 1, 'complete']],
    ['take(Infinity)', [1, 1, 2, 3, 'complete']],
    ['takeWhile', [1, 1, 2, 'complete']],
    ['takeWhile inclusive', [1, 1, 2, 3, 'complete']],
    ['skip(1)', [1, 2, 3, 'complete']],
    ['skip(Infinity)', ['complete']],
    ['slice(1, 3)', [1, 2, 'complete']],
    ['slice(2)', [2, 3, 'complete']],
    ['distinctUntilChanged', [1, 2, 3, 'complete']],
    ['chunk(2)', [[1, 1], [2, 3], 'complete']],
    ['chunk(3)', [[1, 1, 2], [3], 'complete']],
    ['catchAll', [1, 1, 2, 3, 'complete']],
    ['mapError', [1, 1, 2, 3, 'complete']],
    ['concurrent', [1, 1, 2, 3, 'complete']],
  ])('%s — 1, 1, 2, 3 뒤의 완료', async (name, log) => {
    const { rxjs, fx } = await runBoth({
      ...pair(name),
      script: p => {
        [1, 1, 2, 3].forEach(v => p.next(v));
        p.complete();
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log, reported: [] });
  });

  it.each(Object.keys(chains) as ChainName[])(
    '%s — 값 없이 완료하면 완료만 온다',
    async name => {
      const { rxjs, fx } = await runBoth({
        ...pair(name),
        script: p => p.complete(),
      });
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({ log: ['complete'], reported: [] });
    }
  );

  it.each<[ChainName, unknown[]]>([
    ['map', [10, 20, 'error: src']],
    ['filter', [1, 'error: src']],
    ['tap', [1, 2, 'error: src']],
    ['scan', [1, 3, 'error: src']],
    ['take(2)', [1, 2, 'complete']],
    ['take(Infinity)', [1, 2, 'error: src']],
    ['takeWhile', [1, 2, 'error: src']],
    ['takeWhile inclusive', [1, 2, 'error: src']],
    ['skip(1)', [2, 'error: src']],
    ['skip(Infinity)', ['error: src']],
    ['slice(1, 3)', [2, 'error: src']],
    ['slice(2)', ['error: src']],
    ['distinctUntilChanged', [1, 2, 'error: src']],
    ['chunk(2)', [[1, 2], 'error: src']],
    ['chunk(3)', ['error: src']],
    ['catchAll', [1, 2, 99, 'complete']],
    ['mapError', [1, 2, 'error: mapped src']],
    ['concurrent', [1, 2, 'error: src']],
  ])('%s — 1, 2 뒤의 소스 실패', async (name, log) => {
    const { rxjs, fx } = await runBoth({
      ...pair(name),
      script: p => {
        p.next(1);
        p.next(2);
        p.error('src');
        p.next(3);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log, reported: [] });
  });

  it.each<[string, RxChain, FxChain]>([
    ['take(0)', a => a.pipe(rx.take(0)), a => a.take(0)],
    ['빈 slice', a => a.pipe(rx.skip(2), rx.take(0)), a => a.slice(2, 2)],
    ['뒤집힌 slice', a => a.pipe(rx.skip(3), rx.take(0)), a => a.slice(3, 1)],
  ])('%s은 구독하자마자 완료하고 소스 실패를 받지 않는다', async (...row) => {
    const { rxjs, fx } = await runBoth({
      rx: row[1],
      fx: row[2],
      script: p => {
        p.mark('subscribed');
        p.next(1);
        p.error('src');
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: ['complete', '-- subscribed'], reported: [] });
  });
});

describe('rxjs 대조 — 변환 연산자의 재진입', () => {
  const onlyAt =
    (at: unknown, act: (p: Probe) => void) => (value: unknown, p: Probe) => {
      if (String(value) === String(at)) act(p);
      p.mark(`end ${value}`);
    };

  it.each<[ChainName, unknown, unknown[]]>([
    ['map', 10, [10, 20, '-- end 20', 30, '-- end 30', '-- end 10']],
    ['filter', 1, [1, 3, '-- end 3', '-- end 1']],
    ['tap', 1, [1, 2, '-- end 2', 3, '-- end 3', '-- end 1']],
    ['scan', 1, [1, 3, '-- end 3', 6, '-- end 6', '-- end 1']],
    ['take(2)', 1, [1, 2, '-- end 2', 'complete', '-- end 1']],
    ['takeWhile', 1, [1, 2, '-- end 2', 'complete', '-- end 1']],
    [
      'takeWhile inclusive',
      1,
      [1, 2, '-- end 2', 3, '-- end 3', 'complete', '-- end 1'],
    ],
    ['distinctUntilChanged', 1, [1, 2, '-- end 2', 3, '-- end 3', '-- end 1']],
    ['catchAll', 1, [1, 2, '-- end 2', 3, '-- end 3', '-- end 1']],
    ['mapError', 1, [1, 2, '-- end 2', 3, '-- end 3', '-- end 1']],
  ])(
    '%s — 첫 값 안에서 되보낸 2, 3은 그 자리에서 배달되고 끝낼 값이면 그 자리에서 끝난다',
    async (name, trigger, log) => {
      const { rxjs, fx } = await runBoth({
        ...pair(name),
        onNext: onlyAt(trigger, p => {
          p.next(2);
          p.next(3);
        }),
        script: p => p.next(1),
      });
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({ log, reported: [] });
    }
  );

  it.each<[ChainName, unknown[]]>([
    ['skip(1)', [2, 3, '-- end 3', 4, '-- end 4', '-- end 2', 5, '-- end 5']],
    ['slice(1, 3)', [2, 3, '-- end 3', 'complete', '-- end 2']],
  ])('%s — 재진입 값도 개수에 든다', async (name, log) => {
    const { rxjs, fx } = await runBoth({
      ...pair(name),
      onNext: onlyAt(2, p => {
        p.next(3);
        p.next(4);
      }),
      script: p => [1, 2, 5].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log, reported: [] });
  });

  it('distinctUntilChanged는 배달 중에 되보낸 같은 값도 버린다', async () => {
    const { rxjs, fx } = await runBoth({
      ...pair('distinctUntilChanged'),
      onNext: onlyAt(1, p => p.next(1)),
      script: p => [1, 1, 2].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, '-- end 1', 2, '-- end 2']);
  });

  it('chunk는 청크 배달 중에 되보낸 값을 새 청크에 모은다', async () => {
    const { rxjs, fx } = await runBoth({
      ...pair('chunk(2)'),
      onNext: onlyAt([1, 2], p => [3, 4, 5].forEach(v => p.next(v))),
      script: p => [1, 2, 6].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      [1, 2],
      [3, 4],
      '-- end 3,4',
      '-- end 1,2',
      [5, 6],
      '-- end 5,6',
    ]);
  });

  it('chunk는 청크 배달 중의 완료에서 그때까지 모인 잔여를 낸다', async () => {
    const { rxjs, fx } = await runBoth({
      ...pair('chunk(2)'),
      onNext: onlyAt([1, 2], p => {
        p.next(3);
        p.complete();
      }),
      script: p => [1, 2].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([
      [1, 2],
      [3],
      '-- end 3',
      'complete',
      '-- end 1,2',
    ]);
  });

  it('잔여 청크 안에서 되보낸 값은 버려지고 완료가 이어진다', async () => {
    const { rxjs, fx } = await runBoth({
      ...pair('chunk(2)'),
      onNext: onlyAt([1], p => p.next(2)),
      script: p => {
        p.next(1);
        p.complete();
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([[1], '-- end 1', 'complete']);
  });

  it('catchAll은 배달 중에 난 소스 실패를 그 자리에서 핫 대체 스트림으로 잇는다', async () => {
    const { rxjs, fx } = await runBoth({
      inputs: 2,
      rx: (a, b) => a.pipe(rx.catchError(() => b)),
      fx: (a, b) => a.catchAll(() => b),
      onNext: onlyAt(1, p => {
        p.error('src');
        p.next(2, 1);
      }),
      script: p => p.next(1),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 2, '-- end 2', '-- end 1']);
  });

  it('의도한 차이 — 배달 중에 넘어간 콜드 대체 스트림의 값은 fx에서 하류가 다시 당길 때 온다', async () => {
    const { rxjs, fx } = await runBoth({
      ...pair('catchAll'),
      onNext: onlyAt(1, p => p.error('src')),
      script: p => p.next(1),
    });
    expect(rxjs.log).toEqual([1, 99, '-- end 99', 'complete', '-- end 1']);
    expect(fx.log).toEqual([1, '-- end 1', 99, '-- end 99', 'complete']);
  });

  it('연산자 콜백이 되보낸 값은 바깥 값보다 먼저 나간다', async () => {
    let probe: Probe;
    const resend = (value: number) => {
      if (value === 1) probe.next(2);
    };
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.tap(resend), rx.scan(add, 0), rx.take(2)),
      fx: a => a.tap(resend).scan(add, 0).take(2),
      script: p => {
        probe = p;
        [1, 3].forEach(v => p.next(v));
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([2, 3, 'complete']);
  });

  it('scan의 콜백이 되보내면 바깥 누적은 콜백이 시작할 때의 acc로 덮는다', async () => {
    let probe: Probe;
    const resend = (acc: number, value: number) => {
      if (value === 1) probe.next(10);
      return acc + value;
    };
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.scan(resend, 0)),
      fx: a => a.scan(resend, 0),
      script: p => {
        probe = p;
        [1, 2].forEach(v => p.next(v));
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([10, 1, 3]);
  });
});

describe('rxjs 대조 — 변환 콜백과 구독자의 throw', () => {
  const throwing =
    <T>(result: (value: any) => T) =>
    (value: any): T =>
      result(boomOn(2)(value));
  const pass = throwing(() => true);
  const accumulate = (acc: number, value: number) =>
    acc + throwing(v => v as number)(value);
  const differ = (_previous: unknown, next: unknown) =>
    throwing(() => false)(next);

  it.each<[string, RxChain, FxChain]>([
    ['filter', a => a.pipe(rx.filter(pass)), a => a.filter(pass)],
    ['tap', a => a.pipe(rx.tap(pass)), a => a.tap(pass)],
    ['scan', a => a.pipe(rx.scan(accumulate, 0)), a => a.scan(accumulate, 0)],
    ['takeWhile', a => a.pipe(rx.takeWhile(pass)), a => a.takeWhile(pass)],
    [
      'distinctUntilChanged',
      a => a.pipe(rx.distinctUntilChanged(differ)),
      a => a.distinctUntilChanged(differ),
    ],
  ])(
    '%s 콜백이 던지면 그 구독만 error로 끝난다',
    async (name, rxjsChain, fxChain) => {
      const { rxjs, fx } = await runBoth({
        rx: rxjsChain,
        fx: fxChain,
        script: p => {
          p.next(1);
          p.subscribeAgain('b');
          p.next(2);
          p.next(3);
          p.complete();
        },
      });
      // 견줄 앞 값이 없는 뒤 구독의 distinctUntilChanged는 2에서 콜백을 부르지 않는다.
      const second =
        name === 'distinctUntilChanged'
          ? [['b', 2], ['b', 3], 'bcomplete']
          : ['berror: boom'];
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({
        log: [1, 'error: boom', ...second],
        reported: [],
      });
    }
  );

  it.each<[ChainName, unknown[], number]>([
    ['map', [10, 20, 30, 'complete'], 3],
    ['filter', [1, 3, 'complete'], 2],
    ['tap', [1, 2, 3, 'complete'], 3],
    ['scan', [1, 3, 6, 'complete'], 3],
    ['take(2)', [1, 2, 'complete'], 2],
    ['takeWhile', [1, 2, 'complete'], 2],
    ['takeWhile inclusive', [1, 2, 3, 'complete'], 3],
    ['skip(1)', [2, 3, 'complete'], 2],
    ['slice(1, 3)', [2, 3, 'complete'], 2],
    ['distinctUntilChanged', [1, 2, 3, 'complete'], 3],
    ['chunk(2)', [[1, 2], [3], 'complete'], 2],
    ['catchAll', [1, 2, 3, 'complete'], 3],
    ['mapError', [1, 2, 3, 'complete'], 3],
    ['concurrent', [1, 2, 3, 'complete'], 3],
  ])(
    '%s 아래 구독자가 값마다 던져도 값과 완료가 다 오고 던진 만큼 보고한다',
    async (name, log, count) => {
      const { rxjs, fx } = await runBoth({
        ...pair(name),
        onNext: () => {
          throw new Error('boom');
        },
        script: p => {
          [1, 2, 3].forEach(v => p.next(v));
          p.complete();
        },
      });
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({
        log,
        reported: Array.from({ length: count }, () => 'boom'),
      });
    }
  );

  it('catchAll은 아래 구독자의 throw를 복구하지 않고 대체 스트림의 값에서도 같다', async () => {
    const { rxjs, fx } = await runBoth({
      ...pair('catchAll'),
      onNext: value => {
        throw new Error(`boom ${value}`);
      },
      script: p => {
        p.next(1);
        p.error('src');
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: [1, 99, 'complete'],
      reported: ['boom 1', 'boom 99'],
    });
  });

  it('의도한 차이 — 떠난 뒤 콜백이 던지면 rxjs는 버리고 fx는 보고한다', async () => {
    let probe: Probe;
    const leaveAndThrow = () => {
      probe.unsubscribe();
      throw new Error('late');
    };
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.tap(leaveAndThrow)),
      fx: a => a.tap(leaveAndThrow),
      script: p => {
        probe = p;
        p.next(1);
      },
    });
    expect(rxjs).toEqual({ log: [], reported: [] });
    expect(fx).toEqual({ log: [], reported: ['late'] });
  });

  it('의도한 차이 — 완료한 뒤 콜백이 던지면 rxjs는 버리고 fx는 보고한다', async () => {
    let probe: Probe;
    const completeAndThrow = () => {
      probe.complete();
      throw new Error('late');
    };
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.map(completeAndThrow)),
      fx: a => a.map(completeAndThrow),
      script: p => {
        probe = p;
        p.next(1);
      },
    });
    expect(rxjs).toEqual({ log: ['complete'], reported: [] });
    expect(fx).toEqual({ log: ['complete'], reported: ['late'] });
  });
});

describe('rxjs 대조 — 변환 연산자의 해지와 재구독', () => {
  it.each<[ChainName, unknown]>([
    ['map', 10],
    ['filter', 1],
    ['tap', 1],
    ['scan', 1],
    ['take(2)', 1],
    ['takeWhile', 1],
    ['takeWhile inclusive', 1],
    ['skip(1)', 2],
    ['slice(1, 3)', 2],
    ['distinctUntilChanged', 1],
    ['chunk(2)', [1, 2]],
    ['catchAll', 1],
    ['mapError', 1],
    ['concurrent', 1],
  ])(
    '%s — next 안에서 떠나면 뒤의 값도 종료도 오지 않는다',
    async (name, first) => {
      const { rxjs, fx } = await runBoth({
        ...pair(name),
        onNext: (_value, p) => p.unsubscribe(),
        script: p => {
          [1, 2, 3, 4].forEach(v => p.next(v));
          p.error('src');
        },
      });
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({ log: [first], reported: [] });
    }
  );

  it.each<[string, RxChain, FxChain]>([
    ['take(1)', a => a.pipe(rx.take(1)), a => a.take(1)],
    [
      'takeWhile inclusive',
      a => a.pipe(rx.takeWhile(() => false, true)),
      a => a.takeWhile(() => false, { inclusive: true }),
    ],
  ])(
    '%s — 마지막 값 안에서 떠나면 완료도 오지 않는다',
    async (_name, rxjsChain, fxChain) => {
      const { rxjs, fx } = await runBoth({
        rx: rxjsChain,
        fx: fxChain,
        onNext: (_value, p) => p.unsubscribe(),
        script: p => p.next(1),
      });
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({ log: [1], reported: [] });
    }
  );

  it('콜백 안에서 떠나면 그 콜백의 결과도 나가지 않는다', async () => {
    let probe: Probe;
    const leave = (value: number) => {
      if (value === 2) probe.unsubscribe();
      return value;
    };
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.map(leave)),
      fx: a => a.map(leave),
      script: p => {
        probe = p;
        [1, 2, 3].forEach(v => p.next(v));
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1], reported: [] });
  });

  it.each<[ChainName, unknown[]]>([
    ['scan', [1, 3, ['b', 2], 6, ['b', 5]]],
    ['take(2)', [1, 2, 'complete', ['b', 2], ['b', 3], 'bcomplete']],
    ['takeWhile', [1, 2, ['b', 2], 'complete', 'bcomplete']],
    ['skip(1)', [2, 3, ['b', 3]]],
    ['slice(1, 3)', [2, 3, 'complete', ['b', 3]]],
    ['distinctUntilChanged', [1, 2, ['b', 2], 3, ['b', 3]]],
    [
      'chunk(2)',
      [
        [1, 2],
        ['b', [2, 3]],
      ],
    ],
  ])('%s — 상태는 구독마다 따로 든다', async (name, log) => {
    const { rxjs, fx } = await runBoth({
      ...pair(name),
      script: p => {
        p.next(1);
        p.subscribeAgain('b');
        p.next(2);
        p.next(3);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log, reported: [] });
  });
});

describe('rxjs 대조 — distinctUntilChanged의 비교', () => {
  it('equals는 앞에 낸 값과 다음 값을 받고 첫 값에는 불리지 않는다', async () => {
    const makeNear = () => {
      const calls: Array<[unknown, unknown]> = [];
      const near = (previous: number, next: number) => {
        calls.push([previous, next]);
        return Math.abs(previous - next) < 2;
      };
      return { calls, near };
    };
    const [forRx, forFx] = [makeNear(), makeNear()];
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.distinctUntilChanged(forRx.near)),
      fx: a => a.distinctUntilChanged(forFx.near),
      script: p => [1, 2, 3, 4].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 3]);
    expect(forFx.calls).toEqual(forRx.calls);
    expect(forRx.calls).toEqual([
      [1, 2],
      [1, 3],
      [3, 4],
    ]);
  });

  it('의도한 차이 — 기본 비교가 rxjs는 ===이고 fx는 Object.is라 NaN과 -0에서 갈린다', async () => {
    const { rxjs, fx } = await runBoth({
      ...pair('distinctUntilChanged'),
      script: p => [Number.NaN, Number.NaN, 0, -0].forEach(v => p.next(v)),
    });
    expect(rxjs.log).toEqual([Number.NaN, Number.NaN, 0]);
    expect(fx.log).toEqual([Number.NaN, 0, -0]);
  });
});

/** 꺼낸 값과 닫힘을 적는 콜드 재료 — 얼마나 당겼는지는 결과 기록에 남지 않는다. */
const watched = (values: Iterable<unknown>) => {
  const pulls: unknown[] = [];
  const iterable: Iterable<any> = {
    [Symbol.iterator]: function* () {
      pulls.push('open');
      try {
        for (const value of values) {
          pulls.push(value);
          yield value;
        }
      } finally {
        pulls.push('close');
      }
    },
  };
  return { pulls, iterable };
};

function* endless() {
  for (let n = 1; ; n++) yield n;
}

describe('rxjs 대조 — 콜드 소스를 당기는 양', () => {
  it.each<[ChainName, unknown[], unknown[]]>([
    ['take(2)', [1, 2, 'complete'], ['open', 1, 2, 'close']],
    ['takeWhile', [1, 2, 'complete'], ['open', 1, 2, 3, 'close']],
    ['takeWhile inclusive', [1, 2, 3, 'complete'], ['open', 1, 2, 3, 'close']],
    ['slice(1, 3)', [2, 3, 'complete'], ['open', 1, 2, 3, 'close']],
  ])('%s는 끝없는 소스를 끝낼 값까지만 당긴다', async (name, log, pulls) => {
    const [forRx, forFx] = [watched(endless()), watched(endless())];
    const { rxjs, fx } = await runBoth({
      rx: () => pair(name).rx(rx.from(forRx.iterable)),
      fx: () => pair(name).fx(Stream.fromIterable(forFx.iterable)),
      script: () => {},
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log, reported: [] });
    expect(forFx.pulls).toEqual(forRx.pulls);
    expect(forRx.pulls).toEqual(pulls);
  });

  it('버리는 연산자가 겹쳐도 멈추지 않고 필요한 만큼만 당긴다', async () => {
    const [forRx, forFx] = [watched(endless()), watched(endless())];
    const { rxjs, fx } = await runBoth({
      rx: () =>
        rx.from(forRx.iterable).pipe(
          rx.skip(1),
          rx.filter((v: number) => v % 2 === 0),
          rx.bufferCount(2),
          rx.take(1)
        ),
      fx: () =>
        Stream.fromIterable(forFx.iterable)
          .skip(1)
          .filter((v: number) => v % 2 === 0)
          .chunk(2)
          .take(1),
      script: () => {},
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([[2, 4], 'complete']);
    expect(forFx.pulls).toEqual(forRx.pulls);
    expect(forRx.pulls).toEqual(['open', 1, 2, 3, 4, 'close']);
  });

  it('take(0)은 소스를 열지 않는다', async () => {
    const [forRx, forFx] = [watched(endless()), watched(endless())];
    const { rxjs, fx } = await runBoth({
      rx: () => rx.from(forRx.iterable).pipe(rx.take(0)),
      fx: () => Stream.fromIterable(forFx.iterable).take(0),
      script: () => {},
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['complete']);
    expect(forFx.pulls).toEqual(forRx.pulls);
    expect(forRx.pulls).toEqual([]);
  });
});

describe('rxjs 대조 — flat과 mergeAll', () => {
  const flat = {
    rx: (a: rx.Observable<any>) => a.pipe(rx.mergeAll()),
    fx: (a: Stream<any, any, never>) => a.flat() as Stream<any, any, never>,
  };

  it('배열의 원소를 차례로 내고 빈 배열은 건너뛴다', async () => {
    const { rxjs, fx } = await runBoth({
      ...flat,
      script: p => {
        p.next([1, 2]);
        p.next([]);
        p.next(new Set([3]));
        p.complete();
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 2, 3, 'complete'], reported: [] });
  });

  it('원소 안에서 되보낸 배열은 남은 원소보다 먼저 나간다', async () => {
    const { rxjs, fx } = await runBoth({
      ...flat,
      onNext: (value, p) => {
        if (value === 1) p.next([10, 11]);
      },
      script: p => p.next([1, 2]),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 10, 11, 2]);
  });

  it('순회 도중 소스가 완료하면 남은 원소를 다 낸 뒤 완료한다', async () => {
    const { rxjs, fx } = await runBoth({
      ...flat,
      onNext: (value, p) => {
        if (value === 1) p.next([10, 11]);
        if (value === 10) p.complete();
      },
      script: p => p.next([1, 2, 3]),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 10, 11, 2, 3, 'complete'], reported: [] });
  });

  it('순회 도중 소스가 실패하면 남은 원소 없이 바로 실패한다', async () => {
    const { rxjs, fx } = await runBoth({
      ...flat,
      onNext: (value, p) => {
        if (value === 1) p.error('src');
      },
      script: p => p.next([1, 2]),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 'error: src'], reported: [] });
  });

  it.each([
    ['완료 없이', false],
    ['순회 도중 소스가 완료했어도', true],
  ])(
    '%s iterable이 던지면 앞의 원소 뒤에 실패로 끝난다',
    async (_name, completes) => {
      const broken = {
        *[Symbol.iterator]() {
          yield 1;
          throw new Error('iter boom');
        },
      };
      const { rxjs, fx } = await runBoth({
        ...flat,
        onNext: (_value, p) => {
          if (completes) p.complete();
        },
        script: p => {
          p.next(broken);
          p.next([2]);
        },
      });
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({ log: [1, 'error: iter boom'], reported: [] });
    }
  );

  it('구독자가 던져도 남은 원소를 계속 낸다', async () => {
    const { rxjs, fx } = await runBoth({
      ...flat,
      onNext: boomOn(1),
      script: p => {
        p.next([1, 2]);
        p.complete();
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 2, 'complete'], reported: ['boom'] });
  });

  it('순회 도중 떠나면 다음 원소를 꺼내지 않고 iterator를 닫는다', async () => {
    const [forRx, forFx] = [watched(endless()), watched(endless())];
    const { rxjs, fx } = await runBoth({
      rx: () => rx.of(forRx.iterable).pipe(rx.mergeAll(), rx.take(2)),
      fx: () => Stream.of(forFx.iterable).flat().take(2),
      script: () => {},
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, 2, 'complete']);
    expect(forFx.pulls).toEqual(forRx.pulls);
    expect(forRx.pulls).toEqual(['open', 1, 2, 'close']);
  });
});

describe('rxjs 대조 — 실패를 복구하는 연산자', () => {
  it('대체 스트림이 핫이면 그 값과 종료가 이어지고 소스에는 더 매이지 않는다', async () => {
    const { rxjs, fx } = await runBoth({
      inputs: 2,
      rx: (a, b) => a.pipe(rx.catchError(() => b)),
      fx: (a, b) => a.catchAll(() => b),
      script: p => {
        p.next(1);
        p.next('early', 1);
        p.error('src');
        p.next(2);
        p.next('late', 1);
        p.error('second', 1);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 'late', 'error: second'], reported: [] });
  });

  it('대체 스트림으로 넘어간 뒤 떠나면 그 값이 오지 않는다', async () => {
    const { rxjs, fx } = await runBoth({
      inputs: 2,
      rx: (a, b) => a.pipe(rx.catchError(() => b)),
      fx: (a, b) => a.catchAll(() => b),
      script: p => {
        p.error('src');
        p.next(1, 1);
        p.unsubscribe();
        p.next(2, 1);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1]);
  });

  it('handler와 mapError의 f가 던지면 그 오류로 실패한다', async () => {
    const fail = (error: unknown): never => {
      throw new Error(`from ${error}`);
    };
    const logs = [
      await runBoth({
        rx: a => a.pipe(rx.catchError(fail)),
        fx: a => a.catchAll(fail),
        script: p => p.error('src'),
      }),
      await runBoth({
        rx: a =>
          a.pipe(rx.catchError(error => rx.throwError(() => fail(error)))),
        fx: a => a.mapError(fail),
        script: p => p.error('src'),
      }),
    ];
    for (const { rxjs, fx } of logs) {
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({ log: ['error: from src'], reported: [] });
    }
  });

  it('위 연산자의 콜백 throw는 복구하고 아래 연산자의 콜백 throw는 복구하지 않는다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a =>
        a.pipe(
          rx.map(boomOn(2)),
          rx.catchError(() => rx.of(3, 4, 5)),
          rx.map(boomOn(4))
        ),
      fx: a =>
        a
          .map(boomOn(2))
          .catchAll(() => Stream.of(3, 4, 5))
          .map(boomOn(4)),
      script: p => [1, 2].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 3, 'error: boom'], reported: [] });
  });

  it('catchTag는 태그가 맞는 실패만 복구한다', async () => {
    const recoverRx = (a: rx.Observable<any>) =>
      a.pipe(
        rx.catchError(error =>
          error._tag === 'Net' ? rx.of('net') : rx.throwError(() => error)
        )
      );
    for (const [tag, log] of [
      ['Net', ['net', 'complete']],
      ['Disk', ['error: Disk failed']],
    ] as const) {
      const { rxjs, fx } = await runBoth({
        rx: recoverRx,
        fx: a => a.catchTag('Net', () => Stream.of('net')),
        script: p =>
          p.error(Object.assign(new Error(`${tag} failed`), { _tag: tag })),
      });
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({ log, reported: [] });
    }
  });

  it('동기로 실패하는 콜드 소스를 센 만큼 다시 구독한다', async () => {
    const retryRx = (left: number): rx.Observable<unknown> =>
      rx
        .concat(
          rx.of(left),
          rx.throwError(() => 'net')
        )
        .pipe(
          rx.catchError(error =>
            left > 0 ? retryRx(left - 1) : rx.throwError(() => error)
          )
        );
    const retryFx = (left: number): Stream<any, any, never> =>
      Stream.concat(Stream.of(left), Stream.fail('net')).catchAll(error =>
        left > 0 ? retryFx(left - 1) : Stream.fail(error)
      );
    const { rxjs, fx } = await runBoth({
      rx: () => retryRx(2),
      fx: () => retryFx(2),
      script: () => {},
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [2, 1, 0, 'error: net'], reported: [] });
  });

  it('의도한 차이 — rxjs는 handler를 부른 뒤, fx는 부르기 전에 실패한 소스를 해제한다', async () => {
    let log: string[] = [];
    const orders: string[][] = [];
    const note = (label: string) => () => void log.push(label);
    await runBoth({
      rx: a =>
        a.pipe(
          rx.finalize(note('release')),
          rx.catchError(() => {
            note('handler')();
            return rx.defer(() => {
              note('subscribe')();
              return rx.EMPTY;
            });
          })
        ),
      fx: a =>
        a.finalize(note('release')).catchAll(() => {
          note('handler')();
          return Stream.fromIterable({
            *[Symbol.iterator]() {
              note('subscribe')();
            },
          });
        }),
      script: p => {
        p.error('src');
        orders.push(log);
        log = [];
      },
    });
    expect(orders).toEqual([
      ['handler', 'release', 'subscribe'],
      ['release', 'handler', 'subscribe'],
    ]);
  });

  it('의도한 차이 — 콜백 throw가 handler에 rxjs는 날것으로, fx는 UnknownError로 온다', async () => {
    const received: unknown[] = [];
    const boom = new Error('boom');
    const raise = () => {
      throw boom;
    };
    const { rxjs, fx } = await runBoth({
      rx: a =>
        a.pipe(
          rx.map(raise),
          rx.catchError(error => {
            received.push(error);
            return rx.of('recovered');
          })
        ),
      fx: a =>
        a.map(raise).catchAll(error => {
          received.push(Exit.isUnknownError(error) ? [error.defect] : error);
          return Stream.of('recovered');
        }),
      script: p => p.next(1),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['recovered', 'complete']);
    expect(received).toEqual([boom, [boom]]);
  });
});
