import * as rx from 'rxjs';
import { describe, expect, it } from 'vite-plus/test';

import {
  boomOn,
  type Probe,
  runBoth,
  type Scenario,
} from '@/conformance/harness';
import { Stream } from '@/index';
import type { ThrottleConfig } from '@/stream/operators/throttle';

type Rx = rx.Observable<any>;
type Fx = Stream<any, any, never>;

const asapTimer = () => rx.timer(0, rx.asapScheduler);

const push = (p: Probe, ...values: unknown[]) =>
  values.forEach(value => p.next(value));

/** 두 기록이 같고 rxjs 쪽이 log와 reported 그대로인지 단정한다. */
async function same(
  scenario: Scenario,
  log: unknown[],
  reported: unknown[] = []
) {
  const { rxjs, fx } = await runBoth(scenario);
  expect(fx).toEqual(rxjs);
  expect(rxjs).toEqual({ log, reported });
}

/** n번째 호출에서 던지는 시간 콜백. 구독마다 새로 만든다. */
const boomAt = <T>(n: number, wait: T) => {
  let calls = 0;
  return () => {
    calls += 1;
    if (calls === n) throw new Error('timing boom');
    return wait;
  };
};

const debounces: Array<[string, (a: Rx) => Rx, (a: Fx) => Fx]> = [
  ['숫자', a => a.pipe(rx.debounceTime(100)), a => a.debounce(100)],
  [
    '함수',
    a => a.pipe(rx.debounce(() => rx.timer(100))),
    a => a.debounce(() => 100),
  ],
];

describe('rxjs 대조 — debounce', () => {
  describe.each(debounces)('%s', (_name, rxOp, fxOp) => {
    const both = { rx: rxOp, fx: fxOp };

    it('윈도우 안의 값은 타이머를 다시 걸고 잠잠해진 뒤 마지막 값만 나간다', () =>
      same(
        {
          ...both,
          script: async p => {
            p.next(1);
            await p.advance(60);
            p.next(2);
            await p.advance(99);
            p.mark('99');
            await p.advance(1);
            p.mark('100');
            p.next(3);
            await p.advance(100);
          },
        },
        ['-- 99', 2, '-- 100', 3]
      ));

    it('대기 중에 완료하면 마지막 값을 바로 내고 완료한다', () =>
      same(
        {
          ...both,
          script: async p => {
            push(p, 1, 2);
            p.complete();
            p.mark('end');
            await p.advance(200);
          },
        },
        [2, 'complete', '-- end']
      ));

    it('대기 값이 없으면 완료만 바로 전한다', () =>
      same(
        {
          ...both,
          script: async p => {
            p.next(1);
            await p.advance(100);
            p.complete();
            p.mark('end');
          },
        },
        [1, 'complete', '-- end']
      ));

    it('대기 중에 실패하면 값을 버리고 실패만 바로 전한다', () =>
      same(
        {
          ...both,
          script: async p => {
            p.next(1);
            p.error('x');
            p.mark('end');
            await p.advance(200);
          },
        },
        ['error: x', '-- end']
      ));

    it('대기 중에 떠나면 아무것도 나가지 않는다', () =>
      same(
        {
          ...both,
          script: async p => {
            p.next(1);
            p.unsubscribe();
            await p.advance(200);
            p.mark('end');
          },
        },
        ['-- end']
      ));

    it('배달 중에 되보낸 값은 새 윈도우를 연다', () =>
      same(
        {
          ...both,
          onNext: (value, p) => {
            if (value === 1) p.next(2);
            p.mark(`end ${value}`);
          },
          script: async p => {
            p.next(1);
            await p.advance(100);
            p.mark('100');
            await p.advance(100);
          },
        },
        [1, '-- end 1', '-- 100', 2, '-- end 2']
      ));

    it('배달 중에 떠나면 뒤 값은 나가지 않는다', () =>
      same(
        {
          ...both,
          onNext: (_value, p) => p.unsubscribe(),
          script: async p => {
            p.next(1);
            await p.advance(100);
            p.next(2);
            await p.advance(100);
          },
        },
        [1]
      ));

    it('구독자가 타이머 프레임에서 던져도 보고하고 다음 값을 받는다', () =>
      same(
        {
          ...both,
          onNext: boomOn(1),
          script: async p => {
            p.next(1);
            await p.advance(100);
            p.next(2);
            await p.advance(100);
          },
        },
        [1, 2],
        ['boom']
      ));
  });

  it('값마다 다른 시간을 쓴다', () =>
    same(
      {
        rx: a => a.pipe(rx.debounce((v: number) => rx.timer(v))),
        fx: a => a.debounce((v: number) => v),
        script: async p => {
          push(p, 200, 50);
          await p.advance(50);
          p.mark('50');
          p.next(10);
          await p.advance(10);
        },
      },
      [50, '-- 50', 10]
    ));

  it('microtask는 동기 배치가 끝난 뒤 마지막 값만 낸다', () =>
    same(
      {
        rx: a => a.pipe(rx.debounce(asapTimer)),
        fx: a => a.debounce('microtask'),
        script: async p => {
          push(p, 1, 2);
          p.mark('sync');
          await p.microtasks();
          push(p, 3);
          p.complete();
        },
      },
      ['-- sync', 2, 3, 'complete']
    ));

  it('시간 콜백이 첫 값에서 던지면 바로 실패로 끝난다', () =>
    same(
      {
        rx: a => a.pipe(rx.debounce(boomAt(1, rx.timer(100)))),
        fx: a => a.debounce(boomAt(1, 100)),
        script: async p => {
          push(p, 1, 2);
          await p.advance(200);
        },
      },
      ['error: timing boom']
    ));

  it('시간 콜백이 윈도우 안의 값에서 던지면 대기 값을 버리고 실패로 끝난다', () =>
    same(
      {
        rx: a => a.pipe(rx.debounce(boomAt(2, rx.timer(100)))),
        fx: a => a.debounce(boomAt(2, 100)),
        script: async p => {
          push(p, 1, 2);
          p.mark('sync');
          await p.advance(200);
        },
      },
      ['error: timing boom', '-- sync']
    ));
});

const configs = {
  leading: { leading: true, trailing: false },
  trailing: { leading: false, trailing: true },
  both: { leading: true, trailing: true },
} satisfies Record<string, ThrottleConfig>;

type Edge = keyof typeof configs;

const throttles: Array<
  [string, (c: ThrottleConfig) => { rx: (a: Rx) => Rx; fx: (a: Fx) => Fx }]
> = [
  [
    '숫자',
    c => ({
      rx: a => a.pipe(rx.throttleTime(100, undefined, c)),
      fx: a => a.throttle(100, c),
    }),
  ],
  [
    '함수',
    c => ({
      rx: a => a.pipe(rx.throttle(() => rx.timer(100), c)),
      fx: a => a.throttle(() => 100, c),
    }),
  ],
];

/** 가장자리마다 기대하는 rxjs 기록을 한 줄씩 돌린다. */
const edges = (logs: Record<Edge, unknown[]>) =>
  (Object.keys(configs) as Edge[]).map(
    edge => [edge, configs[edge], logs[edge]] as const
  );

describe('rxjs 대조 — throttle', () => {
  describe.each(throttles)('%s', (_name, make) => {
    it.each(
      edges({
        leading: [1, '-- sync', '-- 100', 4, '-- 200', '-- 300'],
        trailing: ['-- sync', 3, '-- 100', 4, '-- 200', '-- 300'],
        both: [1, '-- sync', 3, '-- 100', 4, '-- 200', '-- 300'],
      })
    )('%s: 윈도우 안과 뒤의 값', (_edge, config, log) =>
      same(
        {
          ...make(config),
          script: async p => {
            push(p, 1, 2, 3);
            p.mark('sync');
            await p.advance(100);
            p.mark('100');
            p.next(4);
            await p.advance(100);
            p.mark('200');
            await p.advance(100);
            p.mark('300');
          },
        },
        log
      )
    );

    it.each(
      edges({
        leading: [1, 'complete', '-- sync'],
        trailing: ['-- sync', 2, 'complete'],
        both: [1, '-- sync', 2, 'complete'],
      })
    )('%s: 윈도우 안에서 값을 쥐고 완료', (_edge, config, log) =>
      same(
        {
          ...make(config),
          script: async p => {
            push(p, 1, 2);
            p.complete();
            p.mark('sync');
            await p.advance(300);
          },
        },
        log
      )
    );

    it.each(
      edges({
        leading: [1, 'complete', '-- sync'],
        trailing: ['-- sync', 1, 'complete'],
        both: [1, 'complete', '-- sync'],
      })
    )('%s: 값 하나 뒤 완료', (_edge, config, log) =>
      same(
        {
          ...make(config),
          script: async p => {
            p.next(1);
            p.complete();
            p.mark('sync');
            await p.advance(300);
          },
        },
        log
      )
    );

    it.each(
      edges({
        leading: [1, 'complete', '-- end'],
        trailing: [1, 'complete', '-- end'],
        both: [1, 'complete', '-- end'],
      })
    )('%s: 윈도우가 모두 닫힌 뒤 완료', (_edge, config, log) =>
      same(
        {
          ...make(config),
          script: async p => {
            p.next(1);
            await p.advance(300);
            p.complete();
            p.mark('end');
          },
        },
        log
      )
    );

    it.each(
      edges({
        leading: [1, 'error: x', '-- sync'],
        trailing: ['error: x', '-- sync'],
        both: [1, 'error: x', '-- sync'],
      })
    )('%s: 값을 쥐고 실패하면 버린다', (_edge, config, log) =>
      same(
        {
          ...make(config),
          script: async p => {
            push(p, 1, 2);
            p.error('x');
            p.mark('sync');
            await p.advance(300);
          },
        },
        log
      )
    );

    it.each(edges({ leading: [1], trailing: [], both: [1] }))(
      '%s: 값을 쥐고 떠나면 더 나가지 않는다',
      (_edge, config, log) =>
        same(
          {
            ...make(config),
            script: async p => {
              push(p, 1, 2);
              p.unsubscribe();
              await p.advance(300);
            },
          },
          log
        )
    );

    it.each(
      edges({
        leading: [1, 2, '-- end 2', '-- end 1', '-- sync'],
        trailing: ['-- sync', 1, '-- end 1', 2, '-- end 2'],
        both: [1, 2, '-- end 2', '-- end 1', '-- sync'],
      })
    )('%s: 배달 중에 되보낸 값', (_edge, config, log) =>
      same(
        {
          ...make(config),
          onNext: (value, p) => {
            if (value === 1) p.next(2);
            p.mark(`end ${value}`);
          },
          script: async p => {
            p.next(1);
            p.mark('sync');
            await p.advance(400);
          },
        },
        log
      )
    );

    it.each(
      edges({
        leading: [1, 'complete', '-- end 1', '-- sync'],
        trailing: ['-- sync', 1, 'complete', '-- end 1'],
        both: [1, 'complete', '-- end 1', '-- sync'],
      })
    )('%s: 배달 중에 소스가 완료', (_edge, config, log) =>
      same(
        {
          ...make(config),
          onNext: (value, p) => {
            p.complete();
            p.mark(`end ${value}`);
          },
          script: async p => {
            p.next(1);
            p.mark('sync');
            await p.advance(400);
          },
        },
        log
      )
    );

    it('both: 배달 중에 값을 둘 되보내고 완료하면 윈도우 끝에 나머지를 내고 완료한다', () =>
      same(
        {
          ...make(configs.both),
          onNext: (value, p) => {
            if (value !== 1) return;
            push(p, 2, 3);
            p.complete();
          },
          script: async p => {
            p.next(1);
            p.mark('sync');
            await p.advance(100);
            p.mark('100');
          },
        },
        [1, 2, '-- sync', 3, 'complete', '-- 100']
      ));

    it('both: 구독자가 타이머 프레임에서 던져도 보고하고 윈도우를 잇는다', () =>
      same(
        {
          ...make(configs.both),
          onNext: boomOn(2),
          script: async p => {
            push(p, 1, 2);
            await p.advance(100);
            p.next(3);
            p.mark('200');
            await p.advance(100);
          },
        },
        [1, 2, '-- 200', 3],
        ['boom']
      ));
  });

  it('배달 중에 되보낸 값의 윈도우가 더 짧으면 그 끝이 바깥 윈도우도 닫는다', () =>
    same(
      {
        rx: a => a.pipe(rx.throttle((v: number) => rx.timer(v))),
        fx: a => a.throttle((v: number) => v),
        onNext: (value, p) => {
          if (value === 100) p.next(50);
        },
        script: async p => {
          p.next(100);
          await p.advance(50);
          p.next(1);
          await p.advance(200);
        },
      },
      [100, 50, 1]
    ));

  it('배달 중에 되보낸 값의 윈도우가 더 길면 뒤에 열린 윈도우를 닫는다', () =>
    same(
      {
        rx: a => a.pipe(rx.throttle((v: number) => rx.timer(v))),
        fx: a => a.throttle((v: number) => v),
        onNext: (value, p) => {
          if (value === 50) p.next(100);
        },
        script: async p => {
          p.next(50);
          await p.advance(50); // 바깥 윈도우 끝
          p.next(500);
          p.next(1);
          await p.advance(50); // 되보낸 값의 윈도우 끝이 500의 윈도우를 닫는다
          p.next(2);
        },
      },
      [50, 100, 500, 2]
    ));

  it.each(
    edges({
      leading: [1, '-- sync', '-- micro', 4],
      trailing: ['-- sync', 3, '-- micro', 4],
      both: [1, '-- sync', 3, '-- micro', 4],
    })
  )('microtask %s: 동기 배치 하나를 솎아낸다', (_edge, config, log) =>
    same(
      {
        rx: a => a.pipe(rx.throttle(asapTimer, config)),
        fx: a => a.throttle('microtask', config),
        script: async p => {
          push(p, 1, 2, 3);
          p.mark('sync');
          await p.microtasks();
          p.mark('micro');
          p.next(4);
          await p.microtasks();
        },
      },
      log
    )
  );

  it('microtask trailing: 값을 쥐고 완료하면 윈도우 끝에 내고 완료한다', () =>
    same(
      {
        rx: a => a.pipe(rx.throttle(asapTimer, configs.trailing)),
        fx: a => a.throttle('microtask', configs.trailing),
        script: async p => {
          push(p, 1, 2);
          p.complete();
          p.mark('sync');
          await p.microtasks();
          p.mark('micro');
        },
      },
      ['-- sync', 2, 'complete', '-- micro']
    ));

  it('값마다 microtask와 밀리초를 고른다', () =>
    same(
      {
        rx: a =>
          a.pipe(
            rx.throttle(
              (v: number) => (v < 10 ? rx.timer(5) : asapTimer()),
              configs.trailing
            )
          ),
        fx: a =>
          a.throttle(
            (v: number) => (v < 10 ? 5 : 'microtask'),
            configs.trailing
          ),
        script: async p => {
          push(p, 1, 2);
          await p.microtasks();
          p.mark('micro');
          await p.advance(5);
          p.mark('5');
          await p.advance(5);
          push(p, 10, 11);
          await p.microtasks();
          p.mark('micro');
        },
      },
      ['-- micro', 2, '-- 5', 11, '-- micro']
    ));

  it.each(
    edges({
      leading: [1, 'error: timing boom', '-- sync'],
      trailing: ['error: timing boom', '-- sync'],
      both: [1, 'error: timing boom', '-- sync'],
    })
  )('%s: 시간 콜백이 첫 값에서 던진다', (_edge, config, log) =>
    same(
      {
        rx: a => a.pipe(rx.throttle(boomAt(1, rx.timer(100)), config)),
        fx: a => a.throttle(boomAt(1, 100), config),
        script: async p => {
          push(p, 1, 2);
          p.mark('sync');
          await p.advance(200);
        },
      },
      log
    )
  );

  it.each([
    ['trailing', configs.trailing, ['-- sync', 2, 'error: timing boom']],
    ['both', configs.both, [1, '-- sync', 2, 'error: timing boom']],
  ] as const)(
    '%s: 시간 콜백이 타이머 프레임에서 던지면 값을 낸 뒤 실패로 끝난다',
    (_edge, config, log) =>
      same(
        {
          rx: a => a.pipe(rx.throttle(boomAt(2, rx.timer(100)), config)),
          fx: a => a.throttle(boomAt(2, 100), config),
          script: async p => {
            push(p, 1, 2);
            p.mark('sync');
            await p.advance(300);
            p.next(3);
          },
        },
        [...log]
      )
  );
});

describe('rxjs 대조 — delay(밀리초)', () => {
  const both = {
    rx: (a: Rx) => a.pipe(rx.delay(100)),
    fx: (a: Fx) => a.delay(100),
  };

  it('값마다 제 시간만큼 늦추고 간격을 지킨다', () =>
    same(
      {
        ...both,
        script: async p => {
          push(p, 1, 2);
          await p.advance(50);
          p.next(3);
          await p.advance(50);
          p.mark('100');
          await p.advance(50);
        },
      },
      [1, 2, '-- 100', 3]
    ));

  it('대기 값이 있는 채 완료하면 마지막 값 직후에 완료한다', () =>
    same(
      {
        ...both,
        script: async p => {
          push(p, 1, 2);
          await p.advance(50);
          p.complete();
          p.mark('50');
          await p.advance(50);
          p.mark('100');
        },
      },
      ['-- 50', 1, 2, 'complete', '-- 100']
    ));

  it('대기 값이 없으면 완료를 바로 전한다', () =>
    same(
      {
        ...both,
        script: async p => {
          p.next(1);
          await p.advance(100);
          p.complete();
          p.mark('end');
        },
      },
      [1, 'complete', '-- end']
    ));

  it('실패는 대기 값을 버리고 바로 전한다', () =>
    same(
      {
        ...both,
        script: async p => {
          p.next(1);
          p.error('x');
          p.mark('sync');
          await p.advance(200);
        },
      },
      ['error: x', '-- sync']
    ));

  it('마지막 값을 배달하는 중에 완료하면 그 배달이 끝난 뒤 완료한다', () =>
    same(
      {
        ...both,
        onNext: (value, p) => {
          p.complete();
          p.mark(`end ${value}`);
        },
        script: async p => {
          p.next(1);
          await p.advance(100);
        },
      },
      [1, '-- end 1', 'complete']
    ));

  it('배달 중에 되보낸 값도 제 시간만큼 늦춘다', () =>
    same(
      {
        ...both,
        onNext: (value, p) => {
          if (value === 1) p.next(2);
          p.mark(`end ${value}`);
        },
        script: async p => {
          p.next(1);
          await p.advance(100);
          p.mark('100');
          await p.advance(100);
        },
      },
      [1, '-- end 1', '-- 100', 2, '-- end 2']
    ));

  it('대기 중에 떠나면 아무것도 나가지 않는다', () =>
    same(
      {
        ...both,
        script: async p => {
          push(p, 1, 2);
          p.unsubscribe();
          await p.advance(200);
        },
      },
      []
    ));

  it('구독자가 타이머 프레임에서 던져도 보고하고 다음 값을 받는다', () =>
    same(
      {
        ...both,
        onNext: boomOn(1),
        script: async p => {
          push(p, 1, 2);
          p.complete();
          await p.advance(200);
        },
      },
      [1, 2, 'complete'],
      ['boom']
    ));

  it('의도한 차이 — 콜드 소스는 하류가 당긴 만큼만 흘러 값마다 차례로 늦춰진다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: () => rx.of(1, 2).pipe(rx.delay(100)),
      fx: () => Stream.of(1, 2).delay(100),
      script: async p => {
        await p.advance(100);
        p.mark('100');
        await p.advance(100);
        p.mark('200');
      },
    });
    expect(rxjs.log).toEqual([1, 2, 'complete', '-- 100', '-- 200']);
    expect(fx.log).toEqual([1, '-- 100', 2, 'complete', '-- 200']);
  });
});

describe('rxjs 대조 — delay(microtask)와 observeOn(asapScheduler)', () => {
  const both = {
    rx: (a: Rx) => a.pipe(rx.observeOn(rx.asapScheduler)),
    fx: (a: Fx) => a.delay('microtask'),
  };

  it('값과 완료를 동기 배치 뒤로 옮기고 순서를 지킨다', () =>
    same(
      {
        ...both,
        script: async p => {
          push(p, 1, 2);
          p.complete();
          p.mark('sync');
          await p.microtasks();
          p.mark('micro');
        },
      },
      ['-- sync', 1, 2, 'complete', '-- micro']
    ));

  it('실패도 대기 값 뒤로 옮긴다', () =>
    same(
      {
        ...both,
        script: async p => {
          p.next(1);
          p.error('x');
          p.mark('sync');
          await p.microtasks();
        },
      },
      ['-- sync', 1, 'error: x']
    ));

  it('대기 값이 없어도 완료는 다음 마이크로태스크다', () =>
    same(
      {
        ...both,
        script: async p => {
          p.complete();
          p.mark('sync');
          await p.microtasks();
        },
      },
      ['-- sync', 'complete']
    ));

  it('배달 중에 되보낸 값은 지금 배달이 끝난 뒤에 나간다', () =>
    same(
      {
        ...both,
        onNext: (value, p) => {
          if (value === 1) p.next(3);
          p.mark(`end ${value}`);
        },
        script: async p => {
          push(p, 1, 2);
          await p.microtasks();
        },
      },
      [1, '-- end 1', 2, '-- end 2', 3, '-- end 3']
    ));

  it('대기 중에 떠나면 아무것도 나가지 않는다', () =>
    same(
      {
        ...both,
        script: async p => {
          push(p, 1, 2);
          p.unsubscribe();
          await p.microtasks();
        },
      },
      []
    ));

  it('첫 값을 받고 떠나면 같은 배치의 뒤 값은 나가지 않는다', () =>
    same(
      {
        ...both,
        onNext: (_value, p) => p.unsubscribe(),
        script: async p => {
          push(p, 1, 2);
          await p.microtasks();
        },
      },
      [1]
    ));

  it('구독자가 마이크로태스크에서 던져도 보고하고 다음 값을 받는다', () =>
    same(
      {
        ...both,
        onNext: boomOn(1),
        script: async p => {
          push(p, 1, 2);
          await p.microtasks();
        },
      },
      [1, 2],
      ['boom']
    ));

  /** 두 microtask 연산자 사이를 지난 값. 대본이 돌 때마다 비운다. */
  const trail: unknown[] = [];

  it('throttle(microtask) 뒤에 이으면 솎아낸 값이 그다음 마이크로태스크에 나간다', () =>
    same(
      {
        rx: a =>
          a.pipe(
            rx.throttle(asapTimer, configs.trailing),
            rx.tap(v => void trail.push(v)),
            rx.observeOn(rx.asapScheduler)
          ),
        fx: a =>
          a
            .throttle('microtask', configs.trailing)
            .tap(v => void trail.push(v))
            .delay('microtask'),
        script: async p => {
          trail.length = 0;
          push(p, 1, 2);
          p.mark('sync');
          await Promise.resolve();
          p.mark(`throttled ${trail.join()}`);
          await p.microtasks();
          p.next(3);
          p.complete();
          p.mark('sync');
          await p.microtasks();
        },
      },
      ['-- sync', '-- throttled 2', 2, '-- sync', 3, 'complete']
    ));

  it('나란한 두 microtask 구독은 건 순서대로 나간다', () =>
    same(
      {
        rx: a =>
          rx.merge(
            a.pipe(
              rx.throttle(asapTimer, configs.trailing),
              rx.map(v => `t${v}`)
            ),
            a.pipe(
              rx.observeOn(rx.asapScheduler),
              rx.map(v => `d${v}`)
            )
          ),
        fx: a =>
          Stream.merge(
            a.throttle('microtask', configs.trailing).map(v => `t${v}`),
            a.delay('microtask').map(v => `d${v}`)
          ),
        script: async p => {
          push(p, 1, 2);
          await p.microtasks();
        },
      },
      ['t2', 'd1', 'd2']
    ));

  it('의도한 차이 — 값 사이에 낀 다른 마이크로태스크는 fx에서 제자리를 지킨다', async () => {
    const { rxjs, fx } = await runBoth({
      ...both,
      script: async p => {
        p.next(1);
        void Promise.resolve().then(() => p.mark('between'));
        p.next(2);
        await p.microtasks();
      },
    });
    expect(rxjs.log).toEqual([1, 2, '-- between']);
    expect(fx.log).toEqual([1, '-- between', 2]);
  });
});

describe('rxjs 대조 — buffer', () => {
  const plain = {
    inputs: 2,
    rx: (a: Rx, n: Rx) => a.pipe(rx.buffer(n)),
    fx: (a: Fx, n: Fx) => a.buffer(n),
  };

  it('윈도우마다 모인 배열을 내고 비었으면 빈 배열을 낸다', () =>
    same(
      {
        ...plain,
        script: p => {
          p.next(0, 1);
          push(p, 1, 2);
          p.next(0, 1);
          p.next(0, 1);
          p.next(3);
          p.next(0, 1);
        },
      },
      [[], [1, 2], [], [3]]
    ));

  it('값을 쥐고 완료하면 남은 배열을 내고 완료한다', () =>
    same(
      {
        ...plain,
        script: p => {
          push(p, 1, 2);
          p.complete();
          p.next(0, 1);
        },
      },
      [[1, 2], 'complete']
    ));

  it('쥔 값이 없어도 완료 때 빈 배열을 낸다', () =>
    same(
      {
        ...plain,
        script: p => {
          p.next(1);
          p.next(0, 1);
          p.complete();
        },
      },
      [[1], [], 'complete']
    ));

  it('소스 실패는 남은 배열을 버린다', () =>
    same(
      {
        ...plain,
        script: p => {
          p.next(1);
          p.error('x');
        },
      },
      ['error: x']
    ));

  it('notifier 완료는 무시하고 소스 완료 때 남은 배열을 낸다', () =>
    same(
      {
        ...plain,
        script: p => {
          p.next(1);
          p.complete(1);
          p.mark('notifier done');
          p.next(2);
          p.complete();
        },
      },
      ['-- notifier done', [1, 2], 'complete']
    ));

  it('notifier 실패는 남은 배열을 버리고 전파한다', () =>
    same(
      {
        ...plain,
        script: p => {
          p.next(1);
          p.error('x', 1);
          p.next(2);
          p.complete();
        },
      },
      ['error: x']
    ));

  it('떠난 뒤의 값과 신호는 무시한다', () =>
    same(
      {
        ...plain,
        script: p => {
          p.next(1);
          p.unsubscribe();
          p.next(0, 1);
          p.complete();
        },
      },
      []
    ));

  it('윈도우를 배달하는 중에 되보낸 값은 다음 윈도우에 담긴다', () =>
    same(
      {
        ...plain,
        onNext: (window, p) => {
          if (window.length === 1) {
            push(p, 8, 9);
            p.next(0, 1);
          }
          p.mark(`end ${window.join()}`);
        },
        script: p => {
          p.next(1);
          p.next(0, 1);
          p.next(0, 1);
        },
      },
      [[1], [8, 9], '-- end 8,9', '-- end 1', [], '-- end ']
    ));

  it('윈도우를 배달하는 중에 소스가 완료하면 빈 배열을 내고 완료한다', () =>
    same(
      {
        ...plain,
        onNext: (window, p) => {
          if (window.length === 1) p.complete();
          p.mark(`end ${window.join()}`);
        },
        script: p => {
          p.next(1);
          p.next(0, 1);
        },
      },
      [[1], [], '-- end ', 'complete', '-- end 1']
    ));

  it('구독자가 던져도 보고하고 다음 윈도우를 낸다', () =>
    same(
      {
        ...plain,
        onNext: window => {
          if (window.length === 1) throw new Error('boom');
        },
        script: p => {
          p.next(1);
          p.next(0, 1);
          push(p, 2, 3);
          p.next(0, 1);
        },
      },
      [[1], [2, 3]],
      ['boom']
    ));

  it('같은 소스의 throttle leading이 닫는 윈도우에는 그 값이 들어 있다', () =>
    same(
      {
        rx: a => a.pipe(rx.buffer(a.pipe(rx.throttleTime(100)))),
        fx: a => a.buffer(a.throttle(100)),
        script: async p => {
          push(p, 1, 2, 3);
          await p.advance(100);
          push(p, 4, 5);
          p.complete();
          await p.advance(200);
        },
      },
      [[1], [2, 3, 4], [5], 'complete']
    ));

  it('같은 소스의 throttle leading·trailing이 윈도우를 닫는다', () =>
    same(
      {
        rx: a =>
          a.pipe(
            rx.buffer(a.pipe(rx.throttleTime(100, undefined, configs.both)))
          ),
        fx: a => a.buffer(a.throttle(100, configs.both)),
        script: async p => {
          push(p, 1, 2, 3);
          p.mark('sync');
          await p.advance(100);
          p.mark('100');
          p.next(4);
          p.complete();
          p.mark('end');
          await p.advance(200);
        },
      },
      [[1], '-- sync', [2, 3], '-- 100', [4], 'complete', '-- end']
    ));

  it('같은 소스의 debounce가 윈도우를 닫고 완료 때는 남은 배열을 한 번만 낸다', () =>
    same(
      {
        rx: a => a.pipe(rx.buffer(a.pipe(rx.debounceTime(100)))),
        fx: a => a.buffer(a.debounce(100)),
        script: async p => {
          push(p, 1, 2);
          await p.advance(100);
          p.next(3);
          p.complete();
          p.mark('end');
          await p.advance(200);
        },
      },
      [[1, 2], [3], 'complete', '-- end']
    ));

  it('같은 소스에서 난 notifier의 시간 콜백이 던지면 남은 배열을 버리고 실패로 끝난다', () =>
    same(
      {
        rx: a =>
          a.pipe(rx.buffer(a.pipe(rx.debounce(boomAt(2, rx.timer(100)))))),
        fx: a => a.buffer(a.debounce(boomAt(2, 100))),
        script: async p => {
          push(p, 1, 2, 3);
          await p.advance(200);
        },
      },
      ['error: timing boom']
    ));

  it('동기로 끝나는 소스는 notifier와 무관하게 전체를 한 배열로 낸다', () =>
    same(
      {
        rx: () => rx.of(1, 2, 3).pipe(rx.buffer(rx.of(0))),
        fx: () => Stream.of(1, 2, 3).buffer(Stream.of(0)),
        script: () => {},
      },
      [[1, 2, 3], 'complete']
    ));

  it('동기로 끝나는 notifier는 낸 만큼 윈도우를 닫고 소스를 끝내지 않는다', () =>
    same(
      {
        rx: a => a.pipe(rx.buffer(rx.of(0, 0))),
        fx: a => a.buffer(Stream.of(0, 0)),
        script: p => {
          p.next(1);
          p.complete();
        },
      },
      [[], [], [1], 'complete']
    ));

  it('interval notifier는 구독 때부터 센다', () =>
    same(
      {
        rx: a => a.pipe(rx.buffer(rx.interval(100))),
        fx: a => a.buffer(Stream.interval(100)),
        script: async p => {
          p.next(1);
          await p.advance(100);
          await p.advance(100);
          push(p, 2, 3);
          await p.advance(100);
          p.unsubscribe();
          await p.advance(100);
        },
      },
      [[1], [], [2, 3]]
    ));
});

describe('rxjs 대조 — sleep과 timer', () => {
  /** rxjs의 timer는 0을 내고 fx의 sleep은 값 없는 신호를 낸다. 둘을 같은 표식으로 읽는다. */
  const both = {
    rx: () => rx.timer(100).pipe(rx.map(() => 'fired')),
    fx: () => Stream.sleep(100).map(() => 'fired'),
  };

  it('시간이 되면 한 번 내고 완료한다', () =>
    same(
      {
        ...both,
        script: async p => {
          await p.advance(99);
          p.mark('99');
          await p.advance(1);
        },
      },
      ['-- 99', 'fired', 'complete']
    ));

  it('대기 중에 떠나면 아무것도 내지 않는다', () =>
    same(
      {
        ...both,
        script: async p => {
          await p.advance(50);
          p.unsubscribe();
          await p.advance(200);
        },
      },
      []
    ));

  it('배달 중에 떠나면 완료를 보내지 않는다', () =>
    same(
      {
        ...both,
        onNext: (_value, p) => p.unsubscribe(),
        script: p => p.advance(200),
      },
      ['fired']
    ));

  it('구독자가 던지면 보고하고 완료는 그대로 온다', () =>
    same(
      {
        ...both,
        onNext: () => {
          throw new Error('boom');
        },
        script: p => p.advance(200),
      },
      ['fired', 'complete'],
      ['boom']
    ));

  it('뒤 연산자의 콜백이 타이머 프레임에서 던지면 실패로 끝난다', () => {
    const boom = () => {
      throw new Error('map boom');
    };
    return same(
      {
        rx: () => rx.timer(100).pipe(rx.map(boom)),
        fx: () => Stream.sleep(100).map(boom),
        script: p => p.advance(200),
      },
      ['error: map boom']
    );
  });

  it('microtask는 동기 배치가 끝난 뒤 내고 완료한다', () =>
    same(
      {
        rx: () => asapTimer().pipe(rx.map(() => 'fired')),
        fx: () => Stream.sleep('microtask').map(() => 'fired'),
        script: async p => {
          p.mark('sync');
          await p.microtasks();
          p.mark('micro');
        },
      },
      ['-- sync', 'fired', 'complete', '-- micro']
    ));

  it('음수와 0은 다음 타이머 차례에 낸다', () =>
    same(
      {
        rx: () =>
          rx.merge(
            rx.timer(-5).pipe(rx.map(() => 'negative')),
            rx.timer(0).pipe(rx.map(() => 'zero'))
          ),
        fx: () =>
          Stream.merge(
            Stream.sleep(-5).map(() => 'negative'),
            Stream.sleep(0).map(() => 'zero')
          ),
        script: async p => {
          p.mark('sync');
          await p.advance(1);
        },
      },
      ['-- sync', 'negative', 'zero', 'complete']
    ));
});

describe('rxjs 대조 — interval', () => {
  const both = {
    rx: () => rx.interval(100),
    fx: () => Stream.interval(100),
  };

  it('간격마다 0부터 세고 떠나면 멈춘다', () =>
    same(
      {
        ...both,
        script: async p => {
          p.mark('sync');
          await p.advance(100);
          p.mark('100');
          await p.advance(200);
          p.unsubscribe();
          await p.advance(300);
        },
      },
      ['-- sync', 0, '-- 100', 1, 2]
    ));

  it('배달 중에 떠나면 다음 틱이 없다', () =>
    same(
      {
        ...both,
        onNext: (value, p) => {
          if (value === 1) p.unsubscribe();
        },
        script: p => p.advance(500),
      },
      [0, 1]
    ));

  it('구독자가 던져도 보고하고 다음 틱을 받는다', () =>
    same(
      {
        ...both,
        onNext: boomOn(0),
        script: async p => {
          await p.advance(200);
          p.unsubscribe();
        },
      },
      [0, 1],
      ['boom']
    ));

  it('뒤 연산자의 콜백이 던지면 실패로 끝나고 틱이 멈춘다', () => {
    const boomOnOne = (value: number) => {
      if (value === 1) throw new Error('map boom');
      return value;
    };
    return same(
      {
        rx: () => rx.interval(100).pipe(rx.map(boomOnOne)),
        fx: () => Stream.interval(100).map(boomOnOne),
        script: p => p.advance(500),
      },
      [0, 'error: map boom']
    );
  });

  it('구독마다 0부터 따로 센다', () =>
    same(
      {
        ...both,
        script: async p => {
          await p.advance(150);
          const leave = p.subscribeAgain('b');
          await p.advance(150);
          leave();
          p.unsubscribe();
          await p.advance(300);
        },
      },
      [0, 1, ['b', 0], 2]
    ));

  it('의도한 차이 — 늦은 하류 아래에서는 배달이 끝난 뒤에 다음 틱을 잰다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: () => rx.interval(100).pipe(rx.delay(150)),
      fx: () => Stream.interval(100).delay(150),
      script: async p => {
        await p.advance(250);
        p.mark('250');
        await p.advance(100);
        p.mark('350');
        await p.advance(150);
        p.mark('500');
        p.unsubscribe();
      },
    });
    expect(rxjs.log).toEqual([0, '-- 250', 1, '-- 350', 2, '-- 500']);
    expect(fx.log).toEqual([0, '-- 250', '-- 350', 1, '-- 500']);
  });
});
