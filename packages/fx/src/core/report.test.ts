import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { Exit } from '@/core/exit';
import {
  getUnhandledErrorHook,
  reportUnhandledError,
  reportUnhandledFailure,
  setUnhandledErrorHook,
  type UnhandledErrorHook,
} from '@/core/report';
import * as publicBarrel from '@/index';
import { captureUnhandled, thrownBy } from '@/test-utils';

/** queueMicrotask를 가로채 job을 손에 쥔다. 돌려받은 stop을 부르기 전까지 job은 돌지 않는다. */
function holdMicrotasks(): { jobs: Array<() => void>; stop: () => void } {
  const jobs: Array<() => void> = [];
  const spy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(job => {
    jobs.push(job);
  });
  return { jobs, stop: () => spy.mockRestore() };
}

afterEach(() => {
  vi.restoreAllMocks();
  setUnhandledErrorHook(null);
});

describe('reportUnhandledError', () => {
  it('훅이 없으면 동기로 던지지 않고 마이크로태스크 job에서 같은 오류를 다시 던진다', () => {
    const boom = new Error('boom');
    const held = holdMicrotasks();
    try {
      expect(() => reportUnhandledError(boom)).not.toThrow();
    } finally {
      held.stop();
    }
    expect(held.jobs).toHaveLength(1);
    expect(thrownBy(held.jobs[0])).toBe(boom);
  });

  it('훅이 있으면 동기로는 부르지 않고 마이크로태스크에서 보고 순서대로 받는다', async () => {
    const captured = captureUnhandled();
    try {
      const e1 = new Error('e1');
      const e2 = 'e2';
      const e3 = { reason: 'e3' };
      reportUnhandledError(e1);
      reportUnhandledError(e2);
      reportUnhandledError(e3);
      expect(captured.errors).toEqual([]);
      await captured.flush();
      expect(captured.errors).toHaveLength(3);
      expect(captured.errors[0]).toBe(e1);
      expect(captured.errors[1]).toBe(e2);
      expect(captured.errors[2]).toBe(e3);
    } finally {
      captured.restore();
    }
  });

  it('훅은 보고 시점의 것이다 — restore 뒤 flush해도 그때 훅이 받고 다음 보고는 기본으로 간다', async () => {
    const captured = captureUnhandled();
    const early = new Error('early');
    reportUnhandledError(early);
    captured.restore();
    await captured.flush();
    expect(captured.errors).toEqual([early]);
    expect(captured.errors[0]).toBe(early);

    const late = new Error('late');
    const held = holdMicrotasks();
    try {
      reportUnhandledError(late);
    } finally {
      held.stop();
    }
    expect(held.jobs).toHaveLength(1);
    expect(thrownBy(held.jobs[0])).toBe(late);
    expect(captured.errors).toEqual([early]);
  });

  it('훅의 throw는 다시 보고하지 않고 job을 그대로 빠져나간다', () => {
    const hookBoom = new Error('hook boom');
    const seen: unknown[] = [];
    setUnhandledErrorHook(error => {
      seen.push(error);
      throw hookBoom;
    });
    const held = holdMicrotasks();
    try {
      reportUnhandledError('original');
      expect(held.jobs).toHaveLength(1);
      expect(thrownBy(held.jobs[0])).toBe(hookBoom);
      expect(held.jobs).toHaveLength(1);
    } finally {
      held.stop();
    }
    expect(seen).toEqual(['original']);
  });

  it('null은 기본으로 되돌리고 반환된 restore는 직전 훅을 복원한다', () => {
    const h1: UnhandledErrorHook = () => undefined;
    const h2: UnhandledErrorHook = () => undefined;
    expect(getUnhandledErrorHook()).toBeNull();
    const r1 = setUnhandledErrorHook(h1);
    expect(getUnhandledErrorHook()).toBe(h1);
    const r2 = setUnhandledErrorHook(h2);
    expect(getUnhandledErrorHook()).toBe(h2);
    r2();
    expect(getUnhandledErrorHook()).toBe(h1);
    const r3 = setUnhandledErrorHook(null);
    expect(getUnhandledErrorHook()).toBeNull();
    r3();
    expect(getUnhandledErrorHook()).toBe(h1);
    r1();
    expect(getUnhandledErrorHook()).toBeNull();
  });

  it('captureUnhandled의 restore는 멱등이다 — 두 번 불러도 바깥 수집기를 되살리지 않는다', () => {
    const outer = captureUnhandled();
    const inner = captureUnhandled();
    const innerHook = getUnhandledErrorHook();
    expect(innerHook).not.toBeNull();
    inner.restore();
    const outerHook = getUnhandledErrorHook();
    expect(outerHook).not.toBeNull();
    expect(outerHook).not.toBe(innerHook);
    outer.restore();
    expect(getUnhandledErrorHook()).toBeNull();
    inner.restore();
    expect(getUnhandledErrorHook()).toBeNull();
  });

  it('captureUnhandled의 restore는 LIFO다 — 순서가 뒤바뀐 restore는 던지고 훅을 그대로 둔다', () => {
    const outer = captureUnhandled();
    const inner = captureUnhandled();
    const innerHook = getUnhandledErrorHook();

    expect(() => outer.restore()).toThrow(/LIFO/);
    expect(getUnhandledErrorHook()).toBe(innerHook);

    inner.restore();
    const outerHook = getUnhandledErrorHook();
    expect(outerHook).not.toBeNull();
    expect(outerHook).not.toBe(innerHook);
    outer.restore();
    expect(getUnhandledErrorHook()).toBeNull();
  });

  it('captureUnhandled의 restore는 캡처 안에서 바꾼 훅이 남아 있으면 던진다', () => {
    const captured = captureUnhandled();
    const own: UnhandledErrorHook = () => undefined;
    const restoreOwn = setUnhandledErrorHook(own);

    expect(() => captured.restore()).toThrow(/LIFO/);
    expect(getUnhandledErrorHook()).toBe(own);

    restoreOwn();
    captured.restore();
    expect(getUnhandledErrorHook()).toBeNull();
  });

  it('captureUnhandled의 flush는 then 두 겹 안에서 부른 보고까지 기다린다', async () => {
    const captured = captureUnhandled();
    try {
      const deep = new Error('deep');
      void Promise.resolve().then(() => {
        void Promise.resolve().then(() => {
          reportUnhandledError(deep);
        });
      });

      await captured.flush();

      expect(captured.errors).toEqual([deep]);
      expect(captured.errors[0]).toBe(deep);
    } finally {
      captured.restore();
    }
  });
});

describe('reportUnhandledFailure', () => {
  it('UnknownError는 defect를 풀어 올리고 타입드 오류와 같은 모양의 도메인 값은 그대로 올린다', async () => {
    const captured = captureUnhandled();
    try {
      const boom = new Error('boom');
      const lookalike = { _tag: 'UnknownError', defect: 'domain' };
      reportUnhandledFailure(Exit.unknownError(boom));
      reportUnhandledFailure('typed');
      reportUnhandledFailure(lookalike);
      await captured.flush();
      expect(captured.errors).toHaveLength(3);
      expect(captured.errors[0]).toBe(boom);
      expect(captured.errors[1]).toBe('typed');
      expect(captured.errors[2]).toBe(lookalike);
    } finally {
      captured.restore();
    }
  });

  it('동기로는 부르지 않는다 — 보고 호출부의 스택에서 훅이 돌지 않는다', () => {
    const seen: unknown[] = [];
    setUnhandledErrorHook(error => {
      seen.push(error);
    });
    const held = holdMicrotasks();
    try {
      reportUnhandledFailure(Exit.unknownError('defect'));
    } finally {
      held.stop();
    }
    expect(seen).toEqual([]);
    expect(held.jobs).toHaveLength(1);
    held.jobs[0]();
    expect(seen).toEqual(['defect']);
  });
});

describe('공개 표면', () => {
  it('배럴은 훅 교체·조회와 보고 함수 둘을 올린다', () => {
    expect(publicBarrel.setUnhandledErrorHook).toBe(setUnhandledErrorHook);
    expect(publicBarrel.getUnhandledErrorHook).toBe(getUnhandledErrorHook);
    expect(publicBarrel.reportUnhandledError).toBe(reportUnhandledError);
    expect(publicBarrel.reportUnhandledFailure).toBe(reportUnhandledFailure);
  });
});
