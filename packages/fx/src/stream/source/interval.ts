import { makeSeam } from '@/stream/_deliver';
import { start } from '@/stream/sink-signal';
import { Stream } from '@/stream/stream';
import { type Talkback, TalkbackKind } from '@/stream/types';

/**
 * ms 간격으로 0,1,2,…을 emit한다. pull마다 한 틱을 재므로 빠지는 값은 없고, 하류가 늦게 당기면 다음 틱도 그만큼
 * 밀린다. 스스로 완료하지 않는다.
 *
 * @example
 * ```text
 * Stream.interval(100):   // 100ms마다, 무한
 * -0-1-2-3-...
 * ```
 * ```ts
 * Stream.interval(100).take(3)
 * ```
 */
export function interval(ms: number): Stream<number, never, never> {
  return Stream.make<number, never, never>((env, sink) => {
    const seam = makeSeam<number, never>(sink);
    let n = 0;
    let id: ReturnType<typeof setTimeout> | undefined;
    let armed = false;
    const stop = () => {
      seam.close();
      armed = false;
      clearTimeout(id); // 미무장(undefined)이면 no-op
    };
    // 백스톱: 터미널 close도 소스를 영구 inert로 만든다(stale pull의 늦은 push 방지).
    // 이미 닫힌 scope면 여기서 곧장 돌아 무장하지 않는다.
    env.scope.addFinalizer(stop);
    const arm = () => {
      if (armed) return;
      armed = true;
      id = setTimeout(() => {
        id = undefined;
        armed = false;
        seam.push(n++);
        // 배달 안의 재진입 Pull이 무장한 뒤 이음매가 스스로 정산했으면 그 타이머를 지금 지운다.
        if (seam.closed) {
          stop();
        }
      }, ms);
    };
    const talkback: Talkback = signal => {
      if (seam.closed) return;
      if (signal === TalkbackKind.Cancel) {
        stop();
        return;
      }
      arm();
    };
    sink(start(talkback));
  });
}
