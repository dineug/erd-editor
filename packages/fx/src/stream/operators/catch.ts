import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeLazyChildScope } from '@/core/scope';
import { cancelQuietly } from '@/stream/_deliver';
import { requireStream } from '@/stream/operators/_stream';
import { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
import type { Stream } from '@/stream/stream';
import {
  type Sink,
  SinkSignalKind,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

/** E 유니온 멤버의 _tag 리터럴. 태그가 없는 멤버는 기여하지 않는다. */
export type TagOf<E> = E extends { readonly _tag: infer T extends string }
  ? T
  : never;

/**
 * catch 계열 공용 엔진. 상류는 자기 lazy child scope에서 돈다. 매치되는 Failure면 그 scope를 그
 * Failure로 닫은 뒤 makeStream(error)로 전환(handler 구독)하고, 아니면 그대로 통과한다(상류 scope는
 * 바깥 scope와 함께 닫힌다). talkback은 현재 소스(상류 → handler)로 라우팅한다.
 */
function catchErrorWith<A, E, R, A2, E2, R2, EOut>(
  matches: (error: E | UnknownError) => boolean,
  makeStream: (error: E | UnknownError) => Stream<A2, E2, R2>
) {
  return (source: Source<A, E, R>): Source<A | A2, EOut, R | R2> =>
    (env, sink) => {
      let closed = false;
      let current: Talkback = noopTalkback;
      // 미결 수요 회계 — 전환 시 그 수만큼 handler로 옮긴다. 1로 접지 마라: 수요 0에서는 요청 없는
      // 값이 나가고(Pull마다 1값 계약 위반) 수요 n>1에서는 outstanding 창이 영구히 줄어든다.
      let pendingDemand = 0; // 하류가 요청했고 아직 값으로 안 갚은 수
      let inFlightPulls = 0; // 현재 소스에 보냈고 아직 신호를 못 받은 Pull 수
      let draining = false;
      let upstreamDone = false;
      // 실패한 상류의 자원·span이 handler 수명에 묶이지 않게 상류만의 경계를 둔다. 전환할 때만 먼저
      // 닫는다 — 통과·취소에서 일찍 닫으면 catch를 붙인 것만으로 성공 경로 자원의 수명이 줄어든다.
      const upstreamScope = makeLazyChildScope(env.scope);
      // 상류 run 프레임이 스택에 있는 동안 온 매치 Failure는 그 프레임이 풀린 뒤 전환한다.
      let runningSource = true;
      let deferred: { readonly error: E | UnknownError } | undefined;
      // 직전 상류 Push 배달을 관통한 throw — 상류가 그것을 Failure로 되돌려 보내면 복구하지 않는다.
      let escaped: { readonly error: unknown } | undefined;
      // handler가 살아 있는 하류에 Start를 보냈다 — 그 뒤 run에서 새는 throw는 하류發일 수 있다.
      let handlerStarted = false;

      /** 하류 수요를 현재 소스로 흘리는 유일한 통로. 재진입은 평탄화한다(안쪽 루프가 증분을 줍는다). */
      const drainDemand = () => {
        if (draining) return;
        draining = true;
        try {
          while (!closed && inFlightPulls < pendingDemand) {
            inFlightPulls += 1;
            current(TalkbackKind.Pull);
          }
        } finally {
          draining = false;
        }
      };

      /** 값 하나가 수요 하나를 갚는다 — 배달 '전에' 회계를 맞춘다(재진입 Pull이 곧장 돌아온다). */
      const forward = (value: A | A2) => {
        if (pendingDemand > 0) {
          pendingDemand -= 1;
        }
        if (inFlightPulls > 0) {
          inFlightPulls -= 1;
        }
        sink(push(value));
      };

      /** 이 구독을 Failure(UnknownError)로 끝낸다. 미결 수요는 종료라 정산할 것이 없다. */
      const failWith = (thrown: unknown) => {
        closed = true;
        sink(terminate<EOut>(Exit.fail(Exit.unknownError(thrown))));
      };

      /**
       * 현재 소스의 종료를 그대로 넘긴다. EOut은 호출 표면이 정하는 제네릭이라 E2·미매치 E와의 관계를 여기서
       * 적지 못한다 — 통과 신호를 그 타입으로 되돌린다.
       */
      const passThrough = (exit: Exit<void, E | E2 | UnknownError>) => {
        closed = true;
        sink(terminate(exit as unknown as Exit<void, EOut>));
      };

      const downstream: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          current(TalkbackKind.Cancel);
          return;
        }
        pendingDemand += 1;
        drainDemand();
      };

      const handlerSink: Sink<A2, E2> = signal => {
        if (closed) {
          // 하류가 이미 떠났다 — 늦게 온 handler Start를 끊어야 고아 구독이 안 남는다.
          if (signal.tag === SinkSignalKind.Start) {
            cancelQuietly(signal.talkback);
          }
          return;
        }
        if (signal.tag === SinkSignalKind.Start) {
          handlerStarted = true;
          current = signal.talkback;
          inFlightPulls = 0; // 상류에 떠 있던 Pull은 종료와 함께 사라졌다 — 수요만 남는다
          drainDemand();
        } else if (signal.tag === SinkSignalKind.Push) {
          forward(signal.value);
        } else {
          passThrough(signal.exit);
        }
      };

      const switchToHandler = (error: E | UnknownError) => {
        if (closed) return;
        let handlerStream: Stream<A2, E2, R2>;
        try {
          handlerStream = requireStream(
            makeStream(error),
            'catchAll·catchTag: handler'
          );
        } catch (thrown) {
          if (closed) {
            // 하류가 handler 안에서 떠났다 — 종료를 보낼 곳이 없다.
            reportUnhandledError(thrown);
            return;
          }
          // 저자 handler의 throw는 이 구독의 실패 종료 신호다.
          failWith(thrown);
          return;
        }
        if (closed) return;
        try {
          handlerStream.run(env, handlerSink);
        } catch (thrown) {
          // Start 뒤의 throw는 하류 배달과 섞일 수 있어 접지 않고 호출부로 넘긴다.
          if (handlerStarted) throw thrown;
          if (closed) {
            reportUnhandledError(thrown);
            return;
          }
          // Start 전 시동 실패는 저자가 돌려준 값의 결함이다 — 비동기 프레임에서 끝낼 자리는 여기뿐이다.
          failWith(thrown);
        }
      };

      const isEcho = (exit: Exit<void, E | UnknownError>): boolean =>
        escaped !== undefined &&
        Exit.isFailure(exit) &&
        Exit.isUnknownError(exit.error) &&
        (exit.error === escaped.error || exit.error.defect === escaped.error);

      const upstreamSink: Sink<A, E> = signal => {
        if (closed || upstreamDone) return;
        if (signal.tag === SinkSignalKind.Start) {
          current = signal.talkback;
          sink(start(downstream));
          return;
        }
        if (signal.tag === SinkSignalKind.Push) {
          escaped = undefined;
          try {
            forward(signal.value);
          } catch (error) {
            escaped = { error };
            throw error;
          }
          return;
        }
        const exit = signal.exit;
        upstreamDone = true;
        current = noopTalkback; // 상류는 끝났다 — 전환 창의 Pull·Cancel이 죽은 상류로 가지 않는다
        if (!Exit.isFailure(exit) || isEcho(exit) || !matches(exit.error)) {
          passThrough(exit); // Success/Interrupt/미매치 Failure
          return;
        }
        upstreamScope.close(exit);
        if (runningSource) {
          deferred = { error: exit.error };
          return;
        }
        switchToHandler(exit.error);
      };

      // 매치 Failure를 보낸 뒤 상류 run이 던져도 전환이 먼저다 — 그 throw는 이중 종료 결함이라
      // 프레임 주인이 보고하고, catch를 붙였다는 이유로 이 구독의 복구가 사라지면 안 된다.
      let runThrow: { readonly error: unknown } | undefined;
      try {
        source({ ...env, scope: upstreamScope }, upstreamSink);
      } catch (error) {
        if (deferred === undefined) throw error;
        runThrow = { error };
      } finally {
        runningSource = false;
      }
      if (deferred !== undefined) {
        try {
          switchToHandler(deferred.error);
        } catch (error) {
          // 되던질 자리는 handler의 Start 뒤 throw가 쓴다 — 상류 몫은 프레임 주인처럼 보고한다.
          if (runThrow !== undefined) {
            reportUnhandledError(runThrow.error);
          }
          throw error;
        }
      }
      if (runThrow !== undefined) throw runThrow.error;
    };
}

/**
 * 모든 Failure의 error를 복구한다. Interrupt는 통과하고, 실패한 상류의 scope는 handler 구독 전에 닫힌다. 상류
 * 결함은 E 밖의 UnknownError로 오니 Exit.isUnknownError로 가른다. 재시도는 재귀 catchAll이 관용구다 — 동기로
 * 실패하는 상류는 시도마다 스택을 쌓으니 횟수를 세고 시도 사이를 비동기로 끊는다.
 *
 * @example
 * ```ts
 * const retry = (left: number): Stream<User, NetError | UnknownError, never> =>
 *   load().catchAll(e => (left > 0 ? Stream.sleep(100).flatMap(() => retry(left - 1)) : Stream.fail(e)));
 * ```
 */
export function catchAll<E, A2, E2, R2>(
  handler: (error: E | UnknownError) => Stream<A2, E2, R2>
) {
  return <A, R>(source: Source<A, E, R>): Source<A | A2, E2, R | R2> =>
    catchErrorWith<A, E | UnknownError, R, A2, E2, R2, E2>(
      () => true,
      handler
    )(source);
}

/**
 * 태그가 일치하는 error만 복구한다. E는 Exclude<E,{_tag:K}> | E2로 narrow. 매치는 _tag 문자열
 * 비교라 'UnknownError' 태그는 상류 결함과 같은 태그의 도메인 오류를 함께 잡는다.
 *
 * @example
 * ```ts
 * stream.catchTag('NotFound', err => Stream.of(defaultValue))
 * ```
 */
export function catchTag<
  const K extends TagOf<E | UnknownError>,
  E,
  A2,
  E2,
  R2,
>(
  tag: K,
  handler: (error: Extract<E | UnknownError, { _tag: K }>) => Stream<A2, E2, R2>
) {
  return <A, R>(
    source: Source<A, E, R>
  ): Source<A | A2, Exclude<E, { _tag: K }> | E2, R | R2> =>
    catchErrorWith<
      A,
      E | UnknownError,
      R,
      A2,
      E2,
      R2,
      Exclude<E, { _tag: K }> | E2
    >(
      error =>
        typeof error === 'object' &&
        error !== null &&
        (error as { _tag?: unknown })._tag === tag,
      error => handler(error as Extract<E | UnknownError, { _tag: K }>)
    )(source);
}
