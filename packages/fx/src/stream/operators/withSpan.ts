import type { Env } from '@/core/env';
import { Exit } from '@/core/exit';
import {
  dispatchSourceOrInstruction,
  type DualTarget,
  type EffectInstruction,
  type Lowered,
  makeInstruction,
  type StepResult,
} from '@/core/instruction';
import { reportUnhandledError } from '@/core/report';
import {
  noOpSpan,
  type Span,
  type SpanOptions,
  type Tracer,
  TracerRef,
} from '@/core/tracer';
import { type Sink, SinkSignalKind } from '@/stream/types';

/**
 * Effect 축의 span 종료 — Stream 축은 scope runFinalizer가 격리하지만 여기엔 그 경계가 없다.
 * 격리 없이 두면 tracer 구현의 defect가 성공한 Effect를 Failure로 뒤집고, catch 갈래에서는
 * 원인까지 정리 실패로 갈아치운다(Effect.gen의 closeGenIterator와 같은 규율).
 */
function endSpan(
  span: { end(exit: Exit<unknown, unknown>): void },
  exit: Exit<unknown, unknown>
): void {
  try {
    span.end(exit);
  } catch (error) {
    // 관찰성이 실행을 깨면 안 된다 — 결과는 그대로 두고 결함은 훅으로 보고한다.
    reportUnhandledError(error);
  }
}

/** SPI가 돌려준 값이 코어가 부르는 표면(end)을 가졌는지 본다. 형 없는 tracer는 무엇이든 돌려준다. */
function isSpan(value: unknown): value is Span {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { end?: unknown }).end === 'function'
  );
}

/**
 * span 시작 — tracer 구현의 throw와 Span이 아닌 반환을 noOpSpan으로 접고 그 결함을 훅으로 보고한다.
 * 시작도 end·addPush와 같은 규율이라 관찰성 결함이 성공할 프로그램을 Failure로 뒤집지 못한다.
 * 폴백이면 Effect.currentSpan은 noOpSpan을 보고 관측만 사라진다. 부모가 noOpSpan이면 undefined로 넘긴다.
 */
function startSpanSafely(
  tracer: Tracer,
  name: string,
  parent: Span | undefined,
  options: SpanOptions | undefined
): Span {
  try {
    // noOpSpan은 부모가 아니라 없는 것이다 — 어댑터는 undefined만 뿌리로 안다.
    const span: unknown = tracer.startSpan(
      name,
      parent === noOpSpan ? undefined : parent,
      options
    );
    // 판별도 try 안이다 — 반환값의 end 게터·Proxy 트랩이 던질 수 있다.
    if (isSpan(span)) return span;
  } catch (error) {
    // 관찰성이 실행을 깨면 안 된다 — 코어는 SPI 구현자를 못 믿는다.
    reportUnhandledError(error);
    return noOpSpan;
  }
  reportUnhandledError(
    new TypeError(
      'withSpan: tracer.startSpan returned something other than a Span'
    )
  );
  return noOpSpan;
}

/** addPush 구현 여부 — 게터·Proxy 트랩이 던지면 탭 없이 간다(값 흐름은 원본 sink 그대로). */
function tapsPush(span: Span): boolean {
  try {
    return typeof span.addPush === 'function';
  } catch (error) {
    reportUnhandledError(error);
    return false;
  }
}

/** enter·leave 짝 구현 여부 — noOpSpan은 읽지 않고, 게터·Proxy 트랩이 던지면 창 통지 없이 간다. */
function entersScope(span: Span): boolean {
  if (span === noOpSpan) return false;
  try {
    return typeof span.enter === 'function' && typeof span.leave === 'function';
  } catch (error) {
    reportUnhandledError(error);
    return false;
  }
}

/** 창에 든다 — 관찰성이 실행을 깨면 안 되므로 throw는 보고하고 실행은 이어 간다. */
function enterSafely(span: Span): void {
  try {
    span.enter!();
  } catch (error) {
    reportUnhandledError(error);
  }
}

/** 창을 떠난다 — enter가 던졌어도 부르고, 제 throw는 보고만 한다. */
function leaveSafely(span: Span): void {
  try {
    span.leave!();
  } catch (error) {
    reportUnhandledError(error);
  }
}

/**
 * 창 통지를 받는 span의 Effect 실행 — enter, exec, leave, end 순이고 host throw도 leave 뒤에 닫는다.
 * 멤버 없는 span의 경로에서 갈래를 빼려고 따로 둔다(noOp 실행의 비용이 감지 한 번에 그친다).
 */
function execInWindow(
  instruction: EffectInstruction<unknown, unknown, unknown, unknown>,
  env: Env<never>,
  span: Span
): StepResult<unknown> {
  enterSafely(span);
  let result;
  try {
    result = instruction.exec({ ...env, span });
  } catch (error) {
    leaveSafely(span);
    endSpan(span, Exit.fail(Exit.unknownError(error)));
    throw error;
  }
  leaveSafely(span);
  endSpan(
    span,
    result._tag === 'Fail' ? Exit.fail(result.error) : Exit.success
  );
  return result;
}

/**
 * 관찰성 — A·E·R을 바꾸지 않는 Effect·Stream 양쪽 operator로, 자식 span을 파생해 thread한다(직접 적용 결과는
 * Lowered). Stream은 종료 시 span.end(exit), Effect는 실행 직후 span.end이고 tracer no-op이면 zero-cost다.
 * Stream은 addPush 또는 enter·leave를 구현한 span만 sink를 감싸므로 그 멤버가 없는 span의 핫패스 비용은 0이다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3).withSpan('load', { kind: 'client' });
 * ```
 */
export function withSpan(name: string, options?: SpanOptions) {
  return <S extends DualTarget>(self: S): Lowered<S> =>
    dispatchSourceOrInstruction(
      self,
      source => (env, sink) => {
        const span = startSpanSafely(
          env.context.getReference(TracerRef),
          name,
          env.span,
          options
        );
        env.scope.addFinalizer(exit => span.end(exit));
        const pushes = tapsPush(span);
        const scoped = entersScope(span);
        // addPush 또는 enter·leave를 구현한 span만 sink를 감싼다(아니면 sink 원본 그대로 → zero-cost).
        const nextSink: Sink<unknown, unknown> =
          pushes || scoped
            ? signal => {
                if (pushes && signal.tag === SinkSignalKind.Push) {
                  try {
                    span.addPush!(signal.value);
                  } catch (error) {
                    // 관찰성이 실행을 깨면 안 된다 — 값은 흘리고 결함은 보고한다.
                    reportUnhandledError(error);
                  }
                }
                if (!scoped) {
                  sink(signal); // 격리 밖이다 — 하류 관통 throw 정책은 그대로 둔다
                  return;
                }
                enterSafely(span);
                try {
                  sink(signal); // 하류 throw는 접지 않는다 — leave만 보장한다
                } finally {
                  leaveSafely(span);
                }
              }
            : sink;
        if (!scoped) {
          source({ ...env, span }, nextSink);
          return;
        }
        enterSafely(span);
        try {
          source({ ...env, span }, nextSink);
        } finally {
          leaveSafely(span);
        }
      },
      instruction =>
        makeInstruction(env => {
          const span = startSpanSafely(
            env.context.getReference(TracerRef),
            name,
            env.span,
            options
          );
          if (entersScope(span)) return execInWindow(instruction, env, span);
          // exec의 host throw도 span을 닫는다 — Stream 경로는 scope finalizer가 하지만
          // Effect 경로엔 그 경계가 없어, 안 감싸면 미종료 span이 trace에 남는다.
          let result;
          try {
            result = instruction.exec({ ...env, span });
          } catch (error) {
            endSpan(span, Exit.fail(Exit.unknownError(error)));
            throw error;
          }
          endSpan(
            span,
            result._tag === 'Fail' ? Exit.fail(result.error) : Exit.success
          );
          return result;
        })
    ) as unknown as Lowered<S>;
}
