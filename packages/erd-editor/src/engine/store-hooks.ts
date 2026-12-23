import { Exit, Subject } from '@dineug/fx';
import { type AnyAction } from '@dineug/r-html';

import { HookStore } from '@/engine/hooks';
import { hooks as relationshipHooks } from '@/engine/modules/relationship/hooks';
import { hooks as tableHooks } from '@/engine/modules/table/hooks';
import { hooks as tableColumnHooks } from '@/engine/modules/table-column/hooks';
import type { Store } from '@/engine/store';
import type { Unsubscribe } from '@/internal-types';
import { arrayHas } from '@/utils/arrayHas';

type Task = {
  pattern: ReturnType<typeof arrayHas<string>>;
  action$: Subject<AnyAction, never>;
  unsubscribe: Unsubscribe;
};

const hooks = [...tableHooks, ...tableColumnHooks, ...relationshipHooks];

export function createHooks(store: Store) {
  const hookStore = { getState: () => store.state, context: store.context };

  const tasks: Task[] = hooks.map(([pattern, hook]) => {
    const action$ = Subject.make<AnyAction>();

    return {
      pattern: arrayHas(pattern.map(String)),
      action$,
      unsubscribe: hook(action$).provide(HookStore, hookStore).subscribe(),
    };
  });

  const unsubscribe = store.subscribe(actions => {
    for (const action of actions) {
      for (const task of tasks) {
        if (task.pattern(action.type)) {
          task.action$.push(action);
        }
      }
    }
  });

  const destroy = () => {
    tasks.forEach(({ action$, unsubscribe }) => {
      unsubscribe();
      action$.terminate(Exit.success);
    });
    tasks.splice(0, tasks.length);
    unsubscribe();
  };

  return { destroy };
}
