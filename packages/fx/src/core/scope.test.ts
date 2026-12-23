import { describe, expect, it, vi } from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { makeLazyChildScope, makeScope } from '@/core/scope';
import { captureUnhandled } from '@/test-utils';

describe('Scope', () => {
  it('finalizer를 LIFO 순서로 실행한다', () => {
    const order: number[] = [];
    const scope = makeScope();
    scope.addFinalizer(() => order.push(1));
    scope.addFinalizer(() => order.push(2));
    scope.addFinalizer(() => order.push(3));
    scope.close(Exit.success);
    expect(order).toEqual([3, 2, 1]);
  });

  it('close는 멱등하다 — finalizer는 한 번만 실행', () => {
    const finalizer = vi.fn();
    const scope = makeScope();
    scope.addFinalizer(finalizer);
    scope.close(Exit.success);
    scope.close(Exit.success);
    scope.close(Exit.interrupt);
    expect(finalizer).toHaveBeenCalledTimes(1);
  });

  it('finalizer에 close exit를 전달한다', () => {
    const seen: Array<Exit<unknown, unknown>> = [];
    const scope = makeScope();
    scope.addFinalizer(exit => seen.push(exit));
    scope.close(Exit.interrupt);
    expect(seen).toHaveLength(1);
    expect(Exit.isInterrupt(seen[0])).toBe(true);
  });

  it('close 후 addFinalizer는 저장된 exit로 즉시 실행한다', () => {
    const finalizer = vi.fn();
    const scope = makeScope();
    scope.close(Exit.success);
    scope.addFinalizer(finalizer);
    expect(finalizer).toHaveBeenCalledTimes(1);
    expect(Exit.isSuccess(finalizer.mock.calls[0][0])).toBe(true);
  });

  it('한 finalizer가 throw해도 나머지 LIFO 정리는 계속되고 그 throw는 훅에 1건 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      const boom = new Error('boom');
      const order: number[] = [];
      const scope = makeScope();
      scope.addFinalizer(() => order.push(1));
      scope.addFinalizer(() => {
        throw boom;
      });
      scope.addFinalizer(() => order.push(3));
      expect(() => scope.close(Exit.success)).not.toThrow();
      expect(order).toEqual([3, 1]);
      expect(captured.errors).toEqual([]);
      await captured.flush();
      expect(captured.errors).toEqual([boom]);
      expect(captured.errors[0]).toBe(boom);
    } finally {
      captured.restore();
    }
  });

  it('두 finalizer가 던지면 병합하지 않고 LIFO 순서로 각 1건씩 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      const first = new Error('first registered');
      const last = new Error('last registered');
      const scope = makeScope();
      scope.addFinalizer(() => {
        throw first;
      });
      scope.addFinalizer(() => {
        throw last;
      });
      scope.close(Exit.success);
      await captured.flush();
      expect(captured.errors).toHaveLength(2);
      expect(captured.errors[0]).toBe(last);
      expect(captured.errors[1]).toBe(first);
    } finally {
      captured.restore();
    }
  });

  it('닫힌 scope에 더한 finalizer가 던져도 addFinalizer는 던지지 않고 보고 1건이다', async () => {
    const captured = captureUnhandled();
    try {
      const boom = new Error('late finalizer');
      const scope = makeScope();
      scope.close(Exit.success);
      expect(() =>
        scope.addFinalizer(() => {
          throw boom;
        })
      ).not.toThrow();
      await captured.flush();
      expect(captured.errors).toEqual([boom]);
    } finally {
      captured.restore();
    }
  });

  it('자식 finalizer의 throw는 부모 캐스케이드를 막지 않고 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      const boom = new Error('child finalizer');
      const order: string[] = [];
      const scope = makeScope();
      scope.addFinalizer(() => order.push('parent-A'));
      const child = scope.fork();
      child.addFinalizer(() => {
        throw boom;
      });
      child.addFinalizer(() => order.push('child-B'));
      scope.addFinalizer(() => order.push('parent-C'));
      expect(() => scope.close(Exit.interrupt)).not.toThrow();
      expect(order).toEqual(['parent-C', 'child-B', 'parent-A']);
      await captured.flush();
      expect(captured.errors).toEqual([boom]);
    } finally {
      captured.restore();
    }
  });

  it('lazy child의 finalizer throw도 같은 격리와 보고를 지난다', async () => {
    const captured = captureUnhandled();
    try {
      const boom = new Error('lazy finalizer');
      const order: string[] = [];
      const root = makeScope();
      root.addFinalizer(() => order.push('root'));
      const lazy = makeLazyChildScope(root);
      lazy.addFinalizer(() => {
        throw boom;
      });
      expect(() => root.close(Exit.success)).not.toThrow();
      expect(order).toEqual(['root']);
      await captured.flush();
      expect(captured.errors).toEqual([boom]);
    } finally {
      captured.restore();
    }
  });

  describe('fork', () => {
    it('부모가 닫히면 자식도 같은 exit로 닫힌다', () => {
      const seen: Array<Exit<unknown, unknown>> = [];
      const scope = makeScope();
      const child = scope.fork();
      child.addFinalizer(exit => seen.push(exit));
      scope.close(Exit.interrupt);
      expect(seen).toHaveLength(1);
      expect(Exit.isInterrupt(seen[0])).toBe(true);
    });

    it('자식이 스스로 닫혀도 부모 finalizer는 영향받지 않고, 부모 close 시 재실행되지 않는다', () => {
      const parentFinalizer = vi.fn();
      const childFinalizer = vi.fn();
      const scope = makeScope();
      scope.addFinalizer(parentFinalizer);
      const child = scope.fork();
      child.addFinalizer(childFinalizer);

      child.close(Exit.success);
      expect(childFinalizer).toHaveBeenCalledTimes(1);
      expect(parentFinalizer).not.toHaveBeenCalled();

      scope.close(Exit.success);
      expect(parentFinalizer).toHaveBeenCalledTimes(1);
      expect(childFinalizer).toHaveBeenCalledTimes(1); // 디등록 → 재실행 없음
    });

    it('이미 닫힌 부모에서 fork하면 자식은 즉시 닫힌다', () => {
      const childFinalizer = vi.fn();
      const scope = makeScope();
      scope.close(Exit.interrupt);
      const child = scope.fork();
      child.addFinalizer(childFinalizer); // child가 이미 closed → 즉시 실행
      expect(childFinalizer).toHaveBeenCalledTimes(1);
      expect(Exit.isInterrupt(childFinalizer.mock.calls[0][0])).toBe(true);
    });

    it('부모는 자식 링크를 등록 순서에 맞춰 LIFO로 정리한다', () => {
      const order: string[] = [];
      const scope = makeScope();
      scope.addFinalizer(() => order.push('parent-A'));
      const child = scope.fork();
      child.addFinalizer(() => order.push('child'));
      scope.addFinalizer(() => order.push('parent-B'));
      scope.close(Exit.success);
      expect(order).toEqual(['parent-B', 'child', 'parent-A']);
    });

    it('여러 자식을 임의 순서로 self-close해도 디등록이 정확하다 (head/middle/tail)', () => {
      const parentFinalizer = vi.fn();
      const scope = makeScope();
      const c1 = scope.fork();
      scope.addFinalizer(parentFinalizer); // 떼이는 링크들 사이에 남는 것
      const c2 = scope.fork();
      const c3 = scope.fork();
      const f1 = vi.fn();
      const f2 = vi.fn();
      const f3 = vi.fn();
      c1.addFinalizer(f1);
      c2.addFinalizer(f2);
      c3.addFinalizer(f3);

      // 가운데(c2) → 머리(c1) → 꼬리(c3) 순으로 self-close
      c2.close(Exit.success);
      c1.close(Exit.success);
      c3.close(Exit.success);
      expect(f1).toHaveBeenCalledTimes(1);
      expect(f2).toHaveBeenCalledTimes(1);
      expect(f3).toHaveBeenCalledTimes(1);
      expect(parentFinalizer).not.toHaveBeenCalled();

      // 자식의 close는 멱등이라 finalizer 횟수는 링크가 남아도 같다 — 부모가 자식을 다시 부르는지로 디등록을 본다.
      const closes = [c1, c2, c3].map(child => vi.spyOn(child, 'close'));
      scope.close(Exit.success);
      for (const close of closes) {
        expect(close).not.toHaveBeenCalled();
      }
      expect(parentFinalizer).toHaveBeenCalledTimes(1);
      expect(f1).toHaveBeenCalledTimes(1);
      expect(f2).toHaveBeenCalledTimes(1);
      expect(f3).toHaveBeenCalledTimes(1);
    });

    it('일부 자식만 self-close된 뒤 부모가 닫히면 남은 자식만 전파된다', () => {
      const scope = makeScope();
      const alive = scope.fork();
      const dead = scope.fork();
      const aliveFinalizer = vi.fn();
      const deadFinalizer = vi.fn();
      alive.addFinalizer(aliveFinalizer);
      dead.addFinalizer(deadFinalizer);

      dead.close(Exit.success); // 먼저 죽음 → 부모에서 디등록
      expect(deadFinalizer).toHaveBeenCalledTimes(1);

      scope.close(Exit.interrupt); // 남은 alive만 Interrupt로 닫힘
      expect(aliveFinalizer).toHaveBeenCalledTimes(1);
      expect(Exit.isInterrupt(aliveFinalizer.mock.calls[0][0])).toBe(true);
      expect(deadFinalizer).toHaveBeenCalledTimes(1); // 재실행 없음
    });
  });
});

describe('Scope — lazy child(makeLazyChildScope)', () => {
  it('finalizer 없이 close하면 no-op이고 부모는 영향받지 않는다', () => {
    const parentFinalizer = vi.fn();
    const parent = makeScope();
    parent.addFinalizer(parentFinalizer);
    const child = makeLazyChildScope(parent);
    expect(() => child.close(Exit.success)).not.toThrow();
    // 부모는 자식 close에 영향받지 않고, 부모 close 시 자기 finalizer만 1회.
    parent.close(Exit.success);
    expect(parentFinalizer).toHaveBeenCalledTimes(1);
  });

  it('깊은 lazy 체인: leaf가 finalizer 등록 → root.close가 1회 cascade', () => {
    const f = vi.fn();
    const a = makeScope();
    const b = a.fork(); // 실재 child — ScopeImpl.fork는 lazy를 만들지 않는다
    const c = makeLazyChildScope(b); // lazy 중간
    const d = makeLazyChildScope(c); // lazy leaf
    d.addFinalizer(f); // → d,c materialize, b는 실재
    a.close(Exit.interrupt);
    expect(f).toHaveBeenCalledTimes(1);
    expect(Exit.isInterrupt(f.mock.calls[0][0])).toBe(true);
  });

  it('lazy-only 체인: makeLazyChildScope 중첩 후 leaf 등록 → root.close가 1회 cascade', () => {
    const f = vi.fn();
    const root = makeScope();
    const l1 = makeLazyChildScope(root);
    const l2 = l1.fork(); // lazy
    const l3 = l2.fork(); // lazy leaf
    l3.addFinalizer(f);
    root.close(Exit.interrupt);
    expect(f).toHaveBeenCalledTimes(1);
    expect(Exit.isInterrupt(f.mock.calls[0][0])).toBe(true);
  });

  it('같은 lazy child에 addFinalizer 2회 → 한 실재 child에 등록, close 시 LIFO', () => {
    const order: number[] = [];
    const parent = makeScope();
    const child = makeLazyChildScope(parent);
    child.addFinalizer(() => order.push(1));
    child.addFinalizer(() => order.push(2));
    child.close(Exit.success);
    expect(order).toEqual([2, 1]);
  });

  it('lazy close는 멱등 — 실체화 후 두 번 close해도 finalizer 1회', () => {
    const f = vi.fn();
    const parent = makeScope();
    const child = makeLazyChildScope(parent);
    child.addFinalizer(f);
    child.close(Exit.success);
    child.close(Exit.success);
    child.close(Exit.interrupt);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('lazy close 후 addFinalizer는 저장된 exit로 즉시 실행(실체화 전)', () => {
    const f = vi.fn();
    const parent = makeScope();
    const child = makeLazyChildScope(parent);
    child.close(Exit.fail('boom')); // 실체화 전 close
    child.addFinalizer(f); // → 실체화 후 ScopeImpl closed-path
    expect(f).toHaveBeenCalledTimes(1);
    expect(Exit.isFailure(f.mock.calls[0][0])).toBe(true);
    if (Exit.isFailure(f.mock.calls[0][0])) {
      expect(f.mock.calls[0][0].error).toBe('boom');
    }
  });

  it('lazy close 후 addFinalizer는 저장된 exit로 즉시 실행(실체화 후)', () => {
    const f1 = vi.fn();
    const f2 = vi.fn();
    const parent = makeScope();
    const child = makeLazyChildScope(parent);
    child.addFinalizer(f1); // 실체화
    child.close(Exit.success);
    expect(f1).toHaveBeenCalledTimes(1);
    child.addFinalizer(f2); // 이미 닫힌 실재 → 즉시 실행
    expect(f2).toHaveBeenCalledTimes(1);
    expect(Exit.isSuccess(f2.mock.calls[0][0])).toBe(true);
  });

  // 닫히지 않은 lazy가 닫힌 부모 아래에서 실체화되면 부모 exit를 받는다.
  it('이미 닫힌 부모에서 lazy fork → finalizer는 부모 exit로 정확히 1회', () => {
    const f = vi.fn();
    const parent = makeScope();
    parent.close(Exit.interrupt);
    const child = makeLazyChildScope(parent);
    child.addFinalizer(f); // 실체화 → 닫힌 부모에서 fork → 부모 exit로 즉시
    expect(f).toHaveBeenCalledTimes(1);
    expect(Exit.isInterrupt(f.mock.calls[0][0])).toBe(true);
  });

  it('실체화 전에 닫힌 lazy의 늦은 finalizer는 부모가 다른 exit로 닫혀 있어도 자기 exit를 받는다', () => {
    const f = vi.fn();
    const parent = makeScope();
    const child = makeLazyChildScope(parent);
    child.close(Exit.fail('own'));
    parent.close(Exit.interrupt);
    child.addFinalizer(f);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toEqual(Exit.fail('own'));
  });

  it('닫힌 lazy의 늦은 finalizer는 열린 조상 lazy를 실체화하지 않는다 — 조상의 링크는 자기 첫 finalizer 때 붙는다', () => {
    const order: string[] = [];
    const root = makeScope();
    root.addFinalizer(() => order.push('g1'));
    const mid = makeLazyChildScope(root);
    const leaf = makeLazyChildScope(mid);
    leaf.close(Exit.success);
    leaf.addFinalizer(() => order.push('late'));
    root.addFinalizer(() => order.push('g2'));
    mid.addFinalizer(() => order.push('mid'));
    root.close(Exit.success);
    expect(order).toEqual(['late', 'mid', 'g2', 'g1']);
  });

  it('명시적 child close 후 parent close → child finalizer 재실행 없음', () => {
    const childFinalizer = vi.fn();
    const parentFinalizer = vi.fn();
    const parent = makeScope();
    parent.addFinalizer(parentFinalizer);
    const child = makeLazyChildScope(parent);
    child.addFinalizer(childFinalizer); // 실체화
    child.close(Exit.success);
    expect(childFinalizer).toHaveBeenCalledTimes(1);
    expect(parentFinalizer).not.toHaveBeenCalled();
    parent.close(Exit.success);
    expect(parentFinalizer).toHaveBeenCalledTimes(1);
    expect(childFinalizer).toHaveBeenCalledTimes(1); // 재실행 없음(self-unlink)
  });

  it('형제 lazy child 독립성 — 한 형제의 close는 다른 형제를 닫지 않고, 각자 제 exit로 해제된다', () => {
    const materializedFinalizer = vi.fn();
    const untouchedFinalizer = vi.fn();
    const parent = makeScope();
    const materialized = makeLazyChildScope(parent);
    const untouched = makeLazyChildScope(parent);
    materialized.addFinalizer(materializedFinalizer);
    materialized.close(Exit.success);
    untouched.addFinalizer(untouchedFinalizer);
    expect(untouchedFinalizer).not.toHaveBeenCalled();
    parent.close(Exit.interrupt);
    expect(materializedFinalizer).toHaveBeenCalledTimes(1);
    expect(materializedFinalizer.mock.calls[0][0]).toEqual(Exit.success);
    expect(untouchedFinalizer).toHaveBeenCalledTimes(1);
    expect(untouchedFinalizer.mock.calls[0][0]).toEqual(Exit.interrupt);
  });
});
