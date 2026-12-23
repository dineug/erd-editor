import { Exit } from '@dineug/fx';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { fromShadowDraggable } from '@/utils/rx-operators/fromShadowDraggable';

const createElement = (id: string) => {
  const el = document.createElement('div');
  el.id = id;
  return el;
};

const dragover = (el: Element) => {
  el.dispatchEvent(new DragEvent('dragover'));
};

const dragend = (el: Element) => {
  el.dispatchEvent(new DragEvent('dragend'));
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('fromShadowDraggable', () => {
  it('emits the prepared value of the element being dragged over', () => {
    const a = createElement('a');
    const b = createElement('b');
    const prepare = vi.fn((el: HTMLElement) => ({ id: el.id }));
    const values: Array<{ id: string }> = [];
    const dispose = fromShadowDraggable([a, b], prepare).subscribe(value =>
      values.push(value)
    );

    dragover(a);
    vi.advanceTimersByTime(50);
    dragover(b);
    vi.advanceTimersByTime(50);
    dispose();

    expect(values).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare).toHaveBeenNthCalledWith(1, a);
    expect(prepare).toHaveBeenNthCalledWith(2, b);
  });

  it('does not prepare a throttled dragover', () => {
    const a = createElement('a');
    const prepare = vi.fn((el: HTMLElement) => el.id);
    const values: string[] = [];
    const dispose = fromShadowDraggable([a], prepare).subscribe(value =>
      values.push(value)
    );

    dragover(a);
    vi.advanceTimersByTime(20);
    dragover(a);
    vi.advanceTimersByTime(30);

    expect(prepare).toHaveBeenCalledTimes(1);
    expect(values).toEqual(['a']);

    dispose();
  });

  it('completes on dragend and ignores later dragover events', () => {
    const a = createElement('a');
    const b = createElement('b');
    const prepare = vi.fn((el: HTMLElement) => el.id);
    const values: string[] = [];
    const terminate = vi.fn();
    const closed = vi.fn();
    fromShadowDraggable([a, b], prepare)
      .finalize(closed)
      .subscribe({ next: value => values.push(value), terminate });

    dragover(b);
    vi.advanceTimersByTime(50);
    dragend(a);

    expect(terminate).toHaveBeenCalledExactlyOnceWith(Exit.success);
    expect(closed).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(1000);
    dragover(b);
    vi.advanceTimersByTime(50);

    expect(values).toEqual(['b']);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('completes immediately when there is no element', () => {
    const prepare = vi.fn((el: HTMLElement) => el.id);
    const next = vi.fn();
    const terminate = vi.fn();
    fromShadowDraggable([], prepare).subscribe({ next, terminate });

    expect(next).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledExactlyOnceWith(Exit.success);
  });
});
