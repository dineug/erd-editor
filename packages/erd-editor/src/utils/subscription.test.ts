import { Exit, setUnhandledErrorHook, Stream, Subject } from '@dineug/fx';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { joinDispose, onComplete } from '@/utils/subscription';

const unhandled = vi.fn();
let restore: () => void;

beforeEach(() => {
  unhandled.mockClear();
  restore = setUnhandledErrorHook(unhandled);
});

afterEach(() => {
  restore();
});

describe('onComplete', () => {
  it('runs as the stream completes, and reports nothing', async () => {
    const complete = vi.fn();
    Stream.of(1, 2).subscribe({ terminate: onComplete(complete) });
    await Promise.resolve();

    expect(complete).toHaveBeenCalledExactlyOnceWith();
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('stays silent as the stream fails, and still reports the error', async () => {
    const complete = vi.fn();
    const error = new Error('boom');
    Stream.of(1)
      .map(() => {
        throw error;
      })
      .subscribe({ terminate: onComplete(complete) });
    await Promise.resolve();

    expect(complete).not.toHaveBeenCalled();
    expect(unhandled).toHaveBeenCalledExactlyOnceWith(error);
  });

  it('stays silent on an interrupt, which is neither', async () => {
    const complete = vi.fn();
    const source$ = Subject.make<number>();
    source$.subscribe({ terminate: onComplete(complete) });

    source$.terminate(Exit.interrupt);
    await Promise.resolve();

    expect(complete).not.toHaveBeenCalled();
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('joinDispose', () => {
  it('runs every dispose in the order given, once', () => {
    const order: string[] = [];
    const dispose = joinDispose(
      () => order.push('first'),
      () => order.push('second')
    );
    expect(order).toEqual([]);

    dispose();
    dispose();

    expect(order).toEqual(['first', 'second']);
  });

  it('runs the rest once one throws, and reports what it threw', async () => {
    const error = new Error('boom');
    const last = vi.fn();
    const dispose = joinDispose(() => {
      throw error;
    }, last);

    expect(dispose).not.toThrow();
    await Promise.resolve();

    expect(last).toHaveBeenCalledOnce();
    expect(unhandled).toHaveBeenCalledExactlyOnceWith(error);
  });

  it('runs nothing twice where one of them disposes the whole again', () => {
    const calls = vi.fn();
    const dispose: () => void = joinDispose(() => {
      calls();
      dispose();
    });

    dispose();

    expect(calls).toHaveBeenCalledOnce();
  });
});
