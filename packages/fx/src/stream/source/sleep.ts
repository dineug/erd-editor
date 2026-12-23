import { Exit } from '@/core/exit';
import { makeSeam } from '@/stream/_deliver';
import { schedule, type Wait } from '@/stream/_schedule';
import { start } from '@/stream/sink-signal';
import { Stream } from '@/stream/stream';
import { type Talkback, TalkbackKind } from '@/stream/types';

/**
 * wait 뒤 한 번 undefined를 emit하고 Success로 완료(single-shot, pull로 무장).
 *
 * @example
 * ```text
 * Stream.sleep(100):   // 100ms 후 undefined 1개를 내고 완료
 * ----(u|)
 * ```
 * ```ts
 * Stream.sleep(100)
 * ```
 */
export function sleep(wait: Wait): Stream<void, never, never> {
  return Stream.make<void, never, never>((env, sink) => {
    const seam = makeSeam<void, never>(sink);
    let pulled = false; // setTimeout 무장 1회 가드
    let cancel: (() => void) | undefined;
    const stop = () => {
      seam.close();
      cancel?.(); // 미무장(undefined)이면 no-op
    };
    // 백스톱도 소스를 inert로 만든다 — 닫힌 뒤 stale Pull이 타이머를 무장해 push·Success를 내지 않는다.
    env.scope.addFinalizer(stop);
    const talkback: Talkback = signal => {
      if (seam.closed) return;
      if (signal === TalkbackKind.Cancel) {
        stop();
        return;
      }
      if (pulled) return; // 이미 무장됨 — 추가 pull 무시
      pulled = true;
      cancel = schedule(() => {
        cancel = undefined;
        seam.push(undefined);
        seam.terminate(Exit.success); // push 배달이 구독을 닫았으면 no-op이다
      }, wait);
    };
    sink(start(talkback));
  });
}
