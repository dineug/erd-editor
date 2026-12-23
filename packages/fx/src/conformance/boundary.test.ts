import * as rx from 'rxjs';
import { describe, expect, it } from 'vite-plus/test';

import { boomOn, runBoth } from '@/conformance/harness';

/** 예외 경계 — 기준은 rxjs의 ConsumerObserver(구독자 콜백)와 OperatorSubscriber(연산자 콜백)다. */
describe('rxjs 대조 — 예외 경계', () => {
  it('구독자의 next가 던지면 보고하고 다음 값을 계속 받는다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a => a,
      fx: a => a,
      onNext: boomOn(2),
      script: p => {
        [1, 2, 3].forEach(v => p.next(v));
        p.complete();
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 2, 3, 'complete'], reported: ['boom'] });
  });

  it('연산자 콜백이 던지면 그 구독이 error로 끝나고 보고하지 않는다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.map(boomOn(2))),
      fx: a => a.map(boomOn(2)),
      script: p => [1, 2, 3].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 'error: boom'], reported: [] });
  });

  it('error 처리자가 없으면 보고한다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a => a.pipe(rx.map(boomOn(2))),
      fx: a => a.map(boomOn(2)),
      handlesError: false,
      script: p => [1, 2, 3].forEach(v => p.next(v)),
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1], reported: ['boom'] });
  });

  it('한 구독자가 던져도 형제 구독자는 같은 값을 받는다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a => a,
      fx: a => a,
      onNext: boomOn(1),
      script: p => {
        p.subscribeAgain('b');
        p.next(1);
        p.next(2);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, ['b', 1], 2, ['b', 2]]);
    expect(rxjs.reported).toEqual(['boom', 'boom']);
  });
});

describe('rxjs 대조 — 재진입 배달', () => {
  it.each<[string, rx.OperatorFunction<any, any>, (a: any) => any]>([
    ['filter', rx.filter(() => true), a => a.filter(() => true)],
    ['take', rx.take(9), a => a.take(9)],
    ['skip', rx.skip(0), a => a.skip(0)],
    [
      'distinctUntilChanged',
      rx.distinctUntilChanged(),
      a => a.distinctUntilChanged(),
    ],
    ['map', rx.map(v => v), a => a.map((v: unknown) => v)],
  ])(
    '%s 아래에서 구독자가 되보낸 값은 보낸 자리에서 바로 배달된다',
    async (_name, op, chain) => {
      const { rxjs, fx } = await runBoth({
        rx: a => a.pipe(op),
        fx: chain,
        onNext: (value, p) => {
          if (value === 1) p.next(2);
          p.mark(`end ${value}`);
        },
        script: p => p.next(1),
      });
      expect(fx).toEqual(rxjs);
      expect(rxjs.log).toEqual([1, 2, '-- end 2', '-- end 1']);
    }
  );
});
