import { createContext, reportUnhandledError, type Stream } from '@dineug/fx';
import { type AnyAction, createAction } from '@dineug/r-html';

import type { EngineContext } from '@/engine/context';
import type { RootState } from '@/engine/state';

type ActionCreator = ReturnType<typeof createAction<any>>;

/** The store a hook runs on, which createHooks provides to every one of them. */
export const HookStore = createContext('HookStore')<{
  getState: () => RootState;
  context: EngineContext;
}>();

/**
 * What a hook does with the actions it wakes on, its effect included. It reads
 * the store as HookStore, so nothing runs until createHooks provides one.
 */
export type HookEffect = (
  action$: Stream<AnyAction, never, never>
) => Stream<unknown, never, typeof HookStore>;

export type Hook = [Array<ActionCreator | string>, HookEffect];

/**
 * An effect a hook's stream taps. One that throws is reported and the hook
 * wakes on the next action, where a throw in the stream itself would end it.
 */
export const effect =
  <A>(run: (value: A) => void) =>
  (value: A): void => {
    try {
      run(value);
    } catch (error) {
      reportUnhandledError(error);
    }
  };
