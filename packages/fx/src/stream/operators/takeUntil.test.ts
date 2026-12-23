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
import { Stream } from '@/stream';
import type { Callbag } from '@/stream/source/callbag';
import { Subject } from '@/stream/subject';
import { captureUnhandled, collect, drive, observe } from '@/test-utils';

describe('takeUntil operator (notifier 기반)', () => {
  it('notifier가 값을 내지 않으면 source가 그대로 끝까지 흐른다(passthrough)', () => {
    const { exit, values } = collect(
      Stream.of(1, 2, 3).takeUntil(Stream.of<number>())
    );
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('Cold 규칙 1: 재구독해도 동일하게 흐른다', () => {
    const s = Stream.of(1, 2, 3).takeUntil(Stream.of<number>());
    expect(collect(s).values).toEqual([1, 2, 3]);
    expect(collect(s).values).toEqual([1, 2, 3]);
  });

  describe('비동기(fake timer)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('notifier가 emit할 때까지 흘리고, emit하면 source를 취소하고 Success로 끝난다', async () => {
      const r = observe(Stream.interval(50).takeUntil(Stream.interval(120)));
      await vi.advanceTimersByTimeAsync(130); // 50→0, 100→1, 120→notifier emit
      expect(r.values).toEqual([0, 1]);
      expect(r.exit && Exit.isSuccess(r.exit)).toBe(true);
      expect(vi.getTimerCount()).toBe(0); // 양쪽 타이머 정리
    });

    it('notifier가 즉시 emit하면 source는 한 번도 emit하지 않고 끝난다', () => {
      const r = observe(Stream.interval(100).takeUntil(Stream.of(0)));
      // notifier of(0)이 구독 즉시(동기) 첫 값을 내므로 interval은 발화 전 취소된다.
      expect(r.values).toEqual([]);
      expect(r.exit && Exit.isSuccess(r.exit)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('notifier 실패(Failure)를 그대로 전파하고 source를 취소한다', () => {
      const r = observe(Stream.interval(100).takeUntil(Stream.fail('boom')));
      expect(r.values).toEqual([]);
      expect(r.exit && Exit.isFailure(r.exit)).toBe(true);
      if (r.exit && Exit.isFailure(r.exit)) {
        expect(r.exit.error).toBe('boom');
      }
      expect(vi.getTimerCount()).toBe(0);
    });

    it('source가 먼저 Success로 끝나면 그 Exit를 전달하고 살아 있는 notifier를 취소한다', () => {
      // 닫히지 않는 root env로 구동한다 — subscribe면 root scope 종료가 notifier 타이머를 대신 치운다.
      const d = drive<number, never>();
      Stream.of(1, 2)
        .takeUntil(Stream.interval(1000))
        .run(makeRootEnv(), d.sink);
      for (let i = 0; i < 3; i += 1) d.pull();
      expect(d.values).toEqual([1, 2]);
      expect(d.exits).toEqual([Exit.success]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('source가 먼저 Failure로 끝나면 그 Exit를 전달하고 살아 있는 notifier를 취소한다', () => {
      const d = drive<never, string>();
      Stream.fail('boom')
        .takeUntil(Stream.interval(1000))
        .run(makeRootEnv(), d.sink);
      d.pull();
      expect(d.exits).toEqual([Exit.fail('boom')]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('하류 dispose는 source와 notifier 타이머를 모두 정리하고 종료를 역통지하지 않는다', async () => {
      const r = observe(Stream.interval(50).takeUntil(Stream.interval(1000)));
      await vi.advanceTimersByTimeAsync(110); // 0, 1 emit, notifier 아직
      expect(r.values).toEqual([0, 1]);
      expect(r.exit).toBeUndefined(); // 아직 진행 중
      r.dispose(); // 하류 취소 → 양쪽 정리
      expect(vi.getTimerCount()).toBe(0);
      expect(r.exit).toBeUndefined(); // 역통지 없음
    });

    it('notifier 타이머 프레임에서 난 하류 종료 배달 throw는 notifier의 닫힌 이음매까지 되돌아가 거기서 한 번 보고된다', async () => {
      const captured = captureUnhandled();
      try {
        const endBoom = new Error('end boom');
        const ends: unknown[] = [];
        const consumer = ((type: number, payload?: unknown) => {
          if (type === 0) {
            (payload as Callbag<void, number>)(1);
          } else if (type === 2) {
            ends.push(payload);
            throw endBoom;
          }
        }) as unknown as Callbag<number, unknown>;
        // notifier 배달에서 연산자를 빠져나와 sleep 이음매로 돌아간 throw를 기록한다 — 보고 자리를 가른다.
        const escaped: unknown[] = [];
        const notifier = Stream.make<void, never, never>((env, sink) =>
          Stream.sleep(100).run(env, signal => {
            try {
              sink(signal);
            } catch (error) {
              escaped.push(error);
              throw error;
            }
          })
        );
        Subject.make<number>().asStream().takeUntil(notifier).toCallbag()(
          0,
          consumer
        );

        expect(() => vi.advanceTimersByTime(100)).not.toThrow();
        expect(ends).toEqual([undefined]);
        expect(escaped).toEqual([endBoom]);
        await captured.flush();
        expect(captured.errors).toEqual([endBoom]);
      } finally {
        captured.restore();
      }
    });
  });
});
