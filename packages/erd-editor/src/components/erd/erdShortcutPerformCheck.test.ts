import { Exit, Subject } from '@dineug/fx';
import { describe, expect, it, vi } from 'vite-plus/test';

import { createTestAppContext } from '@/__test-utils__/index';
import { erdShortcutPerformCheck } from '@/components/erd/erdShortcutPerformCheck';
import { Open } from '@/constants/open';
import { CanvasType } from '@/constants/schema';
import { RootState } from '@/engine/state';

type MutableState = {
  editor: { openMap: Record<string, boolean> };
  settings: { canvasType: string };
};

function createState(
  openMap: Record<string, boolean> = {},
  canvasType: string = CanvasType.ERD
) {
  const state = {
    editor: { openMap },
    settings: { canvasType },
  };

  return state as MutableState & RootState;
}

describe('erdShortcutPerformCheck', () => {
  it('lets values through while the ERD canvas has no overlay open', () => {
    const source$ = Subject.make<string>();
    const next = vi.fn();

    source$.through(erdShortcutPerformCheck(createState())).subscribe(next);
    source$.push('a');
    source$.push('b');

    expect(next).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenNthCalledWith(1, 'a');
    expect(next).toHaveBeenNthCalledWith(2, 'b');
  });

  it('blocks values when the canvas type is not the ERD canvas', () => {
    const source$ = Subject.make<string>();
    const next = vi.fn();

    source$
      .through(erdShortcutPerformCheck(createState({}, CanvasType.schemaSQL)))
      .subscribe(next);
    source$.push('a');

    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    Open.automaticTablePlacement,
    Open.tableProperties,
    Open.search,
    Open.diffViewer,
    Open.timeTravel,
    Open.exportImage,
    Open.mapColumns,
  ])('blocks values while %s is open', open => {
    const source$ = Subject.make<string>();
    const next = vi.fn();

    source$
      .through(erdShortcutPerformCheck(createState({ [open]: true })))
      .subscribe(next);
    source$.push('a');

    expect(next).not.toHaveBeenCalled();
  });

  it('ignores overlays that do not gate the erd shortcuts', () => {
    const source$ = Subject.make<string>();
    const next = vi.fn();

    source$
      .through(
        erdShortcutPerformCheck(createState({ [Open.themeBuilder]: true }))
      )
      .subscribe(next);
    source$.push('a');

    expect(next).toHaveBeenCalledWith('a');
  });

  it('re-reads the state on every emission instead of capturing it once', () => {
    const state = createState();
    const source$ = Subject.make<string>();
    const next = vi.fn();

    source$.through(erdShortcutPerformCheck(state)).subscribe(next);

    source$.push('before');
    state.editor.openMap[Open.search] = true;
    source$.push('blocked');
    state.editor.openMap[Open.search] = false;
    source$.push('after');

    expect(next.mock.calls.flat()).toEqual(['before', 'after']);
  });

  it('forwards errors from the source', () => {
    const source$ = Subject.make<string, Error>();
    const terminate = vi.fn();
    const failure = new Error('boom');

    source$
      .through(erdShortcutPerformCheck(createState()))
      .subscribe({ next: () => {}, terminate });
    source$.terminate(Exit.fail(failure));

    expect(terminate).toHaveBeenCalledExactlyOnceWith(Exit.fail(failure));
  });

  it('forwards completion from the source', () => {
    const source$ = Subject.make<string>();
    const terminate = vi.fn();

    source$
      .through(erdShortcutPerformCheck(createState()))
      .subscribe({ next: () => {}, terminate });
    source$.terminate(Exit.success);

    expect(terminate).toHaveBeenCalledExactlyOnceWith(Exit.success);
  });

  it('works against a real store state which defaults to the ERD canvas', () => {
    const app = createTestAppContext();
    const source$ = Subject.make<number>();
    const next = vi.fn();

    source$.through(erdShortcutPerformCheck(app.store.state)).subscribe(next);
    source$.push(1);

    expect(app.store.state.settings.canvasType).toBe(CanvasType.ERD);
    expect(next).toHaveBeenCalledWith(1);

    app.store.state.editor.openMap[Open.tableProperties] = true;
    source$.push(2);

    expect(next).toHaveBeenCalledTimes(1);

    app.store.destroy();
  });
});
