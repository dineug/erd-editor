import { Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { describe, expect, it } from 'vite-plus/test';

import * as rxOperators from '@/engine/rx-operators';
import { actionsFilter } from '@/engine/rx-operators/actionsFilter';
import { bufferCircuitBreaker } from '@/engine/rx-operators/bufferCircuitBreaker';
import { groupByStreamActions } from '@/engine/rx-operators/groupByStreamActions';
import { ignoreTagFilter } from '@/engine/rx-operators/ignoreTagFilter';
import { notEmptyActions } from '@/engine/rx-operators/notEmptyActions';

describe('rx-operators barrel', () => {
  it('re-exports the operator implementations by identity', () => {
    expect(rxOperators.actionsFilter).toBe(actionsFilter);
    expect(rxOperators.bufferCircuitBreaker).toBe(bufferCircuitBreaker);
    expect(rxOperators.groupByStreamActions).toBe(groupByStreamActions);
    expect(rxOperators.ignoreTagFilter).toBe(ignoreTagFilter);
    expect(rxOperators.notEmptyActions).toBe(notEmptyActions);
  });

  it('does not re-export readonlyIgnoreFilter, which callers must deep-import', () => {
    expect(Object.keys(rxOperators).sort()).toEqual([
      'actionsFilter',
      'bufferCircuitBreaker',
      'groupByStreamActions',
      'ignoreTagFilter',
      'notEmptyActions',
    ]);
  });

  it('exposes operators that work when composed from the barrel', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(rxOperators.actionsFilter(['keep']))
      .through(rxOperators.notEmptyActions)
      .subscribe(actions => emitted.push(actions));

    source$.push([{ type: 'drop', payload: {} }]);
    source$.push([
      { type: 'keep', payload: {} },
      { type: 'drop', payload: {} },
    ]);

    expect(emitted).toEqual([[{ type: 'keep', payload: {} }]]);
  });
});
