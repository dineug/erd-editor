import { Stream } from '@dineug/fx';

import { isMiddleButtonPress, isMouseEvent } from '@/utils/domEvent';
import { forwardMoveStartEvent } from '@/utils/internalEvents';

/**
 * Reads the global at subscription time instead of at module evaluation, so a
 * realm without a window can still import this module. defer and fromEvent are
 * both cold, so a subscriber still adds one listener and drops it on teardown.
 */
function windowEvent$<T extends Event>(type: string): Stream<T, never, never> {
  return Stream.defer(() => Stream.fromEvent<T>(window, type));
}

export const keyup$ = windowEvent$<KeyboardEvent>('keyup');

export const mousedown$ = windowEvent$<MouseEvent>('mousedown');
export const mousemove$ = windowEvent$<MouseEvent>('mousemove');
export const mouseup$ = windowEvent$<MouseEvent>('mouseup');

export const touchstart$ = windowEvent$<TouchEvent>('touchstart');
export const touchmove$ = windowEvent$<TouchEvent>('touchmove');
export const touchend$ = windowEvent$<TouchEvent>('touchend');

const dragstart$ = windowEvent$<DragEvent>('dragstart');
const pointercancel$ = windowEvent$<PointerEvent>('pointercancel');
const windowBlur$ = windowEvent$<FocusEvent>('blur');

/** Each animation frame while anyone listens: its timestamp, and how long the shared run has gone on. */
export const animationFrames$ = Stream.fromCallback<{
  timestamp: number;
  elapsed: number;
}>(push => {
  const start = performance.now();
  let live = true;

  const tick = (timestamp: number) => {
    push({ timestamp, elapsed: performance.now() - start });
    if (live) id = requestAnimationFrame(tick);
  };
  let id = requestAnimationFrame(tick);

  return () => {
    live = false;
    cancelAnimationFrame(id);
  };
}).share();

const forwardMoveStartEvent$ = windowEvent$<
  CustomEvent<ReturnType<typeof forwardMoveStartEvent>['detail']>
>(forwardMoveStartEvent.type).map(event => event.detail.originEvent);

export const moveStart$ = Stream.merge(
  mousedown$,
  touchstart$,
  forwardMoveStartEvent$
);

/**
 * The middle presses a scene pan stopped below a target, read off the forward
 * each one hands the move stream: a listener above the stage container that
 * closes on any press hears a middle press there only this way.
 *
 * @example
 * addUnsubscribe(middlePanPress$(root).subscribe(handleOutsidePress));
 */
export function middlePanPress$(
  target: EventTarget
): Stream<MouseEvent, never, never> {
  return Stream.fromEvent<ReturnType<typeof forwardMoveStartEvent>>(
    target,
    forwardMoveStartEvent.type
  )
    .map(({ detail }) => detail.originEvent)
    .filter(isMiddleButtonPress);
}

/**
 * A gesture also ends wherever the browser takes the pointer away: a native
 * drag swallows the rest of the stream, a cancelled pointer never lifts, and a
 * blurred window never sees the mouseup, each leaving drag$ subscribed.
 */
export const moveEnd$ = Stream.merge(
  mouseup$,
  touchend$,
  dragstart$,
  pointercancel$,
  windowBlur$
);

let prevX = 0;
let prevY = 0;

// The one subscription this module opens itself, and the only reason importing
// it has an effect at all. It anchors the deltas below and stays open for the
// life of the realm, so the guard is what a realm without a window skips.
if (typeof window !== 'undefined') {
  moveStart$.subscribe(event => {
    if (isMouseEvent(event)) {
      prevX = event.clientX;
      prevY = event.clientY;
    } else {
      prevX = event.touches[0].clientX;
      prevY = event.touches[0].clientY;
    }
  });
}

export type DragMove = {
  movementX: number;
  movementY: number;
  x: number;
  y: number;
  event: MouseEvent | TouchEvent;
};

/** The step from the pointer's last point, which the point given then replaces. */
function toDragMove<T extends MouseEvent | TouchEvent>(
  event: T,
  { clientX: x, clientY: y }: Pick<Touch, 'clientX' | 'clientY'>
) {
  const movementX = x - prevX;
  const movementY = y - prevY;
  prevX = x;
  prevY = y;
  return {
    event,
    movementX,
    movementY,
    x,
    y,
  };
}

export const move$ = Stream.merge(
  mousemove$.map(event => toDragMove(event, event)),
  touchmove$
    .filter(event => event.touches.length === 1)
    .map(event => toDragMove(event, event.touches[0]))
);

export const drag$ = move$.takeUntil(moveEnd$);
