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

import { createLegacyStreamActionsCompressor } from '@/__test-utils__/legacyCompressor';
import {
  sharedDragSelectTrackerAction,
  sharedFocusTrackerAction,
  sharedMouseTrackerAction,
  sharedSelectionTrackerAction,
} from '@/engine/modules/editor/atom.actions';
import { FocusType } from '@/engine/modules/editor/state';
import {
  moveMemoAction,
  resizeMemoAction,
} from '@/engine/modules/memo/atom.actions';
import { streamZoomLevelAction } from '@/engine/modules/settings/atom.actions';
import {
  addTableAction,
  changeTableColorAction,
  moveTableAction,
} from '@/engine/modules/table/atom.actions';
import { bufferCircuitBreaker } from '@/engine/rx-operators/bufferCircuitBreaker';
import { flushOnNotifier } from '@/engine/rx-operators/flushOnNotifier';

/**
 * The compressor of editors built before the registers, held to the cases the
 * shipping compressor passed before it sent moves as absolute positions, so
 * the copy keeps their wire as it was.
 */
const sharedStreamActionsCompressor = createLegacyStreamActionsCompressor();

function createHarness() {
  const source$ = Subject.make<Array<AnyAction>>();
  const emitted: Array<Array<AnyAction>> = [];
  source$
    .through(sharedStreamActionsCompressor)
    .subscribe(actions => emitted.push(actions));
  return { source$, emitted };
}

describe('the legacy compressor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes a plain change action straight through', () => {
    const { source$, emitted } = createHarness();
    const add = addTableAction({
      id: 't1',
      ui: { x: 0, y: 0, zIndex: 1 },
    });

    source$.push([add]);

    expect(emitted).toEqual([[add]]);
  });

  it('compresses a throttled window of shared mouse trackers down to the last one', () => {
    const { source$, emitted } = createHarness();

    source$.push([sharedMouseTrackerAction({ x: 1, y: 1 })]);
    expect(emitted).toEqual([[sharedMouseTrackerAction({ x: 1, y: 1 })]]);

    source$.push([sharedMouseTrackerAction({ x: 2, y: 2 })]);
    source$.push([sharedMouseTrackerAction({ x: 3, y: 3 })]);
    expect(emitted).toHaveLength(1);

    vi.advanceTimersByTime(100);

    expect(emitted).toEqual([
      [sharedMouseTrackerAction({ x: 1, y: 1 })],
      [sharedMouseTrackerAction({ x: 3, y: 3 })],
    ]);
  });

  it('delivers the last action of a burst instead of stranding it in the buffer', () => {
    const { source$, emitted } = createHarness();

    source$.push([sharedMouseTrackerAction({ x: 1, y: 1 })]);
    source$.push([sharedMouseTrackerAction({ x: 2, y: 2 })]);
    source$.push([sharedMouseTrackerAction({ x: 3, y: 3 })]);

    vi.advanceTimersByTime(1000);

    expect(emitted.at(-1)).toEqual([sharedMouseTrackerAction({ x: 3, y: 3 })]);
  });

  it('delivers a terminal shared focus action so a peer never keeps a stale marker', () => {
    const { source$, emitted } = createHarness();
    const move = sharedFocusTrackerAction({
      focus: {
        tableId: 't1',
        columnId: 'c1',
        focusType: FocusType.columnName,
      },
    });
    const clear = sharedFocusTrackerAction({ focus: null });

    source$.push([move]);
    source$.push([clear]);

    vi.advanceTimersByTime(1000);

    expect(emitted.at(-1)).toEqual([clear]);
  });

  it('delivers a terminal shared drag select action so a peer never keeps a phantom marquee', () => {
    const { source$, emitted } = createHarness();
    const drag = sharedDragSelectTrackerAction({
      rect: { x: 10, y: 20, w: 200, h: 100 },
    });
    const clear = sharedDragSelectTrackerAction({ rect: null });

    source$.push([drag]);
    source$.push([clear]);

    vi.advanceTimersByTime(1000);

    expect(emitted.at(-1)).toEqual([clear]);
  });

  it('groups every shared tracker by its own type, so a regroup alias over them would drop whole presence channels', () => {
    const { source$, emitted } = createHarness();
    const focus1 = sharedFocusTrackerAction({
      focus: { tableId: 't1', columnId: null, focusType: FocusType.tableName },
    });
    const focus2 = sharedFocusTrackerAction({
      focus: {
        tableId: 't1',
        columnId: 'c1',
        focusType: FocusType.columnName,
      },
    });
    const selection1 = sharedSelectionTrackerAction({ selectedIds: ['t1'] });
    const selection2 = sharedSelectionTrackerAction({
      selectedIds: ['m1', 't1'],
    });
    const dragSelect1 = sharedDragSelectTrackerAction({
      rect: { x: 0, y: 0, w: 10, h: 10 },
    });
    const dragSelect2 = sharedDragSelectTrackerAction({
      rect: { x: 0, y: 0, w: 20, h: 20 },
    });

    source$.push([
      sharedMouseTrackerAction({ x: 1, y: 1 }),
      focus1,
      selection1,
      dragSelect1,
      sharedMouseTrackerAction({ x: 2, y: 2 }),
      focus2,
      selection2,
      dragSelect2,
    ]);

    vi.advanceTimersByTime(100);

    expect(emitted).toEqual([
      [sharedMouseTrackerAction({ x: 2, y: 2 })],
      [focus2],
      [selection2],
      [dragSelect2],
    ]);
  });

  it('accumulates buffered table moves into a single redo action', () => {
    const { source$, emitted } = createHarness();

    source$.push([
      moveTableAction({ ids: ['t1'], movementX: 30, movementY: 10 }),
    ]);
    source$.push([
      moveTableAction({ ids: ['t1'], movementX: 20, movementY: 5 }),
    ]);
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(200);

    expect(emitted).toEqual([
      [moveTableAction({ ids: ['t1'], movementX: 50, movementY: 15 })],
    ]);
  });

  it('keeps the raw actions when the stream produced no history redo actions', () => {
    const { source$, emitted } = createHarness();
    const tinyMove = moveTableAction({
      ids: ['t1'],
      movementX: 1,
      movementY: 1,
    });

    source$.push([tinyMove]);
    vi.advanceTimersByTime(200);

    expect(emitted).toEqual([[tinyMove]]);
  });

  it('regroups table and memo moves into one @@move batch', () => {
    const { source$, emitted } = createHarness();

    source$.push([
      moveTableAction({ ids: ['t1'], movementX: 30, movementY: 0 }),
      moveMemoAction({ ids: ['m1'], movementX: 0, movementY: 40 }),
    ]);

    vi.advanceTimersByTime(200);

    expect(emitted).toEqual([
      [
        moveTableAction({ ids: ['t1'], movementX: 30, movementY: 0 }),
        moveMemoAction({ ids: ['m1'], movementX: 0, movementY: 40 }),
      ],
    ]);
  });

  it('sums stream zoom levels regrouped under @@scroll', () => {
    const { source$, emitted } = createHarness();

    source$.push([streamZoomLevelAction({ value: 0.1 })]);
    source$.push([streamZoomLevelAction({ value: 0.2 })]);

    vi.advanceTimersByTime(200);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toHaveLength(1);
    expect(emitted[0][0].type).toBe(streamZoomLevelAction.type);
    expect(emitted[0][0].payload.value).toBeCloseTo(0.3, 10);
  });

  it('separates a plain action from the buffered stream actions in one batch', () => {
    const { source$, emitted } = createHarness();
    const add = addTableAction({
      id: 't1',
      ui: { x: 0, y: 0, zIndex: 1 },
    });

    source$.push([
      moveTableAction({ ids: ['t1'], movementX: 30, movementY: 0 }),
      add,
    ]);

    expect(emitted).toEqual([[add]]);

    vi.advanceTimersByTime(200);

    expect(emitted).toEqual([
      [add],
      [moveTableAction({ ids: ['t1'], movementX: 30, movementY: 0 })],
    ]);
  });

  it('propagates errors from the source', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const err = new Error('boom');
    const onError = vi.fn();
    source$
      .tap(() => {
        throw err;
      })
      .through(sharedStreamActionsCompressor)
      .subscribe({ terminate: onError });

    source$.push([]);

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      Exit.fail(Exit.unknownError(err))
    );
  });
});

describe('the legacy compressor versions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the redo action the stream handler builds, which carries no version', () => {
    const { source$, emitted } = createHarness();

    source$.push([
      {
        ...changeTableColorAction({ id: 't1', color: '#f00', prevColor: '' }),
        version: 5,
      },
    ]);
    source$.push([
      {
        ...changeTableColorAction({
          id: 't1',
          color: '#0f0',
          prevColor: '#f00',
        }),
        version: 6,
      },
    ]);
    vi.advanceTimersByTime(200);

    expect(emitted).toEqual([
      [changeTableColorAction({ id: 't1', color: '#0f0', prevColor: '' })],
    ]);
    expect(emitted[0][0]).not.toHaveProperty('version');
  });

  it.each([
    [
      'a lone memo.resize',
      resizeMemoAction({ id: 'm1', x: 0, y: 0, width: 120, height: 80 }),
    ],
    [
      'a table.move under the move threshold',
      moveTableAction({ ids: ['t1'], movementX: 1, movementY: 1 }),
    ],
  ])(
    'lets %s through with its version when the handler builds nothing',
    (_, action) => {
      const { source$, emitted } = createHarness();
      const versioned = { ...action, version: 7 };

      source$.push([versioned]);
      vi.advanceTimersByTime(200);

      expect(emitted).toEqual([[versioned]]);
      expect(emitted[0][0].version).toBe(7);
    }
  );
});

describe('createLegacyStreamActionsCompressor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createNotifiedHarness() {
    const notifier$ = Subject.make<void>();
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(createLegacyStreamActionsCompressor(flushOnNotifier(notifier$)))
      .subscribe(actions => emitted.push(actions));
    return { notifier$, source$, emitted };
  }

  it('waits out the same 200 ms quiet period as the editor instance when given no operator', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(createLegacyStreamActionsCompressor())
      .subscribe(actions => emitted.push(actions));

    source$.push([
      moveTableAction({ ids: ['t1'], movementX: 30, movementY: 0 }),
    ]);
    vi.advanceTimersByTime(199);
    expect(emitted).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(emitted).toEqual([
      [moveTableAction({ ids: ['t1'], movementX: 30, movementY: 0 })],
    ]);
  });

  it('closes an edit stream when the notifier fires instead of after a quiet period', () => {
    const { notifier$, source$, emitted } = createNotifiedHarness();

    source$.push([
      moveTableAction({ ids: ['t1'], movementX: 30, movementY: 10 }),
    ]);
    source$.push([
      moveTableAction({ ids: ['t1'], movementX: 20, movementY: 5 }),
    ]);
    vi.advanceTimersByTime(10_000);
    expect(emitted).toEqual([]);

    notifier$.push();

    expect(emitted).toEqual([
      [moveTableAction({ ids: ['t1'], movementX: 50, movementY: 15 })],
    ]);
  });

  it('keeps the presence throttle on its own timer', () => {
    const { notifier$, source$, emitted } = createNotifiedHarness();

    source$.push([sharedMouseTrackerAction({ x: 1, y: 1 })]);
    source$.push([sharedMouseTrackerAction({ x: 2, y: 2 })]);
    notifier$.push();
    expect(emitted).toEqual([[sharedMouseTrackerAction({ x: 1, y: 1 })]]);

    vi.advanceTimersByTime(100);

    expect(emitted).toEqual([
      [sharedMouseTrackerAction({ x: 1, y: 1 })],
      [sharedMouseTrackerAction({ x: 2, y: 2 })],
    ]);
  });

  // The shared store stacks two compressors around its circuit breaker on one
  // notifier and sends two ticks per flush; this measures what the pipe needs.
  it.each([
    [
      'table.changeColor',
      changeTableColorAction({ id: 't1', color: '#f00', prevColor: '' }),
    ],
    [
      'memo.resize',
      resizeMemoAction({ id: 'm1', x: 0, y: 0, width: 120, height: 80 }),
    ],
  ])(
    'drains %s through two compressors behind a breaker within two ticks, and no further tick sends anything',
    (_, action) => {
      const notifier$ = Subject.make<void>();
      const opening$ = Subject.make<void>();
      const compressor = createLegacyStreamActionsCompressor(
        flushOnNotifier(notifier$)
      );
      const source$ = Subject.make<Array<AnyAction>>();
      const emitted: Array<Array<AnyAction>> = [];
      source$
        .through(compressor)
        .through(bufferCircuitBreaker(opening$, Subject.make<void>()))
        .through(compressor)
        .subscribe(actions => emitted.push(actions));
      opening$.push();

      source$.push([action]);
      let ticks = 0;
      while (!emitted.length && ticks < 10) {
        notifier$.push();
        ticks++;
      }
      notifier$.push();
      notifier$.push();

      expect(ticks).toBeGreaterThan(0);
      expect(ticks).toBeLessThanOrEqual(2);
      expect(emitted).toHaveLength(1);
      expect(emitted[0].map(({ type }) => type)).toEqual([action.type]);
    }
  );
});
