import { onMounted } from '@dineug/r-html';

import { useAppContext } from '@/components/appContext';
import { addTableGroupAndRename } from '@/components/erd/table-group/tableGroupName';
import { Open } from '@/constants/open';
import { RelationshipType } from '@/constants/schema';
import { ZOOM_RESET, ZOOM_STEP } from '@/constants/zoom';
import {
  changeDrawTableGroupAction,
  changeHandToolAction,
  changeOpenMapAction,
  changeZenModeAction,
  drawEndRelationshipAction,
  editMemoEndAction,
  editTableAction,
  editTableEndAction,
  editTableGroupEndAction,
  focusMoveTableAction,
  selectAllAction,
  selectAllColumnAction,
} from '@/engine/modules/editor/atom.actions';
import {
  drawStartRelationshipAction$,
  focusMoveTableAction$,
  pasteEntitiesAction$,
  removeSelectedAction$,
  unselectAllAction$,
} from '@/engine/modules/editor/generator.actions';
import {
  hasMoveKeys,
  isEditingMemo,
  isEditingText,
  MoveKey,
  SelectType,
} from '@/engine/modules/editor/state';
import {
  getFocusedColumnIds,
  getRemovableColumns,
} from '@/engine/modules/editor/utils/focus';
import {
  focusCentersOf,
  focusFlowTableAction$,
} from '@/engine/modules/editor/view.generator.actions';
import { addMemoAction$ } from '@/engine/modules/memo/generator.actions';
import {
  changeZoomLevelAction$,
  streamZoomLevelAction$,
} from '@/engine/modules/settings/generator.actions';
import {
  addTableAction$,
  pasteTableAction$,
} from '@/engine/modules/table/generator.actions';
import {
  addColumnAction$,
  changeColumnsPrimaryKeyAction$,
  isToggleColumnTypes,
  removeColumnAction$,
  toggleColumnValueAction$,
} from '@/engine/modules/table-column/generator.actions';
import { addTableGroupFromTablesAction$ } from '@/engine/modules/table-group/generator.actions';
import { useUnmounted } from '@/hooks/useUnmounted';
import { Column, Ctx } from '@/internal-types';
import { arrayHas } from '@/utils/arrayHas';
import { openTablePropertiesAction } from '@/utils/emitter';
import { focusEvent, forceFocusEvent } from '@/utils/internalEvents';
import { isComposing, KeyBindingName } from '@/utils/keyboard-shortcut';
import { isMemoShown } from '@/utils/memo';
import { fromCopy } from '@/utils/rx-operators/fromCopy';
import { fromPaste } from '@/utils/rx-operators/fromPaste';
import {
  columnsCopyToPayload,
  entitiesCopyToPayload,
  entitiesToHtmlTable,
  entitiesToTsv,
  payloadToHtml,
  tableCopyToHtml,
  tableCopyToText,
} from '@/utils/table-clipboard/copy';
import {
  payloadToColumns,
  readClipboardPayload,
  tablePasteFromHtmlToColumns,
  tablePasteFromTextToColumns,
} from '@/utils/table-clipboard/paste';
import { CLIPBOARD_MIME, PayloadKind } from '@/utils/table-clipboard/payload';
import { isTableGroupShown } from '@/utils/tableGroup';
import { isEditableTarget, isHighLevelTable } from '@/utils/validation';

import { erdShortcutPerformCheck } from './erdShortcutPerformCheck';

const isRelationshipKeyBindingName = arrayHas<string>([
  KeyBindingName.relationshipZeroOne,
  KeyBindingName.relationshipZeroN,
  KeyBindingName.relationshipOneOnly,
  KeyBindingName.relationshipOneN,
]);

const keyBindingNameToRelationshipType: Record<string, number> = {
  [KeyBindingName.relationshipZeroOne]: RelationshipType.ZeroOne,
  [KeyBindingName.relationshipZeroN]: RelationshipType.ZeroN,
  [KeyBindingName.relationshipOneOnly]: RelationshipType.OneOnly,
  [KeyBindingName.relationshipOneN]: RelationshipType.OneN,
};

/**
 * The chords a readonly reader's keys skip: each adds, removes or edits, arms
 * a draw or the hand, or selects past what a jump left. The store's filter
 * drops the writes alone, never the select or focus a chord sends after them.
 */
const isEditKeyBindingName = arrayHas<string>([
  KeyBindingName.edit,
  KeyBindingName.addTable,
  KeyBindingName.addColumn,
  KeyBindingName.addMemo,
  KeyBindingName.addTableGroup,
  KeyBindingName.groupSelectedTables,
  KeyBindingName.removeTable,
  KeyBindingName.removeColumn,
  KeyBindingName.removeSelection,
  KeyBindingName.primaryKey,
  KeyBindingName.selectAllTable,
  KeyBindingName.selectAllColumn,
  KeyBindingName.relationshipZeroOne,
  KeyBindingName.relationshipZeroN,
  KeyBindingName.relationshipOneOnly,
  KeyBindingName.relationshipOneN,
  KeyBindingName.handTool,
]);

export function useErdShortcut(ctx: Ctx) {
  const app = useAppContext(ctx);
  const { addUnsubscribe } = useUnmounted();

  let lastCopyId: string | null = null;
  let pasteRound = 0;

  const nextRound = (copyId: string) => {
    if (copyId !== lastCopyId) {
      lastCopyId = copyId;
      pasteRound = 0;
    }
    return ++pasteRound;
  };

  /**
   * Focus-ring traversal, the grid's own reading of the arrows and of Tab. A
   * memo body editor stands in front of no grid, and an IME composition is not
   * finished, so while either holds the keyboard these keys are not the grid's.
   */
  const handleKeydown = (event: KeyboardEvent) => {
    const { store } = app.value;
    const { editor, settings } = store.state;
    const showHighLevelTable = isHighLevelTable(settings.zoomLevel);

    if (showHighLevelTable || isEditingMemo(editor) || isComposing(event)) {
      return;
    }

    if (
      editor.focusTable &&
      !editor.focusTable.edit &&
      event.key !== MoveKey.Tab &&
      hasMoveKeys(event.key)
    ) {
      // Shift adds each column reached to the selection, which a reader's
      // keys never widen past what a jump left, so its arrows only move.
      store.dispatch(
        focusMoveTableAction({
          moveKey: event.key,
          shiftKey: event.shiftKey && !store.getReadonly(),
        })
      );
    }

    // Tab opens the next cell's editor, past the last one a new column, so a
    // reader's goes on to the page unprevented, as in the read-only view.
    if (
      editor.focusTable &&
      event.key === MoveKey.Tab &&
      !store.getReadonly()
    ) {
      event.preventDefault();
      store.dispatch(focusMoveTableAction$(event.key, event.shiftKey));

      setTimeout(() => {
        if (
          !editor.focusTable ||
          isToggleColumnTypes(editor.focusTable.focusType)
        ) {
          return;
        }

        store.dispatch(editTableAction());
      }, 1);
    }
  };

  const handleShortcut = ({
    type,
    event,
  }: {
    type: KeyBindingName;
    event: KeyboardEvent;
  }) => {
    const { store, emitter } = app.value;
    const { editor, settings } = store.state;
    const showHighLevelTable = isHighLevelTable(settings.zoomLevel);

    if (store.getReadonly() && isEditKeyBindingName(type)) return;

    if (!isEditingText(editor)) {
      type === KeyBindingName.addTable && store.dispatch(addTableAction$());
      type === KeyBindingName.addColumn && store.dispatch(addColumnAction$());
      // A memo added while memos are hidden could be neither seen nor ended.
      type === KeyBindingName.addMemo &&
        isMemoShown(store.state) &&
        store.dispatch(addMemoAction$());

      // A group comes only where the menus offer one, while groups are shown.
      // The draw's chord toggles it, as a notation's does.
      if (isTableGroupShown(store.state)) {
        type === KeyBindingName.addTableGroup &&
          store.dispatch(
            changeDrawTableGroupAction({ value: !editor.drawTableGroup })
          );
        type === KeyBindingName.groupSelectedTables &&
          addTableGroupAndRename(store, addTableGroupFromTablesAction$());
      }

      type === KeyBindingName.selectAllTable &&
        store.dispatch(selectAllAction());

      if (isRelationshipKeyBindingName(type)) {
        const relationshipType = keyBindingNameToRelationshipType[type];
        store.dispatch(drawStartRelationshipAction$(relationshipType));
      }

      if (type === KeyBindingName.removeTable) {
        ctx.host.dispatchEvent(focusEvent());
        store.dispatch(removeSelectedAction$());
      }

      // A held key removes once: the press after a column removal reaches the
      // column above it, or the table once the first column is gone.
      if (type === KeyBindingName.removeSelection && !event.repeat) {
        const columns = getRemovableColumns(store.state);
        ctx.host.dispatchEvent(focusEvent());
        store.dispatch(
          columns
            ? removeColumnAction$(columns.tableId, columns.columnIds)
            : removeSelectedAction$()
        );
      }

      if (type === KeyBindingName.tableProperties) {
        const selectedTable = Object.entries(editor.selectedMap).find(
          ([, type]) => type === SelectType.table
        );

        if (selectedTable) {
          emitter.emit(
            openTablePropertiesAction({ tableId: selectedTable[0] })
          );
          store.dispatch(changeOpenMapAction({ [Open.tableProperties]: true }));
        }
      }

      if (type === KeyBindingName.focusView) {
        store.dispatch(
          focusFlowTableAction$(focusCentersOf(editor.selectedMap))
        );
      }

      type === KeyBindingName.handTool &&
        store.dispatch(changeHandToolAction({ value: !editor.handTool }));
      type === KeyBindingName.zenMode &&
        store.dispatch(changeZenModeAction({ value: !editor.zenMode }));

      type === KeyBindingName.zoomIn &&
        store.dispatch(streamZoomLevelAction$(ZOOM_STEP));
      type === KeyBindingName.zoomOut &&
        store.dispatch(streamZoomLevelAction$(-ZOOM_STEP));
      // Absolute rather than a run of steps, so it holds the middle of the
      // screen the way the toolbar's own zoom does.
      type === KeyBindingName.zoomReset &&
        store.dispatch(changeZoomLevelAction$(ZOOM_RESET));
    }

    if (!showHighLevelTable && !isEditingMemo(editor)) {
      if (editor.focusTable && !editor.focusTable.edit) {
        type === KeyBindingName.selectAllColumn &&
          store.dispatch(selectAllColumnAction());

        if (
          type === KeyBindingName.removeColumn &&
          editor.focusTable.selectColumnIds.length
        ) {
          store.dispatch(
            removeColumnAction$(
              editor.focusTable.tableId,
              editor.focusTable.selectColumnIds
            )
          );
        }

        if (type === KeyBindingName.primaryKey && editor.focusTable.columnId) {
          store.dispatch(
            changeColumnsPrimaryKeyAction$(
              editor.focusTable.tableId,
              getFocusedColumnIds(store.state)
            )
          );
        }
      }

      if (editor.focusTable && type === KeyBindingName.edit) {
        const focusTable = editor.focusTable;

        if (focusTable.edit) {
          store.dispatch(editTableEndAction());
        } else if (
          focusTable.columnId &&
          isToggleColumnTypes(focusTable.focusType)
        ) {
          store.dispatch(
            toggleColumnValueAction$(
              focusTable.focusType,
              focusTable.tableId,
              focusTable.columnId
            )
          );
        } else {
          store.dispatch(editTableAction());
        }
      }
    }

    if (type === KeyBindingName.stop) {
      // An open editor or a draw takes the press alone, and the next one
      // unselects. Read before the host takes the focus, whose blur ends an
      // open editor on its own.
      const endsEdit =
        isEditingText(editor) ||
        Boolean(editor.drawRelationship) ||
        editor.drawTableGroup;
      ctx.host.dispatchEvent(forceFocusEvent());

      if (endsEdit) {
        // Spent here, so a host listening for Escape leaves it alone.
        event.preventDefault();
        store.dispatch(
          drawEndRelationshipAction(),
          changeDrawTableGroupAction({ value: false }),
          editTableEndAction(),
          editMemoEndAction(),
          editTableGroupEndAction()
        );
      } else {
        store.dispatch(drawEndRelationshipAction(), unselectAllAction$());
      }
    }

    type === KeyBindingName.undo && store.undo();
    type === KeyBindingName.redo && store.redo();
  };

  const handleCopy = (event: ClipboardEvent) => {
    const { store } = app.value;
    const { state } = store;
    const { editor, settings } = state;
    const showHighLevelTable = isHighLevelTable(settings.zoomLevel);

    if (showHighLevelTable || !event.clipboardData) return;
    if (editor.focusTable?.edit) return;
    if (isEditableTarget(event.target)) return;

    const focusTable = editor.focusTable;
    const payload =
      focusTable && focusTable.selectColumnIds.length !== 0
        ? columnsCopyToPayload(state)
        : entitiesCopyToPayload(state);
    if (!payload) return;

    event.preventDefault();
    event.clipboardData.clearData();

    if (payload.kind === PayloadKind.columns) {
      event.clipboardData.setData('text/plain', tableCopyToText(state));
      event.clipboardData.setData('text/html', tableCopyToHtml(state));
    } else {
      event.clipboardData.setData('text/plain', entitiesToTsv(payload, state));
      event.clipboardData.setData(
        'text/html',
        payloadToHtml(payload, entitiesToHtmlTable(payload, state))
      );
    }

    event.clipboardData.setData(CLIPBOARD_MIME, JSON.stringify(payload));
  };

  const handlePaste = (event: ClipboardEvent) => {
    const { store } = app.value;
    // A reader adds nothing, so the paste is left to the page as it came.
    if (store.getReadonly()) return;
    const { state } = store;
    const { editor, settings } = state;
    const showHighLevelTable = isHighLevelTable(settings.zoomLevel);
    if (showHighLevelTable || editor.focusTable?.edit || !event.clipboardData) {
      return;
    }
    if (isEditableTarget(event.target)) return;

    const result = readClipboardPayload(event.clipboardData);

    if (result.status === 'unsupported') {
      event.preventDefault();
      return;
    }

    if (result.status === 'ok' && result.payload.kind === PayloadKind.tables) {
      event.preventDefault();
      store.dispatch(
        pasteEntitiesAction$(result.payload, nextRound(result.payload.copyId))
      );
      return;
    }

    const selectedTables = Object.entries(editor.selectedMap).filter(
      ([, type]) => type === SelectType.table
    );
    if (selectedTables.length === 0) return;

    let columns: Column[] = [];

    if (result.status === 'ok') {
      columns = payloadToColumns(result.payload);
    } else {
      const html = event.clipboardData.getData('text/html');
      const text = event.clipboardData.getData('text/plain');

      if (html.trim()) {
        columns = tablePasteFromHtmlToColumns(state, html);
      } else if (text.trim()) {
        columns = tablePasteFromTextToColumns(state, text);
      }
    }

    if (columns.length === 0) return;

    event.preventDefault();
    store.dispatch(pasteTableAction$(columns));
  };

  onMounted(() => {
    const { store, keydown$, shortcut$, emitter } = app.value;

    addUnsubscribe(
      keydown$
        .through(erdShortcutPerformCheck(store.state))
        .subscribe(handleKeydown),
      shortcut$
        .through(erdShortcutPerformCheck(store.state))
        .subscribe(handleShortcut),
      fromCopy(emitter)
        .through(erdShortcutPerformCheck(store.state))
        .subscribe(handleCopy),
      fromPaste(emitter)
        .through(erdShortcutPerformCheck(store.state))
        .subscribe(handlePaste)
    );
  });
}
