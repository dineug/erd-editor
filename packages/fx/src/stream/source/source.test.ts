import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { push, start } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import type { ObservableLike } from '@/stream/source/observable';
import { captureUnhandled, collect } from '@/test-utils';

describe('소스 팩토리', () => {
  it('of/fromIterable은 값을 순서대로 emit하고 Success로 완료한다', () => {
    const { exit, values } = collect(Stream.of(1, 2, 3));
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);

    const r = collect(Stream.fromIterable(['a', 'b']));
    expect(r.values).toEqual(['a', 'b']);
  });

  it('of()는 값 없이 즉시 Success(empty 대체)', () => {
    const { exit, values } = collect(Stream.of<number>());
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('fail는 Failure(Fail)로 종료', () => {
    const { exit, values } = collect(Stream.fail('boom'));
    expect(values).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.error).toBe('boom');
    }
  });

  it('큰 iterable도 트램펄린으로 스택 안전하게 처리', () => {
    const n = 100_000;
    const { exit, values } = collect(
      Stream.fromIterable({
        *[Symbol.iterator]() {
          for (let i = 0; i < n; i++) yield i;
        },
      })
    );
    expect(values).toHaveLength(n);
    expect(values[0]).toBe(0);
    expect(values[n - 1]).toBe(n - 1);
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});

describe('정지 뒤 생산자 오류 — 그 프로토콜의 오류 채널이면 버리고 채널 밖 throw면 보고한다', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => {
    captured.restore();
  });

  it('fromObservable: 하류가 끊은 뒤 같은 subscribe 안의 error 신호는 버리고 subscribe의 throw는 보고한다', async () => {
    const lateSignal = new Error('late-signal');
    const lateThrow = new Error('late-throw');
    const src: ObservableLike<number> = {
      subscribe(observer) {
        observer.next?.(1);
        observer.error?.(lateSignal);
        throw lateThrow;
      },
    };

    const { exit, values } = collect(Stream.fromObservable(src).take(1));

    expect(values).toEqual([1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    await captured.flush();
    expect(captured.errors).toEqual([lateThrow]);
  });

  it('fromCallbag: 하류가 끊은 뒤 같은 greet 안의 end(2, 오류)는 버리고 greet의 throw는 보고한다', async () => {
    const lateSignal = new Error('late-signal');
    const lateThrow = new Error('late-throw');
    const talkback: number[] = [];
    const src = ((type: number, data?: unknown) => {
      if (type !== 0) return;
      const sink = data as (t: number, d?: unknown) => void;
      sink(0, (t: number) => talkback.push(t));
      sink(1, 1);
      sink(2, lateSignal);
      throw lateThrow;
    }) as unknown as Callbag<unknown, number>;

    const { exit, values } = collect(Stream.fromCallbag(src).take(1));

    expect(values).toEqual([1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(talkback.at(-1)).toBe(2);
    await captured.flush();
    expect(captured.errors).toEqual([lateThrow]);
  });

  it('Stream.make: 하류가 끊은 뒤 run의 throw는 보고한다 — 외래 subscribe·greet가 같은 자리다', async () => {
    const lateThrow = new Error('late-throw');
    const src = Stream.make<number, never, never>((_env, sink) => {
      sink(start(() => {}));
      sink(push(1));
      throw lateThrow;
    });

    const { exit, values } = collect(src.take(1));

    expect(values).toEqual([1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    await captured.flush();
    expect(captured.errors).toEqual([lateThrow]);
  });
});
