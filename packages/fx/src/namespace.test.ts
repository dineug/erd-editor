import { describe, expect, it } from 'vite-plus/test';

import {
  Effect,
  Exit,
  Layer,
  SinkSignalKind,
  Stream,
  TalkbackKind,
} from '@/index';
import * as publicBarrel from '@/index';
import * as operators from '@/stream/operators';
import * as sources from '@/stream/source';

/** 공개 배럴의 Stream/Effect 네임스페이스(companion) 스모크 — deep-import 테스트가 안 건드리는 표면. */
describe('namespace 공개 API', () => {
  it('Stream.of + Stream.map(operator) + .subscribe(terminal method)', () => {
    const values: number[] = [];
    Stream.of(1, 2, 3)
      .map(x => x * 2)
      .subscribe({
        next: v => values.push(v),
      });
    expect(values).toEqual([2, 4, 6]);
  });

  it('static Stream.map(pipe operator)와 instance .map이 같은 값을 낸다', () => {
    const viaStatic = Stream.of(1, 2).pipe(Stream.map((x: number) => x + 1));
    const viaMethod = Stream.of(1, 2).map(x => x + 1);
    const a: number[] = [];
    const b: number[] = [];
    viaStatic.subscribe({ next: v => a.push(v) });
    viaMethod.subscribe({ next: v => b.push(v) });
    expect(a).toEqual([2, 3]);
    expect(b).toEqual([2, 3]);
  });

  it('Stream.gen + Stream.emit, 타입 Stream<A,E,R>, instanceof', () => {
    const s: Stream<number, never, never> = Stream.gen(function* () {
      yield* Stream.emit(10);
      yield* Stream.emit(20);
    });
    expect(s instanceof Stream).toBe(true);
    const out: number[] = [];
    s.take(1).subscribe({ next: v => out.push(v) });
    expect(out).toEqual([10]);
  });

  it('Stream.gen은 async generator도 받는다(배럴, signal 주입, 채널 추론)', async () => {
    let seen: unknown;
    const s: Stream<number, never, never> = Stream.gen(async function* ({
      signal,
    }) {
      seen = signal;
      yield* Stream.emit(await Promise.resolve(10));
      yield* Stream.emit(20);
    });
    const out: number[] = [];
    await new Promise<void>(resolve => {
      s.subscribe({
        next: v => out.push(v),
        terminate: () => resolve(),
      });
    });
    expect(out).toEqual([10, 20]);
    expect(seen).toBeInstanceOf(AbortSignal);
  });

  it('프로토콜 상수는 SinkSignalKind·TalkbackKind로 배럴에 있다', () => {
    expect(SinkSignalKind).toEqual({ Start: 0, Push: 1, Terminate: 2 });
    expect(TalkbackKind).toEqual({ Pull: 1, Cancel: 2 });
    expect(typeof publicBarrel.noopTalkback).toBe('function');
  });

  it('tracer의 ambient Reference는 TracerRef이고 기본값은 noOpTracer다', () => {
    expect(publicBarrel.TracerRef.defaultValue).toBe(publicBarrel.noOpTracer);
  });

  it('gen 본문의 방출 instruction과 operator 저작 도우미는 Stream의 static이다', () => {
    expect(typeof Stream.emit).toBe('function');
    expect(typeof Stream.operator).toBe('function');
  });

  it('Stream.make + instanceof는 같은 클래스 참조', () => {
    expect(Stream.of(1) instanceof Stream).toBe(true);
    const made = Stream.make<number, never, never>((_env, sink) => {
      sink({ tag: SinkSignalKind.Start, talkback: () => {} });
    });
    expect(made instanceof Stream).toBe(true);
  });

  it('Effect.gen + Effect.succeed + Effect.run, 타입 Effect<A,E,R>', () => {
    const program: Effect<number, never, never> = Effect.gen(function* () {
      const a = yield* Effect.succeed(20);
      return a + 1;
    });
    const exit = Effect.run(program);
    expect(Exit.isSuccess(exit) && exit.value).toBe(21);
  });

  it('Exit 네임스페이스 — 생성자·가드(간소화 이름)', () => {
    expect(Exit.isFailure(Exit.fail('boom'))).toBe(true);
    expect(Exit.isSuccess(Exit.succeed(1))).toBe(true);
    expect(Exit.isSuccess(Exit.success)).toBe(true);
    expect(Exit.isInterrupt(Exit.interrupt)).toBe(true);
    expect(Exit.isUnknownError(Exit.unknownError(new Error('x')))).toBe(true);
    const e: Exit<number, string> = Exit.fail('e');
    expect(Exit.isFailure(e) && e.error).toBe('e');
  });

  it('withSpan은 Stream·Effect 양쪽 네임스페이스에 있다(동일 polymorphic)', () => {
    expect(Stream.withSpan).toBe(Effect.withSpan);
    const values: number[] = [];
    Stream.of(1, 2)
      .withSpan('s')
      .subscribe({
        next: v => values.push(v),
      });
    expect(values).toEqual([1, 2]);
  });
});

describe('공개 표면의 이름', () => {
  it('배럴의 값 export와 Stream의 static은 이 목록과 정확히 같다', () => {
    expect(Object.keys(publicBarrel).sort()).toEqual([
      'Effect',
      'Exit',
      'Layer',
      'Runtime',
      'ServiceNotProvidedError',
      'Signal',
      'SinkSignalKind',
      'Stream',
      'Subject',
      'SubscriptionRefusedError',
      'TalkbackKind',
      'TracerRef',
      'createContext',
      'createReference',
      'getUnhandledErrorHook',
      'isServiceNotProvidedError',
      'noOpSpan',
      'noOpTracer',
      'noopTalkback',
      'push',
      'reportUnhandledError',
      'reportUnhandledFailure',
      'setUnhandledErrorHook',
      'start',
      'terminate',
    ]);
    // 클래스 본문의 static(make)은 열거되지 않는다 — 모든 클래스가 갖는 셋만 빼고 자기 이름을 다 본다.
    expect(
      Object.getOwnPropertyNames(Stream)
        .filter(name => !['length', 'name', 'prototype'].includes(name))
        .sort()
    ).toEqual([
      'buffer',
      'catchAll',
      'catchTag',
      'chunk',
      'combine',
      'concat',
      'concatMap',
      'concurrent',
      'context',
      'debounce',
      'defer',
      'delay',
      'distinctUntilChanged',
      'emit',
      'fail',
      'filter',
      'finalize',
      'flat',
      'flatMap',
      'from',
      'fromAsyncIterable',
      'fromCallback',
      'fromCallbag',
      'fromEffect',
      'fromEvent',
      'fromIterable',
      'fromObservable',
      'fromPromise',
      'gen',
      'groupBy',
      'interval',
      'make',
      'map',
      'mapError',
      'merge',
      'of',
      'operator',
      'scan',
      'share',
      'skip',
      'sleep',
      'slice',
      'switchMap',
      'take',
      'takeUntil',
      'takeWhile',
      'tap',
      'throttle',
      'withSpan',
      'zip',
    ]);
  });
});

// 타입 전용(미실행) — 클래스 생성자는 닫혀 있고 짓는 길은 정적 생성자다.
function _closedConstructorWitnesses() {
  // @ts-expect-error Effect의 생성자는 private이다 — Effect.make·Effect.gen을 쓴다
  new Effect(() => ({ _tag: 'Value', value: 1 }));
  // @ts-expect-error Layer의 생성자는 private이다 — Layer.effect·Layer.succeed를 쓴다
  new Layer(() => []);
  // @ts-expect-error Stream은 Stream.make로 짓는다 — 생성자는 하위 클래스만 부른다
  new Stream<number, never, never>(() => {});
}
void _closedConstructorWitnesses;

describe('Stream static·메서드 짝', () => {
  const statics = Stream as unknown as Record<string, unknown>;
  const methods = Stream.prototype as unknown as Record<string, unknown>;
  const operatorNames = Object.keys(operators);
  const sourceNames = Object.keys(sources);

  it('모든 operator·source 재수출은 같은 값으로 Stream static에 붙는다', () => {
    for (const name of operatorNames) {
      expect(statics[name]).toBe((operators as Record<string, unknown>)[name]);
    }
    for (const name of sourceNames) {
      expect(statics[name]).toBe((sources as Record<string, unknown>)[name]);
    }
  });

  it('모든 operator는 인스턴스 메서드가 있다', () => {
    for (const name of operatorNames) {
      expect(typeof methods[name]).toBe('function');
    }
  });

  it('Stream의 열거 static은 operator·source·emit·operator뿐이다', () => {
    expect(Object.keys(Stream).sort()).toEqual(
      [...sourceNames, ...operatorNames, 'emit', 'operator'].sort()
    );
  });
});
