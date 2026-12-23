import { describe, expect, it, vi } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import {
  captureUnhandled,
  collect,
  pullCounter,
  throwingDrive,
} from '@/test-utils';

describe('concat 소스', () => {
  it('여러 소스를 순차로 이어붙인다', () => {
    const { exit, values } = collect(
      Stream.concat(Stream.of(1, 2), Stream.of(3, 4), Stream.of(5))
    );
    expect(values).toEqual([1, 2, 3, 4, 5]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('값 채널은 입력들의 union이다', () => {
    const { values } = collect(
      Stream.concat(Stream.of(1, 2), Stream.of('a', 'b'))
    );
    expect(values).toEqual([1, 2, 'a', 'b']); // (number | string)[]
  });

  it('인자가 없으면 즉시 Success로 끝난다', () => {
    const { exit, values } = collect(Stream.concat());
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('단일 소스는 그대로 흘린다', () => {
    expect(collect(Stream.concat(Stream.of(1, 2, 3))).values).toEqual([
      1, 2, 3,
    ]);
  });

  it('앞 소스가 실패하면 거기서 멈추고 뒤 소스는 시작하지 않는다', () => {
    const started = vi.fn();
    const tracked = Stream.make<number, never, never>((_env, _sink) => {
      started();
    });
    const { exit, values } = collect(
      Stream.concat(Stream.of(1), Stream.fail('boom'), tracked)
    );
    expect(values).toEqual([1]); // fail 직전까지만
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.error).toBe('boom');
    }
    expect(started).not.toHaveBeenCalled(); // 뒤 소스 미시작
  });

  it('Cold 규칙 1: 재구독해도 결과가 동일하다', () => {
    const s = Stream.concat(Stream.of(1, 2), Stream.of(3));
    expect(collect(s).values).toEqual([1, 2, 3]);
    expect(collect(s).values).toEqual([1, 2, 3]);
  });

  // 각 스테이지(= concatMap inner = scope 경계)의 finalizer가 다음 스테이지 시작 전에 해제된다.
  it('각 스테이지의 finalizer가 다음 스테이지 시작 전에 해제된다(마커 순서)', () => {
    const order: string[] = [];
    const stage = (label: string, value: number) =>
      Stream.gen(function* () {
        yield* Effect.addFinalizer(() => order.push(`${label}-finalizer`));
        yield* Stream.emit(value);
        order.push(`${label}-value`);
      });

    const { values } = collect(Stream.concat(stage('s1', 1), stage('s2', 2)));
    expect(values).toEqual([1, 2]);
    // concurrency=1 → s1이 완전히 끝나(finalizer 해제) 그 다음 s2가 시작·값을 낸다.
    expect(order).toEqual([
      's1-value', // s1이 값 emit 후 done
      's1-finalizer', // s1 스테이지 scope close → finalizer 해제
      's2-value', // 그 다음에야 s2 시작
      's2-finalizer',
    ]);
  });
});

describe('concat — 관통 throw 뒤 자가구동 재개', () => {
  it('앞 소스의 배달이 던져도 다음 하류 Pull이 나머지와 뒤 소스를 잇는다', () => {
    const head = pullCounter(2);
    const d = throwingDrive<number, never>(1);
    Stream.concat(head.stream, Stream.of(10)).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['sink boom']);
    d.pull();
    expect(d.values).toEqual([0, 1, 10]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual(['sink boom']);
  });

  it('앞 소스의 첫 Pull이 던져도 다음 하류 Pull이 그 소스와 뒤 소스를 잇는다', () => {
    const head = pullCounter(2, { failFirstPull: true });
    const d = throwingDrive<number, never>(0);
    Stream.concat(head.stream, Stream.of(10)).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    d.pull();
    expect(d.values).toEqual([0, 1, 10]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(head.pulls()).toBe(4); // 무-throw 기준선 3 + 던진 Pull 1
    expect(d.thrown).toEqual(['pull boom']);
  });
});

describe('concat — 다음 멤버의 시동 실패', () => {
  it('다음 멤버가 앞 멤버의 종료 프레임에서 Start 전에 던지면 Failure(UnknownError) 1회로 끝난다', async () => {
    vi.useFakeTimers();
    const captured = captureUnhandled();
    try {
      const values: unknown[] = [];
      const exits: Array<Exit<void, unknown>> = [];
      Stream.concat(
        Stream.sleep(5),
        Stream.make<number, never, never>(() => {
          throw new Error('next-member-boom');
        })
      ).subscribe({
        next: value => values.push(value),
        terminate: exit => exits.push(exit),
      });

      // 다음 멤버는 앞 멤버 이음매의 종료 배달 안에서 run된다 — 그 프레임에는 받을 호출부가 없다.
      vi.advanceTimersByTime(5);
      expect(values).toEqual([undefined]);
      expect(exits).toHaveLength(1);
      const exit = exits[0];
      expect(
        Exit.isFailure(exit) &&
          Exit.isUnknownError(exit.error) &&
          exit.error.defect
      ).toEqual(new Error('next-member-boom'));
      expect(vi.getTimerCount()).toBe(0);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
      vi.useRealTimers();
    }
  });
});
