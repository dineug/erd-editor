import { Exit, Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { describe, expect, it, vi } from 'vite-plus/test';

import { Open } from '@/constants/open';
import {
  EditStateOpenActionTypes,
  opensEditDialog,
  ReadonlyIgnoreActionTypes,
} from '@/engine/actions';
import { readonlyIgnoreFilter } from '@/engine/rx-operators/readonlyIgnoreFilter';
import { Tag } from '@/engine/tag';

const action = (type: string, tags?: number): AnyAction => ({
  type,
  payload: {},
  ...(tags === undefined ? {} : { tags }),
});

const openMap = (payload: Record<string, boolean>, tags?: number) => ({
  ...action('editor.changeOpenMap', tags),
  payload,
});

/** A readonly filter as the editor element's store builds it, and what it lets through. */
function editorPipe(readonly = () => true) {
  const source$ = Subject.make<Array<AnyAction>>();
  const emitted: Array<Array<AnyAction>> = [];
  source$
    .through(
      readonlyIgnoreFilter(
        readonly,
        [Tag.shared],
        EditStateOpenActionTypes,
        opensEditDialog
      )
    )
    .subscribe(actions => emitted.push(actions));
  return { source$, emitted };
}

const CLOSING_TYPES = [
  'editor.editTableEnd',
  'editor.editMemoEnd',
  'editor.editTableGroupEnd',
  'editor.drawEndRelationship',
  'editor.focusTableEnd',
  'editor.unselectAll',
  'editor.changeHandTool',
];

const RAISING_TYPES = [
  'table.changeZIndex',
  'memo.changeZIndex',
  'tableGroup.changeZIndex',
];

// table.add mutates the document, so it is blocked in readonly mode.
const BLOCKED = 'table.add';
// zoom / scroll style actions are deliberately excluded from the ignore list.
const ALLOWED = 'settings.changeZoomLevel';

describe('readonlyIgnoreFilter', () => {
  it('exposes an ignore list that excludes viewport-only settings actions', () => {
    expect(ReadonlyIgnoreActionTypes).toContain(BLOCKED);
    expect(ReadonlyIgnoreActionTypes).not.toContain(ALLOWED);
  });

  it('passes every action through when not readonly', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(readonlyIgnoreFilter(() => false))
      .subscribe(actions => emitted.push(actions));

    const batch = [
      action(BLOCKED),
      action(ALLOWED),
      action('editor.selectAll'),
    ];
    source$.push(batch);

    expect(emitted).toEqual([batch]);
    expect(emitted[0]).toBe(batch);
  });

  it('drops document-changing actions when readonly', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(readonlyIgnoreFilter(() => true))
      .subscribe(actions => emitted.push(actions));

    const allowed = action(ALLOWED);
    source$.push([action(BLOCKED), allowed]);

    expect(emitted).toEqual([[allowed]]);
  });

  it('does not emit when readonly removes every action', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(readonlyIgnoreFilter(() => true))
      .subscribe(actions => emitted.push(actions));

    source$.push([action(BLOCKED), action('memo.add')]);

    expect(emitted).toEqual([]);
  });

  it('lets a blocked action through when it carries a pass tag', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(readonlyIgnoreFilter(() => true, [Tag.shared]))
      .subscribe(actions => emitted.push(actions));

    const shared = action(BLOCKED, Tag.shared);
    const localOnly = action(BLOCKED, Tag.following);
    const untagged = action(BLOCKED);
    source$.push([shared, localOnly, untagged]);

    expect(emitted).toEqual([[shared]]);
  });

  it('re-reads the readonly flag on every emission', () => {
    let readonly = false;
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(readonlyIgnoreFilter(() => readonly))
      .subscribe(actions => emitted.push(actions));

    source$.push([action(BLOCKED)]);
    readonly = true;
    source$.push([action(BLOCKED)]);
    readonly = false;
    source$.push([action(BLOCKED)]);

    expect(emitted).toEqual([[action(BLOCKED)], [action(BLOCKED)]]);
  });

  it('drops each extra type it is given, and only while readonly', () => {
    let readonly = true;
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(readonlyIgnoreFilter(() => readonly, [], ['editor.select']))
      .subscribe(actions => emitted.push(actions));

    const zoom = action(ALLOWED);
    source$.push([action('editor.select'), action(BLOCKED), zoom]);
    readonly = false;
    const writable = [action('editor.select'), action(BLOCKED)];
    source$.push(writable);

    expect(emitted).toEqual([[zoom], writable]);
  });

  it('drops each action the extra predicate names, beside its lists', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    const named = action('editor.select');
    named.payload = { drop: true };
    source$
      .through(
        readonlyIgnoreFilter(
          () => true,
          [],
          [],
          ({ payload }) => payload?.drop === true
        )
      )
      .subscribe(actions => emitted.push(actions));

    const kept = action('editor.select');
    source$.push([named, action(BLOCKED), kept]);

    expect(emitted).toEqual([[kept]]);
  });

  it('keeps every action that opens an edit without the extra list', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(readonlyIgnoreFilter(() => true, [Tag.shared]))
      .subscribe(actions => emitted.push(actions));

    const batch = [
      ...EditStateOpenActionTypes.map(type => action(type)),
      openMap({ [Open.mapColumns]: true }),
    ];
    source$.push(batch);

    expect(emitted).toEqual([batch]);
  });

  describe('as the editor element builds it', () => {
    it.each(EditStateOpenActionTypes)('drops %s while readonly', type => {
      const { source$, emitted } = editorPipe();
      const zoom = action(ALLOWED);

      source$.push([action(type), zoom]);

      expect(emitted).toEqual([[zoom]]);
    });

    it('lets each action that closes an edit through, so turning readonly ends what is open', () => {
      const { source$, emitted } = editorPipe();
      const batch = CLOSING_TYPES.map(type => action(type));

      source$.push(batch);

      expect(emitted).toEqual([batch]);
    });

    it('lets a table, a memo or a group be raised, which writes no document', () => {
      const { source$, emitted } = editorPipe();
      const batch = RAISING_TYPES.map(type => action(type));

      source$.push(batch);

      expect(emitted).toEqual([batch]);
    });

    it.each([Open.mapColumns, Open.automaticTablePlacement, Open.timeTravel])(
      'drops the open map change that opens %s, and passes the one that closes it',
      key => {
        const { source$, emitted } = editorPipe();
        const close = openMap({ [key]: false });

        source$.push([openMap({ [key]: true }), close]);

        expect(emitted).toEqual([[close]]);
      }
    );

    it.each([Open.tableProperties, Open.diffViewer, Open.exportImage])(
      'lets the open map change that opens %s through, a dialog that only reads',
      key => {
        const { source$, emitted } = editorPipe();
        const open = openMap({ [key]: true });

        source$.push([open]);

        expect(emitted).toEqual([[open]]);
      }
    );

    it('drops an open map change that opens a dialog that writes beside one that reads', () => {
      const { source$, emitted } = editorPipe();
      const closeAll = openMap({
        [Open.mapColumns]: false,
        [Open.automaticTablePlacement]: false,
        [Open.timeTravel]: false,
      });

      source$.push([
        openMap({ [Open.tableProperties]: true, [Open.timeTravel]: true }),
        closeAll,
      ]);

      expect(emitted).toEqual([[closeAll]]);
    });

    it('lets a shared-tagged action through, an opening one included', () => {
      const { source$, emitted } = editorPipe();
      const sharedEdit = action('editor.editMemo', Tag.shared);
      const sharedOpen = openMap({ [Open.mapColumns]: true }, Tag.shared);
      const sharedChange = action(BLOCKED, Tag.shared);

      source$.push([
        sharedEdit,
        action('editor.editMemo', Tag.following),
        sharedOpen,
        sharedChange,
      ]);

      expect(emitted).toEqual([[sharedEdit, sharedOpen, sharedChange]]);
    });

    it('keeps every edit while the editor is writable', () => {
      const { source$, emitted } = editorPipe(() => false);
      const batch = [
        ...EditStateOpenActionTypes.map(type => action(type)),
        openMap({ [Open.mapColumns]: true }),
        action(BLOCKED),
      ];

      source$.push(batch);

      expect(emitted).toEqual([batch]);
      expect(emitted[0]).toBe(batch);
    });
  });

  it('propagates errors and completion', () => {
    const error$ = Subject.make<Array<AnyAction>>();
    const err = new Error('boom');
    const onError = vi.fn();
    error$
      .tap(() => {
        throw err;
      })
      .through(readonlyIgnoreFilter(() => true))
      .subscribe({ terminate: onError });

    error$.push([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      Exit.fail(Exit.unknownError(err))
    );

    const complete$ = Subject.make<Array<AnyAction>>();
    const onComplete = vi.fn();
    complete$
      .through(readonlyIgnoreFilter(() => true))
      .subscribe({ terminate: onComplete });
    complete$.terminate(Exit.success);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(Exit.success);
  });
});
