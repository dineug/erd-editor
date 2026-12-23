import { Exit, Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { describe, expect, it, vi } from 'vite-plus/test';

import { actionsFilter } from '@/engine/rx-operators/actionsFilter';

const action = (type: string): AnyAction => ({ type, payload: { type } });

describe('actionsFilter', () => {
  it('keeps only the actions whose type is allowed', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(actionsFilter(['keep.a', 'keep.b']))
      .subscribe(actions => emitted.push(actions));

    const keepA = action('keep.a');
    const keepB = action('keep.b');
    source$.push([keepA, action('drop.a'), keepB]);

    expect(emitted).toEqual([[keepA, keepB]]);
  });

  it('does not emit when every action was filtered out', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(actionsFilter(['keep.a']))
      .subscribe(actions => emitted.push(actions));

    source$.push([action('drop.a'), action('drop.b')]);
    source$.push([]);

    expect(emitted).toEqual([]);
  });

  it('accepts a readonly list of action types', () => {
    const types: ReadonlyArray<string> = Object.freeze(['keep.a']);
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(actionsFilter(types))
      .subscribe(actions => emitted.push(actions));

    source$.push([action('keep.a'), action('drop.a')]);

    expect(emitted).toEqual([[action('keep.a')]]);
  });

  it('propagates errors from the source', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const err = new Error('boom');
    const onError = vi.fn();
    source$
      .tap(() => {
        throw err;
      })
      .through(actionsFilter(['keep.a']))
      .subscribe({ terminate: onError });

    source$.push([]);

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      Exit.fail(Exit.unknownError(err))
    );
  });

  it('propagates completion from the source', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const onComplete = vi.fn();
    source$
      .through(actionsFilter(['keep.a']))
      .subscribe({ terminate: onComplete });

    source$.terminate(Exit.success);

    expect(onComplete).toHaveBeenCalledExactlyOnceWith(Exit.success);
  });
});
