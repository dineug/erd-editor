import { Exit, Stream, Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { describe, expect, it, vi } from 'vite-plus/test';

import { bufferCircuitBreaker } from '@/engine/rx-operators/bufferCircuitBreaker';

const action = (type: string): AnyAction => ({ type, payload: {} });

type Harness = {
  source$: Subject<Array<AnyAction>, never>;
  opening$: Subject<void, never>;
  closing$: Subject<void, never>;
  emitted: Array<Array<AnyAction>>;
};

function createHarness(): Harness {
  const source$ = Subject.make<Array<AnyAction>>();
  const opening$ = Subject.make<void>();
  const closing$ = Subject.make<void>();
  const emitted: Array<Array<AnyAction>> = [];

  source$
    .through(bufferCircuitBreaker(opening$, closing$))
    .subscribe(actions => emitted.push(actions));

  return { source$, opening$, closing$, emitted };
}

describe('bufferCircuitBreaker', () => {
  it('buffers while the circuit is open and flushes on the opening notifier', () => {
    const { source$, opening$, emitted } = createHarness();

    const a = action('a');
    const b = action('b');
    source$.push([a]);
    source$.push([b]);
    expect(emitted).toEqual([]);

    opening$.push();

    expect(emitted).toEqual([[a, b]]);
  });

  it('flattens the buffered batches into a single action array', () => {
    const { source$, opening$, emitted } = createHarness();

    source$.push([action('a'), action('b')]);
    source$.push([action('c')]);
    opening$.push();

    expect(emitted).toEqual([[action('a'), action('b'), action('c')]]);
  });

  it('passes actions straight through once connected', () => {
    const { source$, opening$, emitted } = createHarness();

    opening$.push();
    expect(emitted).toEqual([]);

    source$.push([action('a')]);
    source$.push([action('b')]);

    expect(emitted).toEqual([[action('a')], [action('b')]]);
  });

  it('ignores repeated opening notifications while already connected', () => {
    const { source$, opening$, emitted } = createHarness();

    source$.push([action('a')]);
    opening$.push();
    expect(emitted).toEqual([[action('a')]]);

    opening$.push();
    opening$.push();

    expect(emitted).toEqual([[action('a')]]);
  });

  it('re-opens the circuit on the closing notifier and buffers again', () => {
    const { source$, opening$, closing$, emitted } = createHarness();

    opening$.push();
    source$.push([action('a')]);
    expect(emitted).toEqual([[action('a')]]);

    closing$.push();
    source$.push([action('b')]);
    source$.push([action('c')]);
    expect(emitted).toEqual([[action('a')]]);

    opening$.push();

    expect(emitted).toEqual([[action('a')], [action('b'), action('c')]]);
  });

  it('does not emit an empty flush when nothing was buffered', () => {
    const { opening$, closing$, emitted } = createHarness();

    opening$.push();
    closing$.push();
    opening$.push();

    expect(emitted).toEqual([]);
  });

  it('closing before any connection keeps the circuit buffering', () => {
    const { source$, closing$, emitted } = createHarness();

    closing$.push();
    source$.push([action('a')]);

    expect(emitted).toEqual([]);
  });

  it('emits the pending buffer when the source completes', () => {
    const { source$, emitted } = createHarness();
    const onComplete = vi.fn();
    source$
      .through(bufferCircuitBreaker(Subject.make<void>(), Subject.make<void>()))
      .subscribe({ terminate: onComplete });

    source$.push([action('a')]);
    source$.terminate(Exit.success);

    expect(emitted).toEqual([[action('a')]]);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(Exit.success);
  });

  it('forwards a source error', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const err = new Error('boom');
    const onError = vi.fn();
    source$
      .tap(() => {
        throw err;
      })
      .through(bufferCircuitBreaker(Subject.make<void>(), Subject.make<void>()))
      .subscribe({ terminate: onError });

    source$.push([]);

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      Exit.fail(Exit.unknownError(err))
    );
  });

  it('holds what the source sends as it is subscribed until a notifier flushes it whole', () => {
    const source$ = Stream.fromCallback<Array<AnyAction>>(push => {
      push([action('a')]);
      push([action('b')]);
    });
    const emitted: Array<Array<AnyAction>> = [];

    source$
      .through(bufferCircuitBreaker(Stream.of(undefined), Subject.make<void>()))
      .subscribe(actions => emitted.push(actions));

    expect(emitted).toEqual([[action('a'), action('b')]]);
  });

  it('subscribes a cold source once, so its own timers cannot strand the last batch', () => {
    vi.useFakeTimers();
    try {
      let subscriptions = 0;
      // Each subscription runs its own timer, the way a debounced upstream does.
      const source$ = Stream.fromCallback<Array<AnyAction>>(push => {
        const delay = ++subscriptions === 1 ? 20 : 10;
        const id = setTimeout(() => push([action('a')]), delay);
        return () => clearTimeout(id);
      });
      const opening$ = Subject.make<void>();
      const emitted: Array<Array<AnyAction>> = [];

      source$
        .through(bufferCircuitBreaker(opening$, Subject.make<void>()))
        .subscribe(actions => emitted.push(actions));
      opening$.push();
      vi.advanceTimersByTime(20);

      expect(subscriptions).toBe(1);
      expect(emitted).toEqual([[action('a')]]);
    } finally {
      vi.useRealTimers();
    }
  });
});
