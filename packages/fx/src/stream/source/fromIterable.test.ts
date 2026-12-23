import { describe, expect, it } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import type { Scope } from '@/core/scope';
import { Stream } from '@/stream';
import { Subject } from '@/stream/subject';
import {
  callbagConsumer,
  captureUnhandled,
  collect,
  describeExit,
  drive,
  recordSignals,
} from '@/test-utils';

/** 0부터 무한히 세는 동기 iterable. */
function* naturals(): IterableIterator<number> {
  let i = 0;
  while (true) yield i++;
}

/**
 * k번째 next()에서 던지는 제너레이터. 제너레이터여야 한다 — 던진 뒤 completed가 되어
 * 다음 next()가 {done: true}를 주는 것이 Success 둔갑의 전건이다.
 */
function* throwAt(k: number): IterableIterator<number> {
  let i = 0;
  while (true) {
    if (i === k) throw new Error('iter boom');
    yield i++;
  }
}

/**
 * next()는 정상 반환하고 결과 읽기(value 게터)에서 던지는 iterator. 던진 라운드는 소비된 것으로 치고, after가
 * 'continue'면 이후 값을, 'done'이면 완료를 준다. 봉인을 next() 한 줄로 좁히면 새는 갈래의 증인이다.
 */
function getterThrowAt(
  k: number,
  after: 'continue' | 'done'
): IterableIterator<number> {
  let i = 0;
  let thrown = false;
  const iterator: IterableIterator<number> = {
    [Symbol.iterator]: () => iterator,
    next: (): IteratorResult<number> => {
      if (!thrown && i === k) {
        thrown = true;
        i++;
        return {
          done: false,
          get value(): number {
            throw new Error('getter boom');
          },
        };
      }
      if (thrown && after === 'done') {
        return { done: true, value: undefined };
      }
      return { done: false, value: i++ };
    },
  };
  return iterator;
}

/**
 * return() 호출을 세는 손수 짠 iterator. 제너레이터로는 이 축을 못 잡는다 — 던졌거나 완료된
 * 제너레이터의 return()은 no-op이라 호출 여부가 관측되지 않는다.
 * limit을 넘으면 done, throwAt에서 next()가 던지고, onReturn은 정리 중에 불린다.
 */
function tracked(
  options: {
    limit?: number;
    throwAt?: number;
    onReturn?: () => void;
  } = {}
) {
  let i = 0;
  let returnCalls = 0;
  const iterator: IterableIterator<number> = {
    [Symbol.iterator]: () => iterator,
    next: (): IteratorResult<number> => {
      if (i === options.throwAt) throw new Error('iter boom');
      if (options.limit !== undefined && i >= options.limit) {
        return { done: true, value: undefined };
      }
      return { done: false, value: i++ };
    },
    return: (): IteratorResult<number> => {
      returnCalls += 1;
      options.onReturn?.();
      return { done: true, value: undefined };
    },
  };
  return { iterator, returnCalls: () => returnCalls };
}

/** finalizer 등록 횟수를 세는 env — backstop이 달렸는지, 그리고 안 달렸는지의 증인. */
const spyEnv = () => {
  const inner = makeRootEnv();
  let finalizers = 0;
  const scope: Scope = {
    addFinalizer: finalizer => {
      finalizers += 1;
      inner.scope.addFinalizer(finalizer);
    },
    close: exit => inner.scope.close(exit),
    fork: () => inner.scope.fork(),
  };
  return { env: { ...inner, scope }, finalizers: () => finalizers };
};

describe('fromIterable — Pull 트램펄린 관통 throw', () => {
  it('(a) 하류 push throw가 관통해도 다음 Pull이 다시 구동된다(가드 latch 없음)', () => {
    let armed = true;
    const probe = drive<number, never>(() => {
      if (!armed) return;
      armed = false;
      throw new Error('boom');
    });
    Stream.fromIterable(naturals()).run(makeRootEnv(), probe.sink);

    expect(() => probe.pull()).toThrow('boom');
    probe.pull();
    probe.pull();

    // 가드가 latch되면 이후 Pull이 통째로 삼켜져 값도 종료도 오지 않는다(빈 배열 둘).
    expect(probe.values).toEqual([1, 2]);
    expect(probe.exits).toEqual([]);
  });

  it('(b) iterator next() throw는 Failure(UnknownError)로 끝나고 소스는 정지한다 — Success 둔갑 없음', () => {
    const probe = drive<number, never>();
    Stream.fromIterable(throwAt(2)).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.pull();
    probe.pull();
    probe.pull();

    expect(probe.values).toEqual([0, 1]);
    // 재개하면 완료된 제너레이터의 done이 실패 뒤에 Success를 더한다 — 종료는 Failure 하나다.
    expect(probe.exits.map(describeExit)).toEqual(['Failure:UE(iter boom)']);
  });

  it('(e) IteratorResult 게터가 던져도 그 라운드 값이 조용히 사라지지 않는다', () => {
    const probe = drive<number, never>();
    Stream.fromIterable(getterThrowAt(2, 'continue')).run(
      makeRootEnv(),
      probe.sink
    );

    probe.pull();
    probe.pull();
    probe.pull();
    probe.pull();
    probe.pull();

    // 봉인이 next() 한 줄로 좁으면 게터 throw가 새어 재개한 iterator가 [0, 1, 3, 4]를 준다.
    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits.map(describeExit)).toEqual(['Failure:UE(getter boom)']);
  });

  it('(f) IteratorResult 게터가 던진 뒤 완료를 주어도 Success 둔갑이 없다', () => {
    const probe = drive<number, never>();
    Stream.fromIterable(getterThrowAt(2, 'done')).run(
      makeRootEnv(),
      probe.sink
    );

    probe.pull();
    probe.pull();
    probe.pull();
    probe.pull();
    probe.pull();

    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits.map(describeExit)).toEqual(['Failure:UE(getter boom)']);
  });
});

describe('fromIterable — 공개 API 위의 같은 결함', () => {
  it('(c) share 구독자 하나가 data에서 던져도 남은 구독자는 계속 받는다', async () => {
    // toCallbag은 소비자 throw를 상류 취소 후 되던진다. 배달 중 스스로 떠난 구독자의 throw라 share
    // fan-out은 되던지지 않고 보고한다 — 공유 상류(fromIterable의 Pull 루프)도 A의 Pull도 그것을 보지 않는다.
    const shared = Stream.fromIterable(naturals()).share();

    const consumerA = callbagConsumer<number>();
    const consumerB = callbagConsumer<number>({
      throwOn: 1,
      message: 'consumer boom',
    });
    shared.toCallbag()(0, consumerA.consumer);
    shared.toCallbag()(0, consumerB.consumer);

    const captured = captureUnhandled();
    try {
      for (let i = 0; i < 3; i += 1) {
        expect(() => consumerA.pull()).not.toThrow();
      }

      // 상류가 latch되면 A는 첫 값 하나만 받고 값도 종료도 없이 영구 무응답이 된다.
      expect(consumerA.datas).toEqual([0, 1, 2]);
      expect(consumerA.ends).toEqual([]);
      await captured.flush();
      // B는 첫 라운드에서 떠났다 — 보고는 정확히 1건이다.
      expect(captured.errors).toEqual([new Error('consumer boom')]);
    } finally {
      captured.restore();
    }
  });

  it('(d) toCallbag 직결에서 next() throw 뒤 거짓 정상종료가 오지 않는다', () => {
    const consumer = callbagConsumer<number>();
    Stream.fromIterable(throwAt(2)).toCallbag()(0, consumer.consumer);

    for (let i = 0; i < 5; i += 1) {
      consumer.pull();
    }

    expect(consumer.datas).toEqual([0, 1]);
    // 소스가 재개하면 소비자는 이 실패 뒤에 '정상 완료'를 받는다.
    expect(consumer.ends).toEqual([{ error: new Error('iter boom') }]);
  });
});

describe('fromIterable — iterator 정리(return)', () => {
  it('(g) cancel이 iterator.return()을 한 번 부른다', () => {
    const t = tracked();
    const probe = drive<number, never>();
    Stream.fromIterable(t.iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.cancel();

    expect(t.returnCalls()).toBe(1);
    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits).toEqual([]); // 떠난 소비자에게 역전송 없음
  });

  it('(h) 제너레이터의 finally가 cancel에서 실제로 돈다', () => {
    const log: string[] = [];
    function* logging(): IterableIterator<number> {
      try {
        let i = 0;
        while (true) yield i++;
      } finally {
        log.push('cleanup');
      }
    }
    const probe = drive<number, never>();
    Stream.fromIterable(logging()).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    expect(log).toEqual([]);
    probe.cancel();

    expect(log).toEqual(['cleanup']);
    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits).toEqual([]);
  });

  it('(i) 정리가 던져도 cancel은 던지지 않고 그 throw는 보고된다', async () => {
    // 전파하면 Cancel을 보낸 하류의 teardown(operator cleanup·scope close)이 통째로 멈춘다.
    const cleanupBoom = new Error('cleanup boom');
    const t = tracked({
      onReturn: () => {
        throw cleanupBoom;
      },
    });
    const probe = drive<number, never>();
    Stream.fromIterable(t.iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();

    const captured = captureUnhandled();
    try {
      expect(() => probe.cancel()).not.toThrow();
      expect(t.returnCalls()).toBe(1);
      expect(probe.values).toEqual([0, 1]);
      expect(probe.exits).toEqual([]);
      // Cancel에는 보낼 신호가 없다 — 정리 실패는 삼키지 않고 훅으로 간다.
      await captured.flush();
      expect(captured.errors).toEqual([cleanupBoom]);
    } finally {
      captured.restore();
    }
  });

  it('(j) 정리 중 재진입 Pull은 떠난 소비자에게 값을 배달하지 않는다', () => {
    // 정지 플래그를 return() 뒤로 미루면 이 Pull이 통과해 값이 하나 더 나간다.
    const probe = drive<number, never>();
    const t = tracked({ onReturn: () => probe.pull() });
    Stream.fromIterable(t.iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.cancel();

    expect(t.returnCalls()).toBe(1);
    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits).toEqual([]);
  });

  it('(k) iterator가 던진 뒤에는 return()을 부르지 않는다', () => {
    // 던진 자원을 한 번 더 만지지 마라 — ECMAScript도 next() throw에 IteratorClose를 하지 않는다.
    // 봉인 catch에 정리를 더하는 변이의 유일한 증인이다.
    const t = tracked({ throwAt: 2 });
    const probe = drive<number, never>();
    Stream.fromIterable(t.iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.pull();
    probe.pull();

    expect(t.returnCalls()).toBe(0);
    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits.map(describeExit)).toEqual(['Failure:UE(iter boom)']);
  });

  it('(l) 정상 완료에서도 return()을 부르지 않는다', () => {
    // iterator가 스스로 끝났으니 해제할 것이 없다 — for...of도 자연 소진에서 IteratorClose를 안 한다.
    const t = tracked({ limit: 2 });
    const probe = drive<number, never>();
    Stream.fromIterable(t.iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.pull();

    expect(t.returnCalls()).toBe(0);
    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits).toHaveLength(1);
    expect(Exit.isSuccess(probe.exits[0])).toBe(true);
  });

  it('(m) talkback Cancel 없이 scope만 닫혀도 정리하고 서빙을 멈춘다(backstop)', () => {
    const env = makeRootEnv();
    const t = tracked();
    const probe = drive<number, never>();
    Stream.fromIterable(t.iterator).run(env, probe.sink);

    probe.pull();
    probe.pull();
    env.scope.close(Exit.interrupt);
    probe.pull();
    probe.pull();

    expect(t.returnCalls()).toBe(1);
    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits).toEqual([]);
  });

  it('(n) return이 없는 iterator에는 backstop을 달지 않는다', () => {
    // 배열 iterator에는 return이 없다. of·from·merge·concat의 바닥이라 무조건 등록하면
    // lazy child scope를 헛되이 실체화한다.
    const arrayEnv = spyEnv();
    const arrayProbe = drive<number, never>();
    Stream.fromIterable([0, 1]).run(arrayEnv.env, arrayProbe.sink);
    expect(arrayEnv.finalizers()).toBe(0);

    const genEnv = spyEnv();
    const genProbe = drive<number, never>();
    Stream.fromIterable(naturals()).run(genEnv.env, genProbe.sink);
    expect(genEnv.finalizers()).toBe(1);

    arrayProbe.pull();
    expect(() => arrayProbe.cancel()).not.toThrow();
    expect(arrayProbe.values).toEqual([0]);
  });

  it('(o) 완주 뒤 터미널이 scope를 닫아도 return()을 부르지 않는다(backstop의 completed 항)', () => {
    // (l)은 talkback만 손으로 굴려 scope를 끝내 닫지 않으므로 backstop이 사는 경로를 지나지 않는다.
    // 실터미널은 종료 통지보다 env.scope.close를 먼저 부르므로 자연 소진도 backstop을 발화시킨다.
    const t = tracked({ limit: 3 });
    const values: number[] = [];
    let exit: Exit<void, UnknownError> | undefined;
    Stream.fromIterable(t.iterator).subscribe({
      next: value => values.push(value),
      terminate: e => {
        exit = e;
      },
    });

    expect(values).toEqual([0, 1, 2]);
    expect(exit && Exit.isSuccess(exit)).toBe(true);
    // completed 항이 빠지면 끝난 iterator를 backstop이 한 번 더 정리한다.
    expect(t.returnCalls()).toBe(0);
  });

  it('(p) 취소로 정리한 뒤 터미널이 scope를 닫아도 return()은 한 번뿐이다(backstop의 closed 항)', () => {
    // take는 상류를 Cancel한 뒤 종료를 보내고 터미널이 그 종료에서 scope를 닫는다 — cancel 분기가 한 번,
    // backstop이 또 한 번. (g)는 raw env + 수동 talkback이라 두 번째 호출을 못 본다.
    const t = tracked();
    const { exit, values } = collect(Stream.fromIterable(t.iterator).take(3));

    expect(values).toEqual([0, 1, 2]);
    expect(exit).toBe(Exit.success);
    expect(t.returnCalls()).toBe(1);
  });
});

/** 종료만 적는 구독 — 종료가 정확히 한 번인지 본다. */
const exitsOf = <A, E>(stream: Stream<A, E, never>) => {
  const exits: string[] = [];
  stream.subscribe({ terminate: exit => exits.push(describeExit(exit)) });
  return exits;
};

/** 모든 마이크로태스크 + 한 매크로태스크를 비운다. */
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('fromIterable — next() 실행 중 도착한 정지', () => {
  it('(q) next() 실행 중 도착한 Cancel은 그 값을 배달하지 않고 제너레이터 finally를 돌린다', async () => {
    let finallyRan = false;
    let cancelInside: () => void = () => {};
    function* g(): IterableIterator<number> {
      try {
        yield 1;
        cancelInside();
        yield 2;
        yield 3;
      } finally {
        finallyRan = true;
      }
    }
    const probe = drive<number, never>();
    cancelInside = () => probe.cancel();
    const captured = captureUnhandled();
    try {
      Stream.fromIterable(g()).run(makeRootEnv(), probe.sink);
      probe.pull();
      probe.pull();

      // 실행 중 제너레이터의 return()은 거부된다 — 그 자리에서 부르면 finally가 사라지고 값이 새어 나간다.
      expect(probe.values).toEqual([1]);
      expect(finallyRan).toBe(true);
      expect(probe.exits).toEqual([]);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });

  it('(r) 본문이 dispose를 불러도 제너레이터 finally가 돈다', async () => {
    let finallyRan = false;
    const values: number[] = [];
    const exits: string[] = [];
    let dispose: () => void = () => {};
    function* g3(): IterableIterator<number> {
      try {
        yield 1;
        dispose();
        yield 2;
        yield 3;
      } finally {
        finallyRan = true;
      }
    }
    dispose = Stream.sleep(1)
      .flatMap(() => Stream.fromIterable(g3()))
      .subscribe({
        next: value => values.push(value),
        terminate: exit => exits.push(describeExit(exit)),
      });

    await new Promise<void>(resolve => setTimeout(resolve, 10));

    expect(values).toEqual([1]);
    expect(exits).toEqual([]);
    expect(finallyRan).toBe(true);
  });

  it('(s) 본문이 takeUntil notifier를 밀어도 제너레이터 finally가 돈다', () => {
    let finallyRan = false;
    const stop = Subject.make<string>();
    function* g(): IterableIterator<number> {
      try {
        yield 1;
        stop.push('x');
        yield 2;
      } finally {
        finallyRan = true;
      }
    }
    const values: number[] = [];
    const exits: string[] = [];
    Stream.fromIterable(g())
      .takeUntil(stop.asStream())
      .subscribe({
        next: value => values.push(value),
        terminate: exit => exits.push(describeExit(exit)),
      });

    expect(values).toEqual([1]);
    expect(exits).toEqual(['Success']);
    expect(finallyRan).toBe(true);
  });

  it('(t) Cancel 뒤 iterator가 던진 오류는 버린다', async () => {
    let cancelInside: () => void = () => {};
    function* g(): IterableIterator<number> {
      yield 1;
      cancelInside();
      throw new Error('late');
    }
    const probe = drive<number, never>();
    cancelInside = () => probe.cancel();
    const captured = captureUnhandled();
    try {
      Stream.fromIterable(g()).run(makeRootEnv(), probe.sink);
      probe.pull();

      // 정지 뒤 iterator throw는 취소의 귀결이다 — 전파하면 Cancel을 부른 쪽 Pull이 남의 오류를 받는다.
      expect(() => probe.pull()).not.toThrow();
      expect(probe.values).toEqual([1]);
      expect(probe.exits).toEqual([]);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });
});

describe('fromIterable — 입력 판별', () => {
  it('(u) 문자열 원시값을 받는다', () => {
    const { values, exit } = collect(Stream.fromIterable('abc'));

    expect(values).toEqual(['a', 'b', 'c']);
    expect(describeExit(exit)).toBe('Success');
  });

  it('(v) 두 프로토콜을 다 가진 값은 동기 쪽을 쓴다 — E=never 스트림이 UnknownError로 끝나지 않는다', () => {
    const dual: Iterable<string> & AsyncIterable<string> = {
      *[Symbol.iterator]() {
        yield 'sync';
      },
      async *[Symbol.asyncIterator]() {
        throw new Error('async-side-boom');
      },
    };

    // 비동기 쪽으로 가면 collect가 던지거나 Failure(UE(async-side-boom))가 E=never 스트림에 실린다.
    const { values, exit } = collect(Stream.fromIterable(dual));

    expect(values).toEqual(['sync']);
    expect(describeExit(exit)).toBe('Success');
  });

  it('(w) Symbol.asyncIterator가 함수가 아니면 동기 Iterable로 본다', () => {
    const value = {
      [Symbol.asyncIterator]: undefined,
      *[Symbol.iterator]() {
        yield 1;
      },
    };

    const { values, exit } = collect(Stream.fromIterable(value));

    expect(values).toEqual([1]);
    expect(describeExit(exit)).toBe('Success');
  });

  it('(x) Iterable도 AsyncIterable도 아니면 생성 시점에 TypeError다', () => {
    expect(() => Stream.fromIterable(42 as unknown as number[])).toThrow(
      new TypeError(
        'Stream.fromIterable: the input must be an Iterable or AsyncIterable'
      )
    );
  });

  it('(y) 접근자 throw는 Failure(UnknownError) 1회다 — 어느 프레임에서든 같고 하류 catchAll이 잡는다', async () => {
    const bad: Iterable<number> = {
      [Symbol.iterator]() {
        throw new Error('iter-acc');
      },
    };
    const subject = Subject.make<number>();

    const direct = collect(Stream.fromIterable(bad));
    const viaSleep = exitsOf(
      Stream.sleep(1).flatMap(() => Stream.fromIterable(bad))
    );
    const viaSubject = exitsOf(
      subject.asStream().flatMap(() => Stream.fromIterable(bad))
    );
    const viaCatch = exitsOf(
      Stream.fail('e').catchAll(() => Stream.fromIterable(bad))
    );
    const sourceThenCatch = collect(
      Stream.fromIterable(bad).catchAll(() => Stream.of(-1))
    );

    expect(() => subject.push(1)).not.toThrow();
    await new Promise<void>(resolve => setTimeout(resolve, 20));

    expect(describeExit(direct.exit)).toBe('Failure:UE(iter-acc)');
    expect(viaSleep).toEqual(['Failure:UE(iter-acc)']);
    expect(viaSubject).toEqual(['Failure:UE(iter-acc)']);
    expect(viaCatch).toEqual(['Failure:UE(iter-acc)']);
    expect(sourceThenCatch.values).toEqual([-1]);
    expect(sourceThenCatch.exit).toBe(Exit.success);
  });

  it('(z) 닫힌 scope로 run하면 제너레이터 본문을 실행하지 않고 Start만 온다', async () => {
    const bodyLog: string[] = [];
    function* g(): IterableIterator<number> {
      bodyLog.push('body');
      yield 1;
    }
    const env = makeRootEnv();
    env.scope.close(Exit.success);
    const probe = recordSignals<number>();
    Stream.fromIterable(g()).run(env, probe.sink);

    probe.pull();
    probe.pull();
    await tick();

    expect(probe.log).toEqual(['Start']);
    expect(bodyLog).toEqual([]);
  });
});

// 타입 전용(미실행) — fromIterable은 Iterable 오버로드를 먼저 골라 이중 프로토콜 값도 E=never로 타입한다.
// 런타임이 동기 쪽을 먼저 보므로 이 타입은 건전하다. from은 AsyncIterable 오버로드가 먼저라 보수적이다.
function _iterableOverloadWitnesses(
  dual: Iterable<number> & AsyncIterable<number>,
  iterable: Iterable<number>
) {
  const half = {
    [Symbol.asyncIterator]: undefined,
    *[Symbol.iterator]() {
      yield 1;
    },
  };
  const syncFirst: Stream<number, never, never> = Stream.fromIterable(dual);
  const wide: Stream<number, UnknownError, never> = Stream.from(dual);
  // @ts-expect-error from의 이중 프로토콜 값은 타입이 UnknownError다(런타임은 동기 쪽이라 never)
  const narrow: Stream<number, never, never> = Stream.from(dual);
  const halfSync: Stream<number, never, never> = Stream.fromIterable(half);
  const text: Stream<string, never, never> = Stream.fromIterable('abc');
  const array: Stream<number, never, never> = Stream.fromIterable([1, 2]);
  const plain: Stream<number, never, never> = Stream.fromIterable(iterable);
  void [syncFirst, wide, narrow, halfSync, text, array, plain];
}
void _iterableOverloadWitnesses;
