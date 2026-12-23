import { Exit, Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { groupByStreamActions } from '@/engine/rx-operators/groupByStreamActions';

const action = (type: string, payload: any = {}): AnyAction => ({
  type,
  payload,
});

const STREAM_A = 'stream.a';
const STREAM_B = 'stream.b';
const PLAIN = 'plain.a';

describe('groupByStreamActions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('forwards non-stream actions immediately as one batch', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(groupByStreamActions([STREAM_A]))
      .subscribe(actions => emitted.push(actions));

    source$.push([action(PLAIN, 1), action('plain.b', 2)]);

    expect(emitted).toEqual([[action(PLAIN, 1), action('plain.b', 2)]]);
  });

  it('buffers stream actions until the closing notifier fires', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(groupByStreamActions([STREAM_A]))
      .subscribe(actions => emitted.push(actions));

    source$.push([action(STREAM_A, 1)]);
    source$.push([action(STREAM_A, 2)]);
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(199);
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(emitted).toEqual([[action(STREAM_A, 1), action(STREAM_A, 2)]]);
  });

  it('splits a mixed batch: plain actions now, stream actions debounced', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(groupByStreamActions([STREAM_A]))
      .subscribe(actions => emitted.push(actions));

    source$.push([action(STREAM_A, 1), action(PLAIN, 2)]);

    expect(emitted).toEqual([[action(PLAIN, 2)]]);

    vi.advanceTimersByTime(200);

    expect(emitted).toEqual([[action(PLAIN, 2)], [action(STREAM_A, 1)]]);
  });

  it('keeps distinct stream types in separate buffers', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(groupByStreamActions([STREAM_A, STREAM_B]))
      .subscribe(actions => emitted.push(actions));

    source$.push([
      action(STREAM_A, 1),
      action(STREAM_B, 2),
      action(STREAM_A, 3),
    ]);

    vi.advanceTimersByTime(200);

    expect(emitted).toEqual([
      [action(STREAM_A, 1), action(STREAM_A, 3)],
      [action(STREAM_B, 2)],
    ]);
  });

  it('merges regrouped types into a single buffered group', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(
        groupByStreamActions(
          [STREAM_A, STREAM_B],
          [['@@move', [STREAM_A, STREAM_B]]]
        )
      )
      .subscribe(actions => emitted.push(actions));

    source$.push([action(STREAM_A, 1), action(STREAM_B, 2)]);
    source$.push([action(STREAM_A, 3)]);

    vi.advanceTimersByTime(200);

    expect(emitted).toEqual([
      [action(STREAM_A, 1), action(STREAM_B, 2), action(STREAM_A, 3)],
    ]);
  });

  it('regroups types that are not part of streamActionTypes as well', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(groupByStreamActions([STREAM_A], [['@@move', [PLAIN]]]))
      .subscribe(actions => emitted.push(actions));

    source$.push([action(PLAIN, 1)]);
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(200);
    expect(emitted).toEqual([[action(PLAIN, 1)]]);
  });

  it('brings an action carrying the regroup tag into the group, whatever its type', () => {
    const DRAG = 8;
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(groupByStreamActions([STREAM_A], [['@@move', [STREAM_A], DRAG]]))
      .subscribe(actions => emitted.push(actions));

    const drop = { ...action(PLAIN, 2), tags: DRAG | 1 };
    source$.push([action(STREAM_A, 1)]);
    source$.push([drop, { ...action('plain.b', 3), tags: 1 }]);

    expect(emitted).toEqual([[{ ...action('plain.b', 3), tags: 1 }]]);

    vi.advanceTimersByTime(200);
    expect(emitted).toEqual([
      [{ ...action('plain.b', 3), tags: 1 }],
      [action(STREAM_A, 1), drop],
    ]);
  });

  it('honours a custom buffer closing notifier operator', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(
        groupByStreamActions([STREAM_A], [], self =>
          self.map(actions => actions)
        )
      )
      .subscribe(actions => emitted.push(actions));

    source$.push([action(STREAM_A, 1)]);
    source$.push([action(STREAM_A, 2)]);

    expect(emitted).toEqual([[action(STREAM_A, 1)], [action(STREAM_A, 2)]]);
  });

  it('never emits an empty batch', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(groupByStreamActions([STREAM_A]))
      .subscribe(actions => emitted.push(actions));

    source$.push([]);
    vi.advanceTimersByTime(500);

    expect(emitted).toEqual([]);
  });

  it('propagates errors from the source', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const err = new Error('boom');
    const onError = vi.fn();
    source$
      .tap(() => {
        throw err;
      })
      .through(groupByStreamActions([STREAM_A]))
      .subscribe({ terminate: onError });

    source$.push([]);

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      Exit.fail(Exit.unknownError(err))
    );
  });

  it('flushes pending stream buffers on completion', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    const onComplete = vi.fn();
    source$.through(groupByStreamActions([STREAM_A])).subscribe({
      next: actions => emitted.push(actions),
      terminate: onComplete,
    });

    source$.push([action(STREAM_A, 1)]);
    source$.terminate(Exit.success);

    expect(emitted).toEqual([[action(STREAM_A, 1)]]);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(Exit.success);
  });
});
