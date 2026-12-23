import { Exit, Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { describe, expect, it, vi } from 'vite-plus/test';

import {
  ChangeActionTypes,
  EditStateOpenActionTypes,
  ReadonlyIgnoreActionTypes,
  ViewIgnoreActionTypes,
} from '@/engine/actions';
import { SceneView, ViewKind } from '@/engine/modules/editor/state';
import { createSceneView } from '@/engine/modules/editor/view';
import { viewIgnoreFilter } from '@/engine/rx-operators/viewIgnoreFilter';
import { Tag } from '@/engine/tag';

const action = (type: string, tags?: number): AnyAction => ({
  type,
  payload: {},
  ...(tags === undefined ? {} : { tags }),
});

const openView = () => createSceneView(ViewKind.flow, ['t1']);

function pipe(getActiveView: () => SceneView | null, passTags?: number[]) {
  const source$ = Subject.make<Array<AnyAction>>();
  const emitted: Array<Array<AnyAction>> = [];
  source$
    .through(viewIgnoreFilter(getActiveView, passTags))
    .subscribe(actions => emitted.push(actions));
  return { source$, emitted };
}

describe('ViewIgnoreActionTypes', () => {
  it('names sixty-four edits, the readonly list less the two document replacements', () => {
    expect(ViewIgnoreActionTypes).toHaveLength(64);
    expect(new Set(ViewIgnoreActionTypes).size).toBe(
      ViewIgnoreActionTypes.length
    );
    expect(ViewIgnoreActionTypes).toEqual(
      ReadonlyIgnoreActionTypes.filter(
        type => type !== 'editor.loadJson' && type !== 'editor.clear'
      )
    );
  });

  it('takes nothing from what a readonly editor also refuses', () => {
    for (const type of EditStateOpenActionTypes) {
      expect(ViewIgnoreActionTypes).not.toContain(type);
    }
  });

  it('holds every edit of the document', () => {
    for (const type of [
      'table.add',
      'table.move',
      'table.remove',
      'table.changeColor',
      'column.add',
      'column.changeName',
      'relationship.add',
      'memo.add',
      'settings.changeShow',
      'settings.changeDatabaseName',
      'settings.changeDDLScript',
    ]) {
      expect(ViewIgnoreActionTypes).toContain(type);
    }
  });

  it('lets the placements, the tab and the document replacements through', () => {
    for (const type of [
      'settings.scrollTo',
      'settings.streamScrollTo',
      'settings.changeZoomLevel',
      'settings.streamZoomLevel',
      'settings.changeCanvasType',
      'editor.loadJson',
      'editor.clear',
      'editor.select',
      'editor.viewOpen',
      'editor.viewClose',
      'editor.viewScrollTo',
    ]) {
      expect(ViewIgnoreActionTypes).not.toContain(type);
    }
    expect(ChangeActionTypes).toContain('editor.loadJson');
    expect(ChangeActionTypes).toContain('editor.clear');
  });
});

describe('viewIgnoreFilter', () => {
  it('passes every action through, same array, while no view is active', () => {
    const { source$, emitted } = pipe(() => null);
    const batch = [action('table.add'), action('editor.select')];

    source$.push(batch);

    expect(emitted).toEqual([batch]);
    expect(emitted[0]).toBe(batch);
  });

  // AC-48
  it('drops the document edits while a view is active and keeps the rest', () => {
    const { source$, emitted } = pipe(openView);
    const select = action('editor.select');
    const canvasType = action('settings.changeCanvasType');
    const viewScroll = action('editor.viewScrollTo');

    source$.push([
      action('table.add'),
      select,
      action('column.changeName'),
      canvasType,
      action('relationship.add'),
      viewScroll,
      action('table.changeColor'),
    ]);

    expect(emitted).toEqual([[select, canvasType, viewScroll]]);
  });

  it('lets the Flow tab raise a table, a memo or a group, which writes no document', () => {
    const { source$, emitted } = pipe(openView);
    const raises = [
      action('table.changeZIndex'),
      action('memo.changeZIndex'),
      action('tableGroup.changeZIndex'),
    ];

    source$.push([action('table.move'), ...raises]);

    expect(emitted).toEqual([raises]);
  });

  it('lets a document replacement through while a view is active', () => {
    const { source$, emitted } = pipe(openView);
    const load = action('editor.loadJson');
    const clear = action('editor.clear');

    source$.push([action('table.add'), load, clear]);

    expect(emitted).toEqual([[load, clear]]);
  });

  it('does not emit when a view removes every action', () => {
    const { source$, emitted } = pipe(openView);

    source$.push([action('table.add'), action('memo.add')]);

    expect(emitted).toEqual([]);
  });

  it('lets a dropped action through when it carries a pass tag', () => {
    const { source$, emitted } = pipe(openView, [Tag.shared]);
    const shared = action('table.add', Tag.shared);
    const sharedAndFollowing = action('column.add', Tag.shared | Tag.following);
    const localOnly = action('table.add', Tag.following);
    const untagged = action('table.add');

    source$.push([shared, sharedAndFollowing, localOnly, untagged]);

    expect(emitted).toEqual([[shared, sharedAndFollowing]]);
  });

  it('drops a shared edit when no pass tag is given, as the history side does', () => {
    const { source$, emitted } = pipe(openView);

    source$.push([action('table.add', Tag.shared)]);

    expect(emitted).toEqual([]);
  });

  it('re-reads the active view on every emission', () => {
    let view: SceneView | null = null;
    const { source$, emitted } = pipe(() => view);

    source$.push([action('table.add')]);
    view = openView();
    source$.push([action('table.add')]);
    view = null;
    source$.push([action('table.add')]);

    expect(emitted).toEqual([[action('table.add')], [action('table.add')]]);
  });

  it('propagates errors and completion', () => {
    const error$ = Subject.make<Array<AnyAction>>();
    const err = new Error('boom');
    const onError = vi.fn();
    error$
      .tap(() => {
        throw err;
      })
      .through(viewIgnoreFilter(openView))
      .subscribe({ terminate: onError });

    error$.push([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      Exit.fail(Exit.unknownError(err))
    );

    const complete$ = Subject.make<Array<AnyAction>>();
    const onComplete = vi.fn();
    complete$
      .through(viewIgnoreFilter(openView))
      .subscribe({ terminate: onComplete });
    complete$.terminate(Exit.success);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(Exit.success);
  });
});
