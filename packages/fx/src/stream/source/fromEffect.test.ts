import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import type { Callbag } from '@/stream/source/callbag';
import { TalkbackKind } from '@/stream/types';
import { captureUnhandled, collect, drive, recordSignals } from '@/test-utils';

const boom = new Error('eff boom');

/** 값 하나를 낸 뒤 던지는 Effect — Effect 결함의 표본이다. */
const defective = Effect.gen(function* () {
  yield* Effect.succeed(1);
  throw boom;
});

/** boom을 defect로 실은 UnknownError만 복구로 인정한다. */
const recover = (error: unknown) =>
  Stream.of(
    Exit.isUnknownError(error) && error.defect === boom ? 'recovered' : 'other'
  );

/** 실행 횟수를 센다 — effect가 다시 돌지 않음을 본다. */
const counted = () => {
  let runs = 0;
  const effect = Effect.make<number, never, never>(() => {
    runs += 1;
    return { _tag: 'Value', value: runs };
  });
  return { effect, runs: () => runs };
};

describe('fromEffect — Effect 결함의 채널', () => {
  it('Effect 결함은 Failure(UnknownError)로 끝나 하류 catchAll이 잡는다 — Stream.gen의 yield*와 같은 채널이다', () => {
    const viaFromEffect = collect(
      Stream.fromEffect(defective).catchAll(recover)
    );
    const viaGen = collect(
      Stream.gen(function* () {
        yield* defective;
      }).catchAll(recover)
    );

    expect(viaFromEffect.values).toEqual(['recovered']);
    expect(Exit.isSuccess(viaFromEffect.exit)).toBe(true);
    expect(viaGen.values).toEqual(['recovered']);
    expect(Exit.isSuccess(viaGen.exit)).toBe(true);
  });

  describe('비동기(fake timer)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('sleep 프레임에서 열린 fromEffect의 결함도 같은 채널로 끝난다', () => {
      const values: string[] = [];
      const exits: Array<Exit<void, unknown>> = [];
      Stream.sleep(100)
        .flatMap(() => Stream.fromEffect(defective))
        .catchAll(recover)
        .subscribe({
          next: value => values.push(value),
          terminate: exit => exits.push(exit),
        });

      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(values).toEqual(['recovered']);
      expect(exits.map(exit => exit._tag)).toEqual(['Success']);
    });
  });

  it('Emit 결과는 Failure(UnknownError)로 끝나고 catchAll이 잡는다', () => {
    const emitting = Effect.make<number, never, never>(() => ({
      _tag: 'Emit',
      value: 1,
    }));
    const { exit, values } = collect(
      Stream.fromEffect(emitting).catchAll((error: unknown) =>
        Stream.of(
          Exit.isUnknownError(error) && error.defect instanceof Error
            ? error.defect.message
            : 'other'
        )
      )
    );

    expect(values).toEqual(['unexpected emit in fromEffect']);
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});

describe('fromEffect — 구독당 1회 실행과 남은 종료', () => {
  it('effect는 구독당 한 번만 실행한다 — 추가 Pull은 다시 돌리지 않는다', () => {
    const c = counted();
    const d = drive<number, never>();
    Stream.fromEffect(c.effect).run(makeRootEnv(), d.sink);

    d.pull();
    d.pull();
    d.pull();
    expect(c.runs()).toBe(1);
    expect(d.values).toEqual([1]);
    expect(d.exits.map(exit => exit._tag)).toEqual(['Success']);
  });

  it('값 배달을 관통한 throw 뒤 다음 Pull이 남은 Success를 낸다 — effect는 다시 돌지 않는다', () => {
    const c = counted();
    const pushBoom = new Error('push boom');
    let thrown = false;
    const r = recordSignals<number, never>(undefined, undefined, {
      onPush: () => {
        if (thrown) return;
        thrown = true;
        throw pushBoom;
      },
    });
    Stream.fromEffect(c.effect).run(makeRootEnv(), r.sink);

    expect(() => r.pull()).toThrow(pushBoom); // 관통 throw는 Pull 호출부가 받는다
    expect(r.log).toEqual(['Start', 'Push:1']);

    r.pull();
    expect(r.log).toEqual(['Start', 'Push:1', 'Terminate:Success']);
    expect(c.runs()).toBe(1);
  });

  it('값 배달 중 재진입 Pull은 종료를 앞당기지 않는다', () => {
    const r = recordSignals<number, never>(undefined, undefined, {
      onPush: (_value, talkback) => {
        talkback(TalkbackKind.Pull);
        r.log.push('after re-entrant pull');
      },
    });
    Stream.fromEffect(Effect.succeed(1)).run(makeRootEnv(), r.sink);

    r.pull();
    expect(r.log).toEqual([
      'Start',
      'Push:1',
      'after re-entrant pull',
      'Terminate:Success',
    ]);
  });

  it('값 배달 중 Cancel하면 종료를 보내지 않는다', () => {
    const r = recordSignals<number, never>(undefined, undefined, {
      onPush: (_value, talkback) => talkback(TalkbackKind.Cancel),
    });
    Stream.fromEffect(Effect.succeed(1)).run(makeRootEnv(), r.sink);

    r.pull();
    r.pull();
    expect(r.log).toEqual(['Start', 'Push:1']);
  });

  it('share 아래 형제가 data에서 던져도 다른 형제는 종료를 받는다', async () => {
    const captured = captureUnhandled();
    try {
      const shared = Stream.fromEffect(Effect.succeed(1)).share();
      const aBoom = new Error('sibling boom');
      const seenB: unknown[] = [];
      let aTalk: Callbag<void, number> | undefined;
      let bTalk: Callbag<void, number> | undefined;
      shared.toCallbag()(0, ((type: number, payload?: unknown) => {
        if (type === 0) {
          aTalk = payload as Callbag<void, number>;
          return;
        }
        if (type === 1) throw aBoom;
      }) as unknown as Callbag<number, unknown>);
      shared.toCallbag()(0, ((type: number, payload?: unknown) => {
        if (type === 0) {
          bTalk = payload as Callbag<void, number>;
        } else {
          seenB.push(type === 1 ? payload : 'end');
        }
      }) as unknown as Callbag<number, unknown>);

      expect(() => aTalk?.(1)).not.toThrow();
      bTalk?.(1);
      bTalk?.(1);
      await captured.flush();
      expect(seenB).toEqual([1, 'end']);
      expect(captured.errors).toEqual([aBoom]); // A는 Cancel 뒤 던졌다 — 닫힌 sink의 throw다
    } finally {
      captured.restore();
    }
  });

  it('scope를 보지 않는다 — 닫힌 scope로 run해도 Pull에 응한다', () => {
    const env = makeRootEnv();
    env.scope.close(Exit.success);
    const r = recordSignals<number, never>(undefined, undefined, {
      onStart: talkback => talkback(TalkbackKind.Pull),
    });
    Stream.fromEffect(Effect.succeed(3)).run(env, r.sink);

    expect(r.log).toEqual(['Start', 'Push:3', 'Terminate:Success']);
  });
});
