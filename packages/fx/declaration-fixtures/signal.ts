import { type ReadonlySignal, Signal } from '@/index';

export const count = Signal.make(0);

export const modes = {
  mode: Signal.make<'light' | 'dark'>('light'),
  label: Signal.make<string | null>(null),
};

export const counterOf = (initial: number) => Signal.make(initial);

export const readable = (): ReadonlySignal<number> => count;
