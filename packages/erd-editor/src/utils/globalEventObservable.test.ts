import { Exit } from '@dineug/fx';
import { describe, expect, it, vi } from 'vite-plus/test';

import {
  animationFrames$,
  drag$,
  DragMove,
  keyup$,
  mousedown$,
  mousemove$,
  mouseup$,
  move$,
  moveEnd$,
  moveStart$,
  touchend$,
  touchmove$,
  touchstart$,
} from '@/utils/globalEventObservable';
import { forwardMoveStartEvent } from '@/utils/internalEvents';

const touch = (type: string, points: Array<{ x: number; y: number }>) =>
  new TouchEvent(type, {
    touches: points.map(({ x, y }) => ({
      clientX: x,
      clientY: y,
    })) as any,
  });

const mouse = (type: string, x: number, y: number) =>
  new MouseEvent(type, { clientX: x, clientY: y });

/** Resets the module level prevX / prevY through the moveStart$ subscription. */
const anchor = (x: number, y: number) => {
  window.dispatchEvent(mouse('mousedown', x, y));
};

describe('window event streams', () => {
  it('keyup$ emits the dispatched KeyboardEvent', () => {
    const values: KeyboardEvent[] = [];
    const dispose = keyup$.subscribe(event => values.push(event));
    const event = new KeyboardEvent('keyup', { key: 'Escape' });

    window.dispatchEvent(event);
    dispose();
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'a' }));

    expect(values).toEqual([event]);
  });

  it('mouse streams emit their matching window events', () => {
    const down: MouseEvent[] = [];
    const moveValues: MouseEvent[] = [];
    const up: MouseEvent[] = [];
    const disposes = [
      mousedown$.subscribe(e => down.push(e)),
      mousemove$.subscribe(e => moveValues.push(e)),
      mouseup$.subscribe(e => up.push(e)),
    ];

    window.dispatchEvent(mouse('mousedown', 1, 1));
    window.dispatchEvent(mouse('mousemove', 2, 2));
    window.dispatchEvent(mouse('mouseup', 3, 3));
    disposes.forEach(dispose => dispose());

    expect(down).toHaveLength(1);
    expect(moveValues).toHaveLength(1);
    expect(up).toHaveLength(1);
    expect(up[0].clientX).toBe(3);
  });

  it('touch streams emit their matching window events', () => {
    const start: TouchEvent[] = [];
    const moveValues: TouchEvent[] = [];
    const end: TouchEvent[] = [];
    const disposes = [
      touchstart$.subscribe(e => start.push(e)),
      touchmove$.subscribe(e => moveValues.push(e)),
      touchend$.subscribe(e => end.push(e)),
    ];

    window.dispatchEvent(touch('touchstart', [{ x: 1, y: 1 }]));
    window.dispatchEvent(touch('touchmove', [{ x: 2, y: 2 }]));
    window.dispatchEvent(touch('touchend', []));
    disposes.forEach(dispose => dispose());

    expect(start).toHaveLength(1);
    expect(moveValues).toHaveLength(1);
    expect(end).toHaveLength(1);
  });
});

describe('animationFrames$', () => {
  it('emits animation frame timestamps', async () => {
    const frames: Array<{ timestamp: number; elapsed: number }> = [];
    await new Promise<void>(resolve => {
      animationFrames$.take(2).subscribe({
        next: frame => frames.push(frame),
        terminate: () => resolve(),
      });
    });

    expect(frames).toHaveLength(2);
    expect(typeof frames[0].elapsed).toBe('number');
    expect(frames[1].elapsed).toBeGreaterThanOrEqual(frames[0].elapsed);
  });

  it('runs one frame loop for every subscriber and stops it with the last', () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) =>
      callbacks.push(run)
    );
    const cancel = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancel);

    try {
      const first: number[] = [];
      const second: number[] = [];
      const stopFirst = animationFrames$.subscribe(({ timestamp }) =>
        first.push(timestamp)
      );
      const stopSecond = animationFrames$.subscribe(({ timestamp }) => {
        second.push(timestamp);
        if (timestamp === 32) stopSecond();
      });
      expect(callbacks).toHaveLength(1);

      callbacks[0](16);
      stopFirst();
      expect(cancel).not.toHaveBeenCalled();

      callbacks[1](32);

      expect(first).toEqual([16]);
      expect(second).toEqual([16, 32]);
      expect(callbacks).toHaveLength(2);

      animationFrames$.subscribe(() => {})();
      expect(callbacks).toHaveLength(3);
      expect(cancel).toHaveBeenLastCalledWith(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('moveStart$', () => {
  it('merges mousedown, touchstart and the forwarded move start event', () => {
    const values: Array<MouseEvent | TouchEvent> = [];
    const dispose = moveStart$.subscribe(event => values.push(event));

    const down = mouse('mousedown', 5, 6);
    const start = touch('touchstart', [{ x: 7, y: 8 }]);
    const originEvent = mouse('mousedown', 9, 10);
    window.dispatchEvent(down);
    window.dispatchEvent(start);
    window.dispatchEvent(forwardMoveStartEvent({ originEvent }));
    dispose();

    expect(values).toEqual([down, start, originEvent]);
  });
});

describe('moveEnd$', () => {
  it('merges mouseup and touchend', () => {
    const values: Event[] = [];
    const dispose = moveEnd$.subscribe(event => values.push(event));

    const up = mouse('mouseup', 1, 2);
    const end = touch('touchend', []);
    window.dispatchEvent(up);
    window.dispatchEvent(end);
    dispose();

    expect(values).toEqual([up, end]);
  });

  it('also ends where the browser takes the pointer away', () => {
    const values: Event[] = [];
    const dispose = moveEnd$.subscribe(event => values.push(event));

    const dragstart = new Event('dragstart');
    const pointercancel = new Event('pointercancel');
    const blur = new Event('blur');
    window.dispatchEvent(dragstart);
    window.dispatchEvent(pointercancel);
    window.dispatchEvent(blur);
    dispose();

    expect(values).toEqual([dragstart, pointercancel, blur]);
  });
});

describe('move$', () => {
  it('reports the movement of a mouse move relative to the move start', () => {
    anchor(10, 20);
    const values: DragMove[] = [];
    const dispose = move$.subscribe(value => values.push(value));

    window.dispatchEvent(mouse('mousemove', 15, 25));
    window.dispatchEvent(mouse('mousemove', 20, 40));
    dispose();

    expect(values).toHaveLength(2);
    expect(values[0]).toMatchObject({
      x: 15,
      y: 25,
      movementX: 5,
      movementY: 5,
    });
    expect(values[1]).toMatchObject({
      x: 20,
      y: 40,
      movementX: 5,
      movementY: 15,
    });
    expect(values[1].event.type).toBe('mousemove');
  });

  it('tracks a single finger touch move and ignores multi touch', () => {
    window.dispatchEvent(touch('touchstart', [{ x: 100, y: 200 }]));
    const values: DragMove[] = [];
    const dispose = move$.subscribe(value => values.push(value));

    window.dispatchEvent(
      touch('touchmove', [
        { x: 110, y: 220 },
        { x: 0, y: 0 },
      ])
    );
    window.dispatchEvent(touch('touchmove', [{ x: 110, y: 220 }]));
    dispose();

    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({
      x: 110,
      y: 220,
      movementX: 10,
      movementY: 20,
    });
    expect(values[0].event.type).toBe('touchmove');
  });
});

describe('drag$', () => {
  it('emits while moving and completes on mouseup', () => {
    anchor(0, 0);
    const values: DragMove[] = [];
    const terminate = vi.fn();
    const closed = vi.fn();
    drag$
      .finalize(closed)
      .subscribe({ next: value => values.push(value), terminate });

    window.dispatchEvent(mouse('mousemove', 4, 8));
    window.dispatchEvent(mouse('mouseup', 4, 8));
    window.dispatchEvent(mouse('mousemove', 40, 80));

    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({ movementX: 4, movementY: 8 });
    expect(terminate).toHaveBeenCalledExactlyOnceWith(Exit.success);
    expect(closed).toHaveBeenCalledOnce();
  });

  it('completes on touchend as well', () => {
    window.dispatchEvent(touch('touchstart', [{ x: 0, y: 0 }]));
    const terminate = vi.fn();
    const dispose = drag$.subscribe({ terminate });

    window.dispatchEvent(touch('touchend', []));

    expect(terminate).toHaveBeenCalledExactlyOnceWith(Exit.success);
    dispose();
  });

  it('stops following a pointer whose mouseup a native drag ate', () => {
    anchor(0, 0);
    const values: DragMove[] = [];
    const closed = vi.fn();
    drag$.finalize(closed).subscribe(value => values.push(value));

    window.dispatchEvent(mouse('mousemove', 4, 8));
    window.dispatchEvent(new Event('dragstart'));
    window.dispatchEvent(mouse('mousemove', 40, 80));

    expect(values).toHaveLength(1);
    expect(closed).toHaveBeenCalledOnce();
  });
});
