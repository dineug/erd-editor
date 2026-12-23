import { Exit, Subject } from '@dineug/fx';
import {
  createContext,
  observable,
  reduxDevtools,
  useContext,
} from '@dineug/r-html';

import { Actions, actions } from '@/engine/actions';
import {
  createEngineContext,
  EngineContext,
  InjectEngineContext,
} from '@/engine/context';
import { initialClearAction } from '@/engine/modules/editor/atom.actions';
import { createRxStore, RxStore, RxStoreOptions } from '@/engine/rx-store';
import { Ctx } from '@/internal-types';
import { Emitter } from '@/utils/emitter';
import {
  createKeyBindingMap,
  KeyBindingMap,
  KeyBindingName,
} from '@/utils/keyboard-shortcut';

export type AppContext = EngineContext & {
  actions: Actions;
  store: RxStore;
  keyBindingMap: KeyBindingMap;
  shortcut$: Subject<{ type: KeyBindingName; event: KeyboardEvent }, never>;
  keydown$: Subject<KeyboardEvent, never>;
  emitter: Emitter;
  /** Set once appDestroy has run, so a render it sets off knows nothing is left to read. */
  lifecycle: { destroyed: boolean };
};

export type InjectAppContext = InjectEngineContext;

export type AppContextOptions = RxStoreOptions & {
  /**
   * Whether a dev build connects the store to the redux devtools extension. Off
   * for a store built where there is no window to look the extension up on.
   */
  devtools?: boolean;
};

export function createAppContext(
  ctx: InjectAppContext,
  options?: AppContextOptions
): AppContext {
  const { devtools = true, ...storeOptions } = options ?? {};
  const engineContext = createEngineContext(ctx);
  const store = createRxStore(engineContext, storeOptions);
  const keyBindingMap = observable(createKeyBindingMap(), { shallow: true });
  const shortcut$ = Subject.make<{
    type: KeyBindingName;
    event: KeyboardEvent;
  }>();
  const keydown$ = Subject.make<KeyboardEvent>();
  const emitter = new Emitter();

  if (import.meta.env.DEV && devtools) {
    reduxDevtools(store);
  }

  return Object.freeze({
    ...engineContext,
    actions,
    store,
    keyBindingMap,
    shortcut$,
    keydown$,
    emitter,
    lifecycle: { destroyed: false },
  });
}

export const appContext = createContext<AppContext>({} as AppContext);

export const useAppContext = (ctx: Ctx, fallback?: AppContext) =>
  useContext(ctx, {
    ...appContext,
    value: fallback ?? appContext.value,
  });

export function appDestroy(app: AppContext) {
  app.lifecycle.destroyed = true;
  app.store.dispatchSync(initialClearAction());
  app.store.destroy();
  app.keydown$.terminate(Exit.success);
  app.shortcut$.terminate(Exit.success);
  app.emitter.clear();
}
