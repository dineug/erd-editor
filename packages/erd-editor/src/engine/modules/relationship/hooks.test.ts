import { Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createTestAppContext } from '@/__test-utils__';
import {
  ColumnOption,
  Direction,
  LockSettingType,
  NameViewMode,
  Show,
  StartRelationshipType,
} from '@/constants/schema';
import { Clock } from '@/engine/clock';
import { type HookEffect, HookStore } from '@/engine/hooks';
import {
  addDictionaryAction,
  removeDictionaryAction,
  updateDictionaryAction,
} from '@/engine/modules/dictionary/atom.actions';
import {
  addIndexAction,
  changeIndexUniqueAction,
} from '@/engine/modules/index/atom.actions';
import {
  addIndexColumnAction,
  moveIndexColumnAction,
} from '@/engine/modules/index-column/atom.actions';
import { moveMemoAction } from '@/engine/modules/memo/atom.actions';
import {
  addRelationshipAction,
  changeRelationshipColumnsAction,
  removeRelationshipAction,
} from '@/engine/modules/relationship/atom.actions';
import { hooks } from '@/engine/modules/relationship/hooks';
import {
  changeLockSettingsAction,
  changeNameViewModeAction,
  changeShowAction,
} from '@/engine/modules/settings/atom.actions';
import {
  addTableAction,
  changeTableLogicalNameAction,
  moveTableAction,
  removeTableAction,
} from '@/engine/modules/table/atom.actions';
import {
  addColumnAction,
  changeColumnDomainAction,
  changeColumnLogicalNameAction,
  changeColumnNotNullAction,
  changeColumnPrimaryKeyAction,
  moveColumnAction,
  removeColumnAction,
} from '@/engine/modules/table-column/atom.actions';
import type { RxStore } from '@/engine/rx-store';
import { createStore, Store } from '@/engine/store';
import { Tag } from '@/engine/tag';
import { calcTableWidths, getWidthGeneration } from '@/utils/calcTable';
import { createRelationship } from '@/utils/collection/relationship.entity';
import { createTable } from '@/utils/collection/table.entity';
import { createColumn } from '@/utils/collection/tableColumn.entity';
import { getRoute } from '@/utils/draw-relationship';
import { tableToObjectPoint } from '@/utils/draw-relationship/calc';
import {
  collectObstacles,
  countBlocked,
} from '@/utils/draw-relationship/route';
import { relationshipSort } from '@/utils/draw-relationship/sort';

vi.mock('@/utils/draw-relationship/sort', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@/utils/draw-relationship/sort')>();
  return { ...actual, relationshipSort: vi.fn(actual.relationshipSort) };
});

const [identificationHook, startRelationshipHook, relationshipSortHook] =
  hooks.map(([, effect]) => effect) as [HookEffect, HookEffect, HookEffect];

const stores: Store[] = [];
const rxStores: RxStore[] = [];
const subscriptions: Array<() => void> = [];

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
/** Past every window: a drag's sort waits 5 ms, the other hooks a microtask or two. */
const settle = () => tick(50);
/** The microtasks a trigger queues and the ones those queue, with no task between. */
const microtasks = async () => {
  for (let index = 0; index < 5; index++) await Promise.resolve();
};

function createTestStore({ routes }: { routes?: boolean } = {}): Store {
  const store = createStore({
    toWidth: text => text.length * 10,
    routes,
    clock: new Clock(),
  });
  stores.push(store);
  return store;
}

async function run(effect: HookEffect, store: Store) {
  const action$ = Subject.make<AnyAction>();
  subscriptions.push(
    effect(action$)
      .provide(HookStore, {
        getState: () => store.state,
        context: store.context,
      })
      .subscribe()
  );
  await tick();

  return {
    fire: (type = 'test.trigger', tags?: number) =>
      action$.push({ type, payload: undefined, tags }),
    dispatch: (action: AnyAction) => action$.push(action),
  };
}

function addTable(store: Store, id: string, columnIds: string[] = []) {
  const table = createTable({ id, name: id, columnIds: [...columnIds] });
  store.state.collections.tableEntities[id] = table;
  store.state.doc.tableIds.push(id);
  return table;
}

function addColumn(store: Store, tableId: string, id: string, options = 0) {
  const column = createColumn({ id, tableId, name: id, options });
  store.state.collections.tableColumnEntities[id] = column;
  return column;
}

function addRelationship(
  store: Store,
  value: Parameters<typeof createRelationship>[0]
) {
  const relationship = createRelationship(value);
  store.state.collections.relationshipEntities[relationship.id] = relationship;
  store.state.doc.relationshipIds.push(relationship.id);
  return relationship;
}

const rel = (store: Store, id: string) =>
  store.state.collections.relationshipEntities[id];

afterEach(() => {
  subscriptions.splice(0).forEach(unsubscribe => unsubscribe());
  stores.splice(0).forEach(store => store.destroy());
  rxStores.splice(0).forEach(store => store.destroy());
  vi.mocked(relationshipSort).mockClear();
});

describe('relationship/hooks registration', () => {
  it('registers exactly four hooks', () => {
    expect(hooks).toHaveLength(4);
    for (const [pattern, effect] of hooks) {
      expect(Array.isArray(pattern)).toBe(true);
      expect(pattern.length).toBeGreaterThan(0);
      expect(typeof effect).toBe('function');
    }
  });

  it('subscribes the identification hook to every action that moves an end column or its key flag, a load aside', () => {
    expect(hooks[0][0].map(String)).toEqual([
      'column.add',
      'column.remove',
      'column.changePrimaryKey',
      'relationship.add',
      'relationship.remove',
      'relationship.changeColumns',
      'table.add',
      'table.remove',
    ]);
  });

  it('subscribes the start-relationship hook to the same actions with the notNull flag, keeping the key flag that turns it on', () => {
    expect(hooks[1][0].map(String)).toEqual([
      'column.add',
      'column.remove',
      'column.changeNotNull',
      'column.changePrimaryKey',
      'relationship.add',
      'relationship.remove',
      'relationship.changeColumns',
      'table.add',
      'table.remove',
    ]);
  });

  it('subscribes the sort hook to every layout changing action', () => {
    expect(hooks[2][0].map(String)).toEqual([
      'settings.changeShow',
      'settings.changeMaxWidthComment',
      'relationship.add',
      'relationship.remove',
      'relationship.changeColumns',
      'memo.move',
      'table.add',
      'table.remove',
      'table.move',
      'table.moveTo',
      'table.changeName',
      'table.changeComment',
      'column.add',
      'column.remove',
      'column.changeName',
      'column.changeComment',
      'column.changeDataType',
      'column.changeDefault',
      'table.sort',
      'index.add',
      'index.remove',
      'index.changeUnique',
      'indexColumn.add',
      'indexColumn.remove',
      'indexColumn.move',
      'column.move',
      'settings.changeNameViewMode',
      'settings.changeLockSettings',
      'table.changeLogicalName',
      'column.changeLogicalName',
      'column.changeDomain',
      'dictionary.add',
      'dictionary.update',
      'dictionary.remove',
    ]);
  });
});

describe('relationship/hooks identificationHook', () => {
  it('turns identification on when every end column is a primary key', async () => {
    const store = createTestStore();
    addTable(store, 't2', ['c1', 'c2']);
    addColumn(store, 't2', 'c1', ColumnOption.primaryKey);
    addColumn(store, 't2', 'c2', ColumnOption.primaryKey);
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1', 'c2'] },
    });

    const { fire } = await run(identificationHook, store);
    fire();
    expect(rel(store, 'r1').identification).toBe(false);

    await settle();

    expect(rel(store, 'r1').identification).toBe(true);
  });

  it('turns identification off when one end column is not a primary key', async () => {
    const store = createTestStore();
    addTable(store, 't2', ['c1', 'c2']);
    addColumn(store, 't2', 'c1', ColumnOption.primaryKey);
    addColumn(store, 't2', 'c2', ColumnOption.notNull);
    addRelationship(store, {
      id: 'r1',
      identification: true,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1', 'c2'] },
    });

    const { fire } = await run(identificationHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').identification).toBe(false);
  });

  it('falls back to not identifying once the end table is gone', async () => {
    const store = createTestStore();
    addColumn(store, 'missing', 'c1', ColumnOption.primaryKey);
    addRelationship(store, {
      id: 'r1',
      identification: true,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 'missing', columnIds: ['c1'] },
    });

    const { fire } = await run(identificationHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').identification).toBe(false);
  });

  it('falls back to not identifying when the end table was removed with its key columns', async () => {
    // A removed table keeps its entity and the columns it lists, so a hook
    // reading the entity alone would keep a value its peers no longer derive.
    const store = createTestStore();
    addTable(store, 't2', ['c1']);
    addColumn(store, 't2', 'c1', ColumnOption.primaryKey);
    addRelationship(store, {
      id: 'r1',
      identification: true,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1'] },
    });
    store.state.doc.tableIds.splice(store.state.doc.tableIds.indexOf('t2'), 1);

    const { fire } = await run(identificationHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').identification).toBe(false);
  });

  it('falls back to not identifying once no end column is left in its table', async () => {
    const store = createTestStore();
    addTable(store, 't2', ['other']);
    addColumn(store, 't2', 'c1', ColumnOption.primaryKey);
    addRelationship(store, {
      id: 'r1',
      identification: true,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1'] },
    });

    const { fire } = await run(identificationHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').identification).toBe(false);
  });

  it('leaves the value alone when it already matches', async () => {
    const store = createTestStore();
    addTable(store, 't2', ['c1']);
    addColumn(store, 't2', 'c1', ColumnOption.primaryKey);
    addRelationship(store, {
      id: 'r1',
      identification: true,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1'] },
    });

    const { fire } = await run(identificationHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').identification).toBe(true);
  });

  it('falls back to not identifying for a relationship that is not listed in the document', async () => {
    const store = createTestStore();
    addTable(store, 't2', ['c1']);
    addColumn(store, 't2', 'c1', ColumnOption.primaryKey);
    const removed = createRelationship({
      id: 'removed',
      identification: true,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1'] },
    });
    store.state.collections.relationshipEntities['removed'] = removed;

    const { fire } = await run(identificationHook, store);
    fire();
    await settle();

    expect(rel(store, 'removed').identification).toBe(false);
  });
});

describe('relationship/hooks startRelationshipHook', () => {
  it('uses dash when every end column is notNull', async () => {
    const store = createTestStore();
    addTable(store, 't2', ['c1']);
    addColumn(store, 't2', 'c1', ColumnOption.notNull);
    addRelationship(store, {
      id: 'r1',
      startRelationshipType: StartRelationshipType.ring,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1'] },
    });

    const { fire } = await run(startRelationshipHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').startRelationshipType).toBe(
      StartRelationshipType.dash
    );
  });

  it('uses ring when one end column is nullable', async () => {
    const store = createTestStore();
    addTable(store, 't2', ['c1', 'c2']);
    addColumn(store, 't2', 'c1', ColumnOption.notNull);
    addColumn(store, 't2', 'c2', 0);
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1', 'c2'] },
    });

    expect(rel(store, 'r1').startRelationshipType).toBe(
      StartRelationshipType.dash
    );

    const { fire } = await run(startRelationshipHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').startRelationshipType).toBe(
      StartRelationshipType.ring
    );
  });

  it('falls back to dash once the end table is gone', async () => {
    const store = createTestStore();
    addColumn(store, 'missing', 'c1', 0);
    addRelationship(store, {
      id: 'r1',
      startRelationshipType: StartRelationshipType.ring,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 'missing', columnIds: ['c1'] },
    });

    const { fire } = await run(startRelationshipHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').startRelationshipType).toBe(
      StartRelationshipType.dash
    );
  });

  it('falls back to dash once no end column is left', async () => {
    const store = createTestStore();
    addTable(store, 't2', []);
    addRelationship(store, {
      id: 'r1',
      startRelationshipType: StartRelationshipType.ring,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['gone'] },
    });

    const { fire } = await run(startRelationshipHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').startRelationshipType).toBe(
      StartRelationshipType.dash
    );
  });

  it('falls back to dash for a relationship that is not listed in the document', async () => {
    const store = createTestStore();
    addTable(store, 't2', ['c1']);
    addColumn(store, 't2', 'c1', 0);
    const removed = createRelationship({
      id: 'removed',
      startRelationshipType: StartRelationshipType.ring,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1'] },
    });
    store.state.collections.relationshipEntities['removed'] = removed;

    const { fire } = await run(startRelationshipHook, store);
    fire();
    await settle();

    expect(rel(store, 'removed').startRelationshipType).toBe(
      StartRelationshipType.dash
    );
  });

  it('leaves the value alone when it already matches', async () => {
    const store = createTestStore();
    addTable(store, 't2', ['c1']);
    addColumn(store, 't2', 'c1', 0);
    addRelationship(store, {
      id: 'r1',
      startRelationshipType: StartRelationshipType.ring,
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: ['c1'] },
    });

    const { fire } = await run(startRelationshipHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').startRelationshipType).toBe(
      StartRelationshipType.ring
    );
  });
});

describe('relationship/hooks identification and start type through the store', () => {
  /**
   * t1 holds the parent key, t2 a key column and a nullable one. The hooks the
   * scene wakes have run once it returns, so a case sees what its own action wakes.
   */
  async function createLinkScene(): Promise<RxStore> {
    const { store } = createTestAppContext();
    rxStores.push(store);
    store.dispatchSync(
      addTableAction({ id: 't1', ui: { x: 0, y: 0, zIndex: 1 } }),
      addColumnAction({ id: 'p1', tableId: 't1' }),
      changeColumnPrimaryKeyAction({ id: 'p1', tableId: 't1', value: true }),
      addTableAction({ id: 't2', ui: { x: 600, y: 0, zIndex: 2 } }),
      addColumnAction({ id: 'key', tableId: 't2' }),
      changeColumnPrimaryKeyAction({ id: 'key', tableId: 't2', value: true }),
      changeColumnNotNullAction({ id: 'key', tableId: 't2', value: true }),
      addColumnAction({ id: 'nullable', tableId: 't2' })
    );
    await settle();
    return store;
  }

  const link = (id: string, columnId: string) =>
    addRelationshipAction({
      id,
      relationshipType: 4,
      start: { tableId: 't1', columnIds: ['p1'] },
      end: { tableId: 't2', columnIds: [columnId] },
    });

  const flagsOf = (store: RxStore, id: string) => {
    const { identification, startRelationshipType } =
      store.state.collections.relationshipEntities[id];
    return { identification, startRelationshipType };
  };

  it('reads the flags off the end columns of a relationship that only was added', async () => {
    // Relating existing columns sends the add alone, and a peer that never
    // reread the columns kept the defaults its author had already replaced.
    const store = await createLinkScene();

    store.dispatchSync(link('r1', 'key'), link('r2', 'nullable'));
    await settle();

    expect(flagsOf(store, 'r1')).toEqual({
      identification: true,
      startRelationshipType: StartRelationshipType.dash,
    });
    expect(flagsOf(store, 'r2')).toEqual({
      identification: false,
      startRelationshipType: StartRelationshipType.ring,
    });
  });

  it('reads them again when a relationship is remapped to other columns', async () => {
    const store = await createLinkScene();
    store.dispatchSync(link('r1', 'key'));
    await settle();

    store.dispatchSync(
      changeRelationshipColumnsAction({
        id: 'r1',
        start: { tableId: 't1', columnIds: ['p1'] },
        end: { tableId: 't2', columnIds: ['nullable'] },
      })
    );
    await settle();

    expect(flagsOf(store, 'r1')).toEqual({
      identification: false,
      startRelationshipType: StartRelationshipType.ring,
    });
  });

  it('takes the flags a new relationship starts with while its end table is removed, and reads them again once it is back', async () => {
    const store = await createLinkScene();
    store.dispatchSync(link('r1', 'key'));
    await settle();

    store.dispatchSync(removeTableAction({ id: 't2' }));
    await settle();
    expect(flagsOf(store, 'r1')).toEqual({
      identification: false,
      startRelationshipType: StartRelationshipType.dash,
    });

    store.dispatchSync(
      addTableAction({ id: 't2', ui: { x: 600, y: 0, zIndex: 2 } })
    );
    await settle();
    expect(flagsOf(store, 'r1')).toEqual({
      identification: true,
      startRelationshipType: StartRelationshipType.dash,
    });
  });

  it('takes the flags a new relationship starts with once it is removed, and reads them again once it is back', async () => {
    const store = await createLinkScene();
    store.dispatchSync(link('r1', 'nullable'));
    await settle();

    store.dispatchSync(removeRelationshipAction({ id: 'r1' }));
    await settle();
    expect(flagsOf(store, 'r1')).toEqual({
      identification: false,
      startRelationshipType: StartRelationshipType.dash,
    });

    store.dispatchSync(link('r1', 'nullable'));
    await settle();
    expect(flagsOf(store, 'r1')).toEqual({
      identification: false,
      startRelationshipType: StartRelationshipType.ring,
    });
  });

  it('reads them again when an end column leaves its table and comes back', async () => {
    const store = await createLinkScene();
    store.dispatchSync(link('r1', 'nullable'));
    await settle();

    store.dispatchSync(removeColumnAction({ id: 'nullable', tableId: 't2' }));
    await settle();
    expect(flagsOf(store, 'r1')).toEqual({
      identification: false,
      startRelationshipType: StartRelationshipType.dash,
    });

    store.dispatchSync(addColumnAction({ id: 'nullable', tableId: 't2' }));
    await settle();
    expect(flagsOf(store, 'r1')).toEqual({
      identification: false,
      startRelationshipType: StartRelationshipType.ring,
    });
  });
});

describe('relationship/hooks relationshipSortHook', () => {
  it('recomputes the anchor points of a relationship between two tables', async () => {
    const store = createTestStore();
    const start = addTable(store, 't1', []);
    const end = addTable(store, 't2', []);
    start.ui.x = 0;
    start.ui.y = 0;
    end.ui.x = 600;
    end.ui.y = 0;
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: [] },
    });

    const { fire } = await run(relationshipSortHook, store);
    fire();
    await settle();

    const relationship = rel(store, 'r1');
    expect(relationship.start.direction).toBe(Direction.right);
    expect(relationship.end.direction).toBe(Direction.left);
    expect(relationship.start.x).toBeGreaterThan(0);
    expect(relationship.end.x).toBe(600);
  });

  it('anchors a self relationship to the top and right of its table', async () => {
    const store = createTestStore();
    const table = addTable(store, 't1', []);
    table.ui.x = 100;
    table.ui.y = 50;
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't1', columnIds: [] },
    });

    const { fire } = await run(relationshipSortHook, store);
    fire();
    await settle();

    const relationship = rel(store, 'r1');
    expect(relationship.start.direction).toBe(Direction.top);
    expect(relationship.end.direction).toBe(Direction.right);
    expect(relationship.end.y).toBe(relationship.start.y + 20);
    expect(relationship.end.x).toBe(relationship.start.x + 20);
  });

  it('leaves a relationship pointing at a missing table untouched', async () => {
    const store = createTestStore();
    addTable(store, 't1', []);
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 'gone', columnIds: [] },
    });

    const { fire } = await run(relationshipSortHook, store);
    fire();
    await settle();

    const relationship = rel(store, 'r1');
    expect(relationship.start.x).toBe(0);
    expect(relationship.start.y).toBe(0);
    expect(relationship.start.direction).toBe(Direction.bottom);
  });

  it('does not run synchronously on the triggering action', async () => {
    const store = createTestStore();
    const start = addTable(store, 't1', []);
    const end = addTable(store, 't2', []);
    start.ui.x = 0;
    end.ui.x = 600;
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: [] },
    });

    const { fire } = await run(relationshipSortHook, store);
    fire();

    expect(rel(store, 'r1').start.x).toBe(0);

    await settle();

    expect(rel(store, 'r1').start.x).not.toBe(0);
  });

  it('sorts an action that is not a drag move before the task it came in ends', async () => {
    // A timer loses to the frame after an undo or an add, and that frame would
    // draw the tables where they now are with the connectors where they were.
    const store = createTestStore();
    const start = addTable(store, 't1', []);
    const end = addTable(store, 't2', []);
    start.ui.x = 0;
    end.ui.x = 600;
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: [] },
    });

    const { fire } = await run(relationshipSortHook, store);
    fire();
    await microtasks();

    expect(rel(store, 'r1').start.direction).toBe(Direction.right);
    expect(rel(store, 'r1').end.x).toBe(600);
  });

  it.each([
    ['table', moveTableAction.type],
    ['memo', moveMemoAction.type],
  ])(
    'sorts a %s move no pointer streams before the task it came in ends',
    async (_, type) => {
      // The undo and redo of a drag replay its whole movement as one move of
      // the same type, and the frame after that keystroke runs before any timer.
      const store = createTestStore();
      const start = addTable(store, 't1', []);
      const end = addTable(store, 't2', []);
      start.ui.x = 0;
      end.ui.x = 600;
      addRelationship(store, {
        id: 'r1',
        start: { tableId: 't1', columnIds: [] },
        end: { tableId: 't2', columnIds: [] },
      });

      const { fire } = await run(relationshipSortHook, store);
      fire(type);
      await microtasks();

      expect(rel(store, 'r1').start.direction).toBe(Direction.right);
      expect(relationshipSort).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['table', moveTableAction.type],
    ['memo', moveMemoAction.type],
  ])(
    'keeps a %s move a drag streams on the 5 ms window a drag sorts in',
    async (_, type) => {
      const store = createTestStore();
      const start = addTable(store, 't1', []);
      const end = addTable(store, 't2', []);
      start.ui.x = 0;
      end.ui.x = 600;
      addRelationship(store, {
        id: 'r1',
        start: { tableId: 't1', columnIds: [] },
        end: { tableId: 't2', columnIds: [] },
      });

      const { fire } = await run(relationshipSortHook, store);
      fire(type, Tag.drag);
      await microtasks();

      expect(rel(store, 'r1').start.x).toBe(0);

      await settle();

      expect(rel(store, 'r1').start.direction).toBe(Direction.right);
      expect(relationshipSort).toHaveBeenCalledTimes(1);
    }
  );

  it('re-measures a table once an index action gives it an alternate key mark', async () => {
    const { store } = createTestAppContext();
    const table = createTable({
      id: 't1',
      name: 't1',
      columnIds: ['c1', 'c2'],
    });
    store.state.collections.tableEntities.t1 = table;
    for (const id of table.columnIds) {
      store.state.collections.tableColumnEntities[id] = createColumn({
        id,
        tableId: 't1',
        name: id,
      });
    }
    store.state.doc.tableIds.push('t1');
    store.dispatchSync(
      changeShowAction({ show: Show.columnAlternateKey, value: true })
    );
    await settle();
    const before = tableToObjectPoint(store.state, table).width;

    store.dispatchSync(
      addIndexAction({ id: 'i1', tableId: 't1' }),
      addIndexColumnAction({
        id: 'ic1',
        indexId: 'i1',
        tableId: 't1',
        columnId: 'c1',
      }),
      addIndexColumnAction({
        id: 'ic2',
        indexId: 'i1',
        tableId: 't1',
        columnId: 'c2',
      }),
      changeIndexUniqueAction({ id: 'i1', tableId: 't1', value: true })
    );
    await settle();

    expect(tableToObjectPoint(store.state, table).width).toBe(
      calcTableWidths(table, store.state).width
    );
    expect(tableToObjectPoint(store.state, table).width).toBeGreaterThan(
      before
    );
    store.destroy();
  });

  it('sorts on an index action only while the marks are shown', async () => {
    const store = createTestStore();
    const { fire } = await run(relationshipSortHook, store);

    fire(addIndexAction.type);
    fire(changeIndexUniqueAction.type);
    await settle();
    expect(relationshipSort).not.toHaveBeenCalled();

    store.state.settings.show |= Show.columnAlternateKey;
    fire(addIndexColumnAction.type);
    await settle();
    expect(relationshipSort).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the referential action labels', Show.hideReferentialAction],
    ['the table groups', Show.hideTableGroup],
    ['the memos', Show.hideMemo],
  ])('neither sorts nor measures as %s show or hide', async (_, show) => {
    const store = createTestStore();
    const { dispatch } = await run(relationshipSortHook, store);
    const generation = getWidthGeneration();

    dispatch(changeShowAction({ show, value: true }));
    await settle();
    expect(relationshipSort).not.toHaveBeenCalled();
    expect(getWidthGeneration()).toBe(generation);

    dispatch(changeShowAction({ show: Show.columnComment, value: false }));
    await settle();
    expect(relationshipSort).toHaveBeenCalledTimes(1);
  });

  it.each([moveColumnAction.type, moveIndexColumnAction.type])(
    'measures again after %s while the marks are shown, since it renumbers them',
    async type => {
      const store = createTestStore();
      const { fire } = await run(relationshipSortHook, store);
      const generation = getWidthGeneration();

      fire(type);
      await settle();
      expect(relationshipSort).not.toHaveBeenCalled();
      expect(getWidthGeneration()).toBe(generation);

      store.state.settings.show |= Show.columnAlternateKey;
      fire(type);
      await settle();
      expect(relationshipSort).toHaveBeenCalledTimes(1);
      expect(getWidthGeneration()).toBe(generation + 1);
    }
  );

  it('routes around a table that appeared between the two ends', async () => {
    // Why table.add is on the subscription list. The route is recomputed from
    // every table in the document, so one arriving in the corridor invalidates
    // routes it has no other connection to; nothing else would wake the hook.
    const store = createTestStore();
    const start = addTable(store, 't1', []);
    const end = addTable(store, 't2', []);
    start.ui.x = 0;
    start.ui.y = 0;
    end.ui.x = 900;
    end.ui.y = 300;
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: [] },
    });

    const { fire } = await run(relationshipSortHook, store);
    fire();
    await settle();

    const obstacles = () => collectObstacles(store.state);
    const routeOf = () => getRoute(rel(store, 'r1')) ?? [];
    expect(countBlocked(routeOf(), obstacles(), 't1', 't2')).toBe(0);

    // Sits on the corridor the route currently takes, and clear of both
    // anchors so the router has somewhere to bend to.
    const blocker = addTable(store, 't3', []);
    blocker.ui.x = 450;
    blocker.ui.y = 0;
    expect(countBlocked(routeOf(), obstacles(), 't1', 't2')).toBe(1);

    fire();
    await settle();

    expect(countBlocked(routeOf(), obstacles(), 't1', 't2')).toBe(0);
  });

  it('anchors each relationship and routes no connector in a store that draws nothing', async () => {
    const store = createTestStore({ routes: false });
    const start = addTable(store, 't1', []);
    const end = addTable(store, 't2', []);
    start.ui.x = 0;
    start.ui.y = 0;
    end.ui.x = 900;
    end.ui.y = 300;
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: [] },
    });

    const { fire } = await run(relationshipSortHook, store);
    fire();
    await settle();

    expect(rel(store, 'r1').start.direction).toBe(Direction.right);
    expect(rel(store, 'r1').end).toMatchObject({
      x: 900,
      direction: Direction.left,
    });
    expect(getRoute(rel(store, 'r1'))).toBeUndefined();
  });

  it('collapses a burst of triggers into a single trailing run', async () => {
    const store = createTestStore();
    const start = addTable(store, 't1', []);
    const end = addTable(store, 't2', []);
    start.ui.x = 0;
    end.ui.x = 600;
    addRelationship(store, {
      id: 'r1',
      start: { tableId: 't1', columnIds: [] },
      end: { tableId: 't2', columnIds: [] },
    });

    const { fire } = await run(relationshipSortHook, store);
    fire();
    fire();
    fire();
    await settle();

    expect(rel(store, 'r1').start.direction).toBe(Direction.right);
    expect(relationshipSort).toHaveBeenCalledTimes(1);
  });
});

describe('relationship/hooks across the name views and the dictionaries', () => {
  it('lays the connectors out again on the widths a name view switch gives', async () => {
    const { store } = createTestAppContext();
    rxStores.push(store);
    store.dispatchSync(
      addTableAction({ id: 't1', ui: { x: 0, y: 0, zIndex: 1 } }),
      addColumnAction({ id: 'c1', tableId: 't1' }),
      changeColumnLogicalNameAction({
        id: 'c1',
        tableId: 't1',
        value: 'the moment the member signed up for the club',
      }),
      addTableAction({ id: 't2', ui: { x: 3_000, y: 0, zIndex: 2 } }),
      addRelationshipAction({
        id: 'r1',
        relationshipType: 4,
        start: { tableId: 't1', columnIds: ['c1'] },
        end: { tableId: 't2', columnIds: [] },
      })
    );
    await settle();
    const table = store.state.collections.tableEntities.t1;
    const physical = calcTableWidths(table, store.state).width;
    expect(store.state.collections.relationshipEntities.r1.start.x).toBe(
      physical
    );
    vi.mocked(relationshipSort).mockClear();

    store.dispatchSync(
      changeNameViewModeAction({
        value: NameViewMode.both,
        shared: false,
        editorId: store.state.editor.id,
      })
    );
    await settle();

    const both = calcTableWidths(table, store.state).width;
    expect(both).toBeGreaterThan(physical);
    expect(relationshipSort).toHaveBeenCalledTimes(1);
    expect(tableToObjectPoint(store.state, table).width).toBe(both);
    expect(store.state.collections.relationshipEntities.r1.start.x).toBe(both);
  });

  it.each([
    [
      'a word add',
      addDictionaryAction({
        kind: 'word',
        id: 'w1',
        values: { name: 'member' },
      }),
    ],
    [
      'a word update',
      updateDictionaryAction({
        kind: 'word',
        id: 'w1',
        values: { name: 'members' },
      }),
    ],
    ['a word removal', removeDictionaryAction({ kind: 'word', id: 'w1' })],
    [
      'a term add',
      addDictionaryAction({
        kind: 'term',
        id: 't1',
        values: { name: 'join date' },
      }),
    ],
    [
      'a term update',
      updateDictionaryAction({
        kind: 'term',
        id: 't1',
        values: { domainId: 'd1' },
      }),
    ],
    ['a term removal', removeDictionaryAction({ kind: 'term', id: 't1' })],
    [
      'a domain update of its type alone',
      updateDictionaryAction({
        kind: 'domain',
        id: 'd1',
        values: { dataType: 'BIGINT' },
      }),
    ],
    [
      'a relock of the name view',
      changeLockSettingsAction({
        lockSettingType: LockSettingType.unlockNameViewMode,
        value: true,
        values: { nameViewMode: NameViewMode.logical },
      }),
    ],
    [
      'an unlock of another setting',
      changeLockSettingsAction({
        lockSettingType: LockSettingType.canvasType,
        value: false,
        values: {},
      }),
    ],
    [
      'a switch another reader shows on its own screen, which this store drops',
      changeNameViewModeAction({
        value: NameViewMode.logical,
        shared: false,
        editorId: 'another',
      }),
    ],
  ])('neither sorts nor measures after %s', async (_, action) => {
    const store = createTestStore();
    const { dispatch } = await run(relationshipSortHook, store);
    const generation = getWidthGeneration();

    dispatch(action);
    await settle();

    expect(relationshipSort).not.toHaveBeenCalled();
    expect(getWidthGeneration()).toBe(generation);
  });

  it.each([
    [
      'a domain add',
      addDictionaryAction({
        kind: 'domain',
        id: 'd1',
        values: { name: 'Amount' },
      }),
    ],
    [
      'a domain add an undo brings back with no values',
      addDictionaryAction({ kind: 'domain', id: 'd1' }),
    ],
    [
      'a domain rename',
      updateDictionaryAction({
        kind: 'domain',
        id: 'd1',
        values: { name: 'Money', dataType: 'INT' },
      }),
    ],
    ['a domain removal', removeDictionaryAction({ kind: 'domain', id: 'd1' })],
    [
      'an unlock of the name view',
      changeLockSettingsAction({
        lockSettingType: LockSettingType.unlockNameViewMode,
        value: false,
        values: { nameViewMode: NameViewMode.logical },
      }),
    ],
    [
      'a name view switch',
      changeNameViewModeAction({
        value: NameViewMode.logical,
        shared: true,
        editorId: 'e1',
      }),
    ],
    [
      'a table logical name',
      changeTableLogicalNameAction({ id: 't1', value: 'Member' }),
    ],
    [
      'a column logical name',
      changeColumnLogicalNameAction({
        id: 'c1',
        tableId: 't1',
        value: 'Joined',
      }),
    ],
    [
      'a domain link',
      changeColumnDomainAction({ id: 'c1', tableId: 't1', value: 'd1' }),
    ],
  ])('sorts and measures again after %s', async (_, action) => {
    const store = createTestStore();
    const { dispatch } = await run(relationshipSortHook, store);
    const generation = getWidthGeneration();

    dispatch(action);
    await settle();

    expect(relationshipSort).toHaveBeenCalledTimes(1);
    expect(getWidthGeneration()).toBe(generation + 1);
  });
});
