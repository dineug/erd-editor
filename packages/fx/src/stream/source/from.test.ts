import { describe, expect, it } from 'vite-plus/test';

import type { UnknownError } from '@/core/exit';
import { Exit, Signal, Stream, Subject } from '@/index';
import {
  type ObservableObserver,
  observableSymbol,
} from '@/stream/source/observable';
import { collect } from '@/test-utils';

describe('from — 입력 종류별 디스패치', () => {
  it('Iterable(배열) → fromIterable (Stream<A, never, never>)', () => {
    const { exit, values } = collect(Stream.from([1, 2, 3]));
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('Iterable(문자열) → 문자 단위', () => {
    expect(collect(Stream.from('abc')).values).toEqual(['a', 'b', 'c']);
  });

  it('Iterable(generator/Set) → fromIterable', () => {
    function* g() {
      yield 1;
      yield 2;
    }
    expect(collect(Stream.from(g())).values).toEqual([1, 2]);
    expect(collect(Stream.from(new Set([1, 2, 2, 3]))).values).toEqual([
      1, 2, 3,
    ]);
  });

  it('AsyncIterable → fromAsyncIterable', async () => {
    async function* g() {
      yield 1;
      yield 2;
      yield 3;
    }
    const out: number[] = [];
    for await (const x of Stream.from(g()).toAsyncIterable()) {
      out.push(x);
    }
    expect(out).toEqual([1, 2, 3]);
  });

  it('Promise(resolve) → fromPromise', async () => {
    const out: number[] = [];
    for await (const x of Stream.from(Promise.resolve(42)).toAsyncIterable()) {
      out.push(x);
    }
    expect(out).toEqual([42]);
  });

  it('Promise(reject) → Failure(for await throw)', async () => {
    const run = async () => {
      for await (const _x of Stream.from(
        Promise.reject('boom')
      ).toAsyncIterable()) {
        /* 도달 안 함 */
      }
    };
    await expect(run()).rejects.toBe('boom');
  });

  it('Observable(.subscribe) → fromObservable', () => {
    const obs = {
      subscribe(observer: ObservableObserver<number>) {
        observer.next?.(1);
        observer.next?.(2);
        observer.complete?.();
        return () => {};
      },
    };
    expect(collect(Stream.from(obs)).values).toEqual([1, 2]);
  });

  it('Symbol.observable interop → fromObservable', () => {
    const inner = {
      subscribe(observer: ObservableObserver<number>) {
        observer.next?.(7);
        observer.complete?.();
        return () => {};
      },
    };
    // impl과 동일한 interop 키(observableSymbol())로 노출 — 환경의 Symbol.observable 유무와 무관하게 추종.
    const wrapper = {
      subscribe(_observer: ObservableObserver<number>): () => void {
        throw new Error('interop이 우선이라 .subscribe는 호출되면 안 된다');
      },
      [observableSymbol()]() {
        return inner;
      },
    };
    expect(collect(Stream.from(wrapper)).values).toEqual([7]); // interop의 inner(7) 사용
  });

  it('우선순위 — .subscribe와 .then 둘 다면 Observable 우선', () => {
    const both = {
      subscribe(observer: ObservableObserver<number>) {
        observer.next?.(1);
        observer.complete?.();
        return () => {};
      },
      then() {
        throw new Error('Promise 분기로 가면 안 된다');
      },
    };
    expect(collect(Stream.from(both)).values).toEqual([1]);
  });

  it('우선순위 — then과 Symbol.iterator를 둘 다 가진 값은 Promise 쪽이다', async () => {
    const both = {
      then: (resolve: (value: number) => void) => resolve(9),
      *[Symbol.iterator]() {
        yield 1;
      },
    };
    const out: number[] = [];
    for await (const x of Stream.from(both).toAsyncIterable()) {
      out.push(x);
    }
    expect(out).toEqual([9]);
  });

  it('지원하지 않는 입력 → TypeError', () => {
    // @ts-expect-error 숫자는 지원 입력이 아니다
    expect(() => Stream.from(42)).toThrow(TypeError);
    // @ts-expect-error null은 지원 입력이 아니다
    expect(() => Stream.from(null)).toThrow(TypeError);
    // @ts-expect-error undefined는 지원 입력이 아니다
    expect(() => Stream.from(undefined)).toThrow(TypeError);
  });

  it('fx Stream은 그대로 돌려준다 — 값과 Success가 온다', () => {
    const s = Stream.of(1, 2);

    expect(Stream.from(s)).toBe(s);
    const { values, exit } = collect(Stream.from(s));
    expect(values).toEqual([1, 2]);
    expect(exit).toEqual(Exit.success);
  });

  it('fx Stream의 타입드 Failure는 UnknownError로 바뀌지 않고 그대로 온다', () => {
    const { exit } = collect(Stream.from(Stream.fail('e')));

    expect(exit).toEqual(Exit.fail('e'));
  });

  it('Subject는 그 인스턴스라 terminate가 구독자에게 전달된다', () => {
    const subject = Subject.make<number, string>();
    const seen: number[] = [];
    let exit: Exit<void, string | UnknownError> | undefined;

    const stream = Stream.from(subject);
    stream.subscribe({
      next: value => seen.push(value),
      terminate: e => {
        exit = e;
      },
    });
    subject.push(1);
    subject.terminate(Exit.fail('x'));

    expect(stream).toBe(subject);
    expect(seen).toEqual([1]);
    expect(exit).toEqual(Exit.fail('x'));
  });

  it('Signal은 현재값과 갱신을 내고 오류 채널은 never로 남는다', () => {
    const signal = Signal.make(0);
    const seen: number[] = [];

    const stream: Stream<number, never, never> = Stream.from(signal);
    stream.subscribe({ next: value => seen.push(value) });
    signal.set(1);

    expect(seen).toEqual([0, 1]);
  });

  it('타입 — Own 분기는 E와 R을 보존한다', () => {
    const typed: Stream<never, 'e', never> = Stream.from(
      Stream.fail('e' as const)
    );
    const needs = Stream.make<number, never, { readonly cfg: 1 }>(() => {});
    const kept: Stream<number, never, { readonly cfg: 1 }> = Stream.from(needs);

    expect(kept).toBe(needs);
    expect(collect(typed).exit).toEqual(Exit.fail('e'));
  });

  it('asyncIterator가 undefined인 Iterable은 동기로 흐른다 — E=never 스트림이 Failure를 내지 않는다', () => {
    const syncOnly = {
      [Symbol.asyncIterator]: undefined,
      *[Symbol.iterator]() {
        yield 1;
        yield 2;
      },
    };

    const { values, exit } = collect(Stream.from(syncOnly));

    expect(values).toEqual([1, 2]);
    expect(exit).toEqual(Exit.success);
  });

  it('두 프로토콜을 다 가진 입력은 동기 쪽을 쓴다 — 타입은 UnknownError로 보수적이다', () => {
    const dual = {
      async *[Symbol.asyncIterator]() {
        yield 10;
      },
      *[Symbol.iterator]() {
        yield 1;
        yield 2;
      },
    };

    const typed: Stream<number, UnknownError, never> = Stream.from(dual);
    const { values, exit } = collect(typed);

    expect(values).toEqual([1, 2]);
    expect(exit).toEqual(Exit.success);
  });
});
