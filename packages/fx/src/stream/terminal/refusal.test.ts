import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { Exit, Signal, Stream, SubscriptionRefusedError } from '@/index';
import { start } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import { TalkbackKind } from '@/stream/types';
import { captureUnhandled, thrownBy } from '@/test-utils';

/** Start로 talkback을 건네고 scope에 finalizer를 단 뒤 run 프레임에서 error를 던지는 소스. */
function throwingAfterStart(log: string[], error: unknown) {
  return Stream.make<number, never, never>((env, sink) => {
    env.scope.addFinalizer(exit => {
      log.push(Exit.isInterrupt(exit) ? 'finalizer:Interrupt' : 'finalizer');
    });
    sink(
      start(signal => {
        log.push(signal === TalkbackKind.Cancel ? 'Cancel' : 'Pull');
      })
    );
    throw error;
  });
}

describe('구독 거절 — 터미널의 run 프레임', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('subscribe는 거절을 Failure로 접지 않고 Cancel·scope 해제 뒤 부른 줄로 되던진다', async () => {
    const log: string[] = [];
    const refusal = new SubscriptionRefusedError('refused');
    const exits: unknown[] = [];
    const values: number[] = [];
    const thrown = thrownBy(() =>
      throwingAfterStart(log, refusal).subscribe({
        next: v => values.push(v),
        terminate: exit => exits.push(exit),
      })
    );

    expect(thrown).toBe(refusal);
    expect(log).toEqual(['Pull', 'Cancel', 'finalizer:Interrupt']);
    expect(exits).toEqual([]);
    expect(values).toEqual([]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('toObservable의 subscribe도 거절을 부른 줄로 되던지고 error·complete를 부르지 않는다', async () => {
    const log: string[] = [];
    const refusal = new SubscriptionRefusedError('refused');
    const calls: string[] = [];
    const thrown = thrownBy(() =>
      throwingAfterStart(log, refusal)
        .toObservable()
        .subscribe({
          error: () => calls.push('error'),
          complete: () => calls.push('complete'),
        })
    );

    expect(thrown).toBe(refusal);
    expect(log).toEqual(['Pull', 'Cancel', 'finalizer:Interrupt']);
    expect(calls).toEqual([]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('toAsyncIterable은 첫 next()를 거절로 reject하고 scope를 Interrupt로 닫으며 다음 next()는 done이다', async () => {
    const log: string[] = [];
    const refusal = new SubscriptionRefusedError('refused');
    const iterator = throwingAfterStart(log, refusal).toAsyncIterable();

    await expect(iterator.next()).rejects.toBe(refusal);
    expect(log).toEqual(['Cancel', 'finalizer:Interrupt']);
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('toCallbag은 거절을 end(2)로 싣지 않고 greet(0)를 부른 줄로 되던진다', async () => {
    const log: string[] = [];
    const refusal = new SubscriptionRefusedError('refused');
    const received: number[] = [];
    const cb = throwingAfterStart(log, refusal).toCallbag();
    const consumer = ((type: number) => {
      received.push(type);
    }) as unknown as Callbag<number, unknown>;
    const thrown = thrownBy(() =>
      (cb as unknown as (t: number, p: unknown) => void)(0, consumer)
    );

    expect(thrown).toBe(refusal);
    expect(log).toEqual(['Cancel', 'finalizer:Interrupt']);
    expect(received).toEqual([0]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('거절이 아닌 run throw는 그대로 그 구독의 Failure(UnknownError)다', async () => {
    const log: string[] = [];
    const boom = new Error('boom');
    const exits: Array<Exit<void, unknown>> = [];
    const thrown = thrownBy(() =>
      throwingAfterStart(log, boom).subscribe({
        terminate: exit => exits.push(exit),
      })
    );

    expect(thrown).toBe('did not throw');
    expect(exits).toHaveLength(1);
    const [exit] = exits;
    expect(
      Exit.isFailure(exit) &&
        Exit.isUnknownError(exit.error) &&
        exit.error.defect === boom
    ).toBe(true);
    expect(log).toEqual(['Pull', 'Cancel', 'finalizer']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });
});

describe('구독 거절 — Signal.transaction의 onSubscribe', () => {
  it('onSubscribe가 던진 거절은 연산자 사슬을 지나 subscribe를 부른 줄에서 던지고 구독은 서지 않는다', () => {
    let refusing = false;
    const transaction = Signal.transaction({
      onSubscribe: () => {
        if (refusing) throw new SubscriptionRefusedError('열린 동안');
      },
    });
    const signal = transaction.adopt(Signal.make(1));
    const direct: number[] = [];
    const mapped: number[] = [];
    const exits: unknown[] = [];

    refusing = true;
    expect(() =>
      signal.subscribe({
        next: v => direct.push(v),
        terminate: exit => exits.push(exit),
      })
    ).toThrow(SubscriptionRefusedError);
    expect(() =>
      signal
        .map(v => v * 10)
        .subscribe({
          next: v => mapped.push(v),
          terminate: exit => exits.push(exit),
        })
    ).toThrow(SubscriptionRefusedError);
    refusing = false;

    signal.set(2);
    expect(direct).toEqual([]);
    expect(mapped).toEqual([]);
    expect(exits).toEqual([]);
    transaction.dispose();
  });
});
