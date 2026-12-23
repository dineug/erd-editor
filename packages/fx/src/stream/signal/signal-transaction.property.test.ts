import fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';

import { Signal } from '@/index';
import { captureUnhandled, messagesOf } from '@/test-utils';

type Listener = 'quiet' | 'throws' | 'ends' | 'reenters';

type Step =
  | {
      readonly kind: 'subscribe';
      readonly listener: Listener;
      readonly on: number;
    }
  | { readonly kind: 'unsubscribe'; readonly at: number }
  | { readonly kind: 'set'; readonly value: number }
  | { readonly kind: 'settle'; readonly commit: boolean };

const value = fc.integer({ min: 0, max: 3 });

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant('subscribe' as const),
    listener: fc.constantFrom<Listener>('quiet', 'throws', 'ends', 'reenters'),
    on: value,
  }),
  fc.record({ kind: fc.constant('unsubscribe' as const), at: fc.nat(7) }),
  fc.record({ kind: fc.constant('set' as const), value }),
  fc.record({ kind: fc.constant('settle' as const), commit: fc.boolean() })
);

const headOf = (error: unknown): string =>
  String(messagesOf([error])[0]).split(':')[0]!;

/**
 * 명령 열을 신호 하나에 흘려 통지 열과 보고 훅 열을 적는다. settle은 쓰기 없는 자리를 열고 닫는 것이다 —
 * 들지 않은 신호에는 열 자리가 없으니 아무것도 하지 않는다.
 */
const play = async (
  steps: readonly Step[],
  signal: Signal<number>,
  settle: (commit: boolean) => void
): Promise<{ readonly log: string[]; readonly reports: string[] }> => {
  const captured = captureUnhandled();
  const live: (() => void)[] = [];
  const log: string[] = [];
  try {
    for (const [index, current] of steps.entries()) {
      if (current.kind === 'subscribe') {
        const { listener, on } = current;
        live.push(
          signal.subscribe({
            next: heard => {
              log.push(`${index}:${heard}`);
              if (heard !== on) return;
              if (listener === 'throws' || listener === 'ends') {
                throw new Error(`${index} boom`);
              }
              if (listener === 'reenters') {
                try {
                  signal.set(on + 1);
                  log.push(`${index}:set passed`);
                } catch (error) {
                  log.push(`${index}:${headOf(error)}`);
                }
              }
            },
            ...(listener === 'ends'
              ? { terminate: exit => log.push(`${index}:end:${exit._tag}`) }
              : {}),
          })
        );
      } else if (current.kind === 'unsubscribe') {
        if (live.length > 0) {
          live.splice(current.at % live.length, 1)[0]?.();
        }
      } else if (current.kind === 'set') {
        signal.set(current.value);
        log.push(`get=${signal.get()}`);
      } else {
        settle(current.commit);
      }
    }
    await captured.flush();
    return { log, reports: captured.errors.map(headOf) };
  } finally {
    for (const dispose of live) {
      dispose();
    }
    captured.restore();
  }
};

describe('Signal.transaction property', () => {
  it('트랜잭션에 들었지만 열려 있지 않은 신호는 들지 않은 신호와 같은 통지 열과 보고 훅 열을 낸다', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 24 }), async steps => {
        const plain = await play(steps, Signal.make(0), () => {});
        const transaction = Signal.transaction({
          onSubscribe: () => {},
          onCommit: () => {},
        });
        const adopted = await play(
          steps,
          transaction.adopt(Signal.make(0)),
          commit => {
            const handle = transaction.begin();
            if (commit) {
              handle.commit();
            } else {
              handle.rollback();
            }
          }
        );
        expect(adopted).toEqual(plain);
      })
    );
  });
});
