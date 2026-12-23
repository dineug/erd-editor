import { describe, expect, it, vi } from 'vite-plus/test';

import { copyAction, Emitter, pasteAction } from '@/utils/emitter';
import { fromPaste } from '@/utils/rx-operators/fromPaste';

describe('fromPaste', () => {
  it('emits the ClipboardEvent of every paste action', () => {
    const emitter = new Emitter();
    const values: ClipboardEvent[] = [];
    const dispose = fromPaste(emitter).subscribe(event => values.push(event));

    const first = new ClipboardEvent('paste');
    const second = new ClipboardEvent('paste');
    emitter.emit(pasteAction({ event: first }));
    emitter.emit(pasteAction({ event: second }));
    dispose();

    expect(values).toEqual([first, second]);
  });

  it('ignores actions other than paste', () => {
    const emitter = new Emitter();
    const next = vi.fn();
    const dispose = fromPaste(emitter).subscribe(next);

    emitter.emit(copyAction({ event: new ClipboardEvent('copy') }));
    dispose();

    expect(next).not.toHaveBeenCalled();
  });

  it('detaches the emitter listener on unsubscribe', () => {
    const emitter = new Emitter();
    const next = vi.fn();
    const dispose = fromPaste(emitter).subscribe(next);

    dispose();
    emitter.emit(pasteAction({ event: new ClipboardEvent('paste') }));

    expect(next).not.toHaveBeenCalled();
  });

  it('gives each subscriber its own emitter registration', () => {
    const emitter = new Emitter();
    const source$ = fromPaste(emitter);
    const first = vi.fn();
    const second = vi.fn();
    const disposes = [source$.subscribe(first), source$.subscribe(second)];

    emitter.emit(pasteAction({ event: new ClipboardEvent('paste') }));
    disposes[0]();
    emitter.emit(pasteAction({ event: new ClipboardEvent('paste') }));
    disposes[1]();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });
});
