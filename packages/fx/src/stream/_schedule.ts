/** 시간 연산자가 기다리는 길이 — 밀리초, 또는 지금 마이크로태스크 다음 자리. */
export type Wait = number | 'microtask';

/** 저자가 준 timing을 값마다 Wait를 내는 함수로 편다. */
export const waitOf = <A>(
  timing: Wait | ((value: A) => Wait)
): ((value: A) => Wait) =>
  typeof timing === 'function' ? timing : () => timing;

/**
 * wait 뒤 fn을 한 번 부르고 취소 함수를 돌려준다. microtask는 지금 동기 배치가 끝난 직후라 타이머와 달리 호스트의
 * 다음 태스크보다 먼저 돈다. 취소는 멱등이고 이미 돈 뒤에는 no-op이다.
 */
export function schedule(fn: () => void, wait: Wait): () => void {
  if (wait === 'microtask') {
    let live = true;
    queueMicrotask(() => {
      if (live) fn();
    });
    return () => {
      live = false;
    };
  }
  const id = setTimeout(fn, wait);
  return () => clearTimeout(id);
}
