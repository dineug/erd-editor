import { Exit, type UnknownError } from '@/core/exit';
import { assertNever, type StepResult } from '@/core/instruction';
import type { Effect } from '@/effect/effect';
import {
  push,
  start,
  terminate as terminateSignal,
} from '@/stream/sink-signal';
import { Stream } from '@/stream/stream';
import { type Talkback, TalkbackKind } from '@/stream/types';

/**
 * Effect를 1-값 Stream으로 승격한다(pull 시 1회 실행). Effect의 결함(throw)은
 * Failure(UnknownError)로 끝난다 — Stream.gen의 yield*와 같은 채널이라 하류 catchAll이 잡는다.
 *
 * @example
 * ```text
 * Stream.fromEffect(effect):   // Effect 결과 1개 emit 후 완료
 * --(a|)
 * ```
 * ```ts
 * Stream.fromEffect(Effect.context(Config))
 * ```
 */
export function fromEffect<A, E, R>(effect: Effect<A, E, R>): Stream<A, E, R> {
  return Stream.make<A, E, R>((env, sink) => {
    // running은 exec·값 배달 중, owed는 값이 나갔고 종료가 남은 상태다.
    let phase: 'idle' | 'running' | 'owed' | 'done' = 'idle';
    const finish = (exit: Exit<void, E | UnknownError>) => {
      if (phase === 'done') return;
      phase = 'done';
      sink(terminateSignal<E>(exit));
    };
    const talkback: Talkback = signal => {
      if (phase === 'done') return;
      if (signal === TalkbackKind.Cancel) {
        phase = 'done';
        return;
      }
      if (phase === 'running') return; // 재진입 Pull — 진행 중인 배달 뒤에 종료가 나간다
      if (phase === 'owed') {
        // 값 배달이 관통 throw로 끊겼다 — effect를 다시 돌리지 않고 남은 종료만 낸다.
        finish(Exit.success);
        return;
      }
      phase = 'running';
      let result: StepResult<A>;
      try {
        result = effect.exec(env);
      } catch (error) {
        // exec 안에는 하류 sink가 오를 수 없다 — 이 throw는 Effect의 결함이라 이 구독의 Failure다.
        finish(Exit.fail(Exit.unknownError(error)));
        return;
      }
      if (result._tag === 'Value') {
        try {
          sink(push(result.value));
        } finally {
          // 관통 throw는 통과시키고 종료만 빚진다. 배달 중 Cancel(done)은 그대로 둔다.
          if (phase === 'running') {
            phase = 'owed';
          }
        }
        finish(Exit.success);
        return;
      }
      if (result._tag === 'Fail') {
        finish(Exit.fail(result.error as E));
        return;
      }
      if (result._tag === 'Emit') {
        // 단일값 Effect의 Emit은 결함이다 — execToExit·execBuilder와 같은 문구로 접는다.
        finish(
          Exit.fail(
            Exit.unknownError(new Error('unexpected emit in fromEffect'))
          )
        );
        return;
      }
      assertNever(result); // 태그가 늘면 여기가 컴파일 에러로 붉는다
    };
    sink(start(talkback));
  });
}
