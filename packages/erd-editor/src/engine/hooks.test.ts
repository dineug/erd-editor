import {
  createContext,
  setUnhandledErrorHook,
  Stream,
  Subject,
} from '@dineug/fx';
import { AnyAction, createAction } from '@dineug/r-html';
import { describe, expect, it } from 'vite-plus/test';

import { Clock } from '@/engine/clock';
import { EngineContext } from '@/engine/context';
import { effect, type Hook, type HookEffect, HookStore } from '@/engine/hooks';
import * as hooksModule from '@/engine/hooks';
import { hooks as tableHooks } from '@/engine/modules/table/hooks';
import { RootState } from '@/engine/state';
import { createStore } from '@/engine/store';
import { arrayHas } from '@/utils/arrayHas';

const pingAction = createAction<{ value: number }>('test.ping');

/** The service a hook reads, over a state no effect under test looks at. */
const NO_STORE = {
  getState: () => ({}) as RootState,
  context: {} as EngineContext,
};

describe('hooks module', () => {
  it('exports the store service and the effect wrapper, and nothing else at runtime', () => {
    expect(Object.keys(hooksModule).sort()).toEqual(['HookStore', 'effect']);
  });
});

describe('HookEffect contract', () => {
  it('receives the action stream, a state getter and the engine context', () => {
    const store = createStore({
      toWidth: text => text.length * 10,
      clock: new Clock(),
    });
    const received: AnyAction[] = [];
    let seenState: RootState | null = null;
    let seenWidth = -1;

    const hookEffect: HookEffect = action$ =>
      Stream.context(HookStore).flatMap(({ getState, context }) =>
        action$.tap(action => {
          received.push(action);
          seenState = getState();
          seenWidth = context.toWidth('abc');
        })
      );

    const action$ = Subject.make<AnyAction>();
    const unsubscribe = hookEffect(action$)
      .provide(HookStore, {
        getState: () => store.state,
        context: store.context,
      })
      .subscribe();

    action$.push(pingAction({ value: 1 }));

    expect(received).toHaveLength(1);
    expect(received[0].type).toBe('test.ping');
    expect(received[0].payload).toEqual({ value: 1 });
    expect(seenState).toBe(store.state);
    expect(seenWidth).toBe(30);

    unsubscribe();
    store.destroy();
  });

  it('stops receiving actions once its subscription is torn down', () => {
    const seen: string[] = [];
    const hookEffect: HookEffect = action$ =>
      action$.tap(action => {
        seen.push(action.type);
      });

    const action$ = Subject.make<AnyAction>();
    const unsubscribe = hookEffect(action$)
      .provide(HookStore, NO_STORE)
      .subscribe();

    action$.push(pingAction({ value: 1 }));
    unsubscribe();
    action$.push(pingAction({ value: 2 }));

    expect(action$.observed).toBe(false);
    expect(seen).toEqual(['test.ping']);
  });

  it('subscribes to nothing until its store is provided and its stream runs', () => {
    const action$ = Subject.make<AnyAction>();

    for (const [, hookEffect] of tableHooks) {
      const stream = hookEffect(action$).provide(HookStore, NO_STORE);
      expect(action$.observed).toBe(false);

      const unsubscribe = stream.subscribe();
      expect(action$.observed).toBe(true);
      unsubscribe();
    }
  });

  it('is refused by the types without its store, or needing another service', () => {
    const Other = createContext('Other')<{ value: number }>();
    const witness = (
      hookEffect: HookEffect,
      action$: Subject<AnyAction, never>
    ) => {
      // @ts-expect-error the store is not provided
      hookEffect(action$).subscribe();
      // @ts-expect-error no one provides a hook any service but the store
      const other: HookEffect = () => Stream.context(Other);
      return other;
    };

    expect(witness).toBeTypeOf('function');
  });
});

describe('effect', () => {
  it('reports a throw and leaves the hook awake for the next action', async () => {
    const errors: unknown[] = [];
    const restore = setUnhandledErrorHook(error => errors.push(error));
    const failure = new Error('boom');
    const seen: number[] = [];
    const hookEffect: HookEffect = action$ =>
      action$.tap(
        effect(({ payload }) => {
          seen.push(payload.value);
          if (payload.value === 1) throw failure;
        })
      );
    const action$ = Subject.make<AnyAction>();
    const unsubscribe = hookEffect(action$)
      .provide(HookStore, NO_STORE)
      .subscribe();

    action$.push(pingAction({ value: 1 }));
    action$.push(pingAction({ value: 2 }));
    await Promise.resolve();
    restore();
    unsubscribe();

    expect(seen).toEqual([1, 2]);
    expect(errors).toEqual([failure]);
  });
});

describe('Hook contract', () => {
  it('pairs an action pattern with an effect', () => {
    const seen: string[] = [];
    const pingEffect: HookEffect = action$ =>
      action$.tap(action => {
        seen.push(action.type);
      });
    const hook: Hook = [[pingAction, 'test.other'], pingEffect];

    const [pattern, hookEffect] = hook;

    expect(pattern.map(String)).toEqual(['test.ping', 'test.other']);
    expect(hookEffect).toBe(pingEffect);

    const has = arrayHas(pattern.map(String));
    expect(has('test.ping')).toBe(true);
    expect(has('test.other')).toBe(true);
    expect(has('test.unknown')).toBe(false);

    const action$ = Subject.make<AnyAction>();
    const unsubscribe = hookEffect(action$)
      .provide(HookStore, NO_STORE)
      .subscribe();
    action$.push(pingAction({ value: 2 }));
    unsubscribe();

    expect(seen).toEqual(['test.ping']);
  });

  it('is the shape the table module already ships', () => {
    expect(tableHooks.length).toBeGreaterThan(0);

    for (const [pattern, hookEffect] of tableHooks) {
      expect(Array.isArray(pattern)).toBe(true);
      expect(pattern.length).toBeGreaterThan(0);
      expect(typeof hookEffect).toBe('function');
      for (const entry of pattern) {
        expect(typeof String(entry)).toBe('string');
        expect(String(entry)).not.toBe('');
      }
    }

    expect(tableHooks[0][0].map(String)).toEqual(['table.remove']);
  });
});
