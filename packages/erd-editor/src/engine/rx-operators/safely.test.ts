import { setUnhandledErrorHook, Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { actionsFilter } from '@/engine/rx-operators/actionsFilter';
import { groupByStreamActions } from '@/engine/rx-operators/groupByStreamActions';
import { ignoreTagFilter } from '@/engine/rx-operators/ignoreTagFilter';
import { lockIgnoreFilter } from '@/engine/rx-operators/lockIgnoreFilter';
import { readonlyIgnoreFilter } from '@/engine/rx-operators/readonlyIgnoreFilter';
import { readonlyScreenTag } from '@/engine/rx-operators/readonlyScreenTag';
import { viewActionRedirect } from '@/engine/rx-operators/viewActionRedirect';
import { viewIgnoreFilter } from '@/engine/rx-operators/viewIgnoreFilter';

const view = () => ({}) as never;
const good: AnyAction = { type: 'probe.good', payload: null };
const malformed = [null] as unknown as AnyAction[];

describe('a batch an engine operator throws on', () => {
  let errors: unknown[];
  let restore: () => void;
  beforeEach(() => {
    errors = [];
    restore = setUnhandledErrorHook(error => void errors.push(error));
  });
  afterEach(() => restore());

  it.each([
    ['actionsFilter', actionsFilter(['probe.good'])],
    ['ignoreTagFilter', ignoreTagFilter([1])],
    ['lockIgnoreFilter', lockIgnoreFilter(() => 0)],
    ['readonlyIgnoreFilter', readonlyIgnoreFilter(() => true)],
    ['readonlyScreenTag', readonlyScreenTag(() => true, view)],
    ['viewActionRedirect', viewActionRedirect(view)],
    ['viewIgnoreFilter', viewIgnoreFilter(view)],
    ['groupByStreamActions', groupByStreamActions([])],
  ])(
    'is reported and dropped by %s, which takes the next one',
    async (_name, operator) => {
      const source$ = Subject.make<AnyAction[]>();
      const batches: AnyAction[][] = [];
      source$
        .through(operator)
        .subscribe(actions => void (actions.length && batches.push(actions)));

      source$.push(malformed);
      source$.push([good]);
      await Promise.resolve();

      expect(batches).toEqual([[good]]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(TypeError);
    }
  );
});
