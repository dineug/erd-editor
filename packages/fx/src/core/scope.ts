import { Exit } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';

type Finalizer = (exit: Exit<unknown, unknown>) => void;

export interface Scope {
  addFinalizer(finalizer: Finalizer): void;
  /** LIFO·멱등. 등록된 finalizer와 자식 scope를 역순으로 닫는다. finalizer의 throw는 나머지를 막지 않고 훅으로 보고한다. */
  close(exit: Exit<unknown, unknown>): void;
  /**
   * 자식 scope를 만든다 — 이 scope가 닫히면 같은 exit로 닫히고, 먼저 닫히면 여기서 떨어진다.
   * 실재 scope의 fork는 즉시 실재하고 lazy scope의 fork는 lazy 자식이다. 이미 닫힌 scope의 fork는 닫힌 채 나온다.
   * fx 안의 실행기는 첫 finalizer 때만 실체화하는 lazy 자식을 쓰고, 즉시 fork는 Runtime.run과 lazy 자식의 실체화가 쓴다.
   */
  fork(): Scope;
}

interface FinalizerNode {
  readonly finalizer: Finalizer;
  prev: FinalizerNode | null;
  next: FinalizerNode | null;
}

function runFinalizer(
  finalizer: Finalizer,
  exit: Exit<unknown, unknown>
): void {
  try {
    finalizer(exit);
  } catch (error) {
    // finalizer의 defect가 나머지 LIFO 정리를 막지 않게 격리하되, 전할 곳이 없으니 훅으로 보고한다.
    reportUnhandledError(error);
  }
}

// 비공개 멤버는 private 키워드다 — 브라우저 하한에 맞춘 빌드가 #private를 WeakMap으로 내려, 구독마다 만드는
// 객체의 생성이 몇 배 느려진다.
class ScopeImpl implements Scope {
  private head: FinalizerNode | null = null; // 가장 먼저 등록된 것
  private tail: FinalizerNode | null = null; // 가장 나중(LIFO 시작점)
  private closed = false;
  // close 시점의 Exit(초기값은 더미 — close 전엔 관찰 안 됨).
  private closeExit: Exit<unknown, unknown> = Exit.interrupt;

  private append(finalizer: Finalizer): FinalizerNode {
    const node: FinalizerNode = { finalizer, prev: this.tail, next: null };
    if (this.tail) {
      this.tail.next = node;
    } else {
      this.head = node;
    }
    this.tail = node;
    return node;
  }

  private unlink(node: FinalizerNode): void {
    if (node.prev) {
      node.prev.next = node.next;
    } else if (this.head === node) {
      this.head = node.next;
    }
    if (node.next) {
      node.next.prev = node.prev;
    } else if (this.tail === node) {
      this.tail = node.prev;
    }
    node.prev = null;
    node.next = null;
  }

  addFinalizer(finalizer: Finalizer): void {
    if (this.closed) {
      // 이미 닫힌 scope — 누수 방지를 위해 저장된 exit로 즉시 실행한다.
      runFinalizer(finalizer, this.closeExit);
      return;
    }
    this.append(finalizer);
  }

  close(exit: Exit<unknown, unknown>): void {
    if (this.closed) return; // 멱등
    this.closed = true; // 재진입 안전: 실행 전에 닫힘으로 표시
    this.closeExit = exit;
    // 리스트를 떼어 tail→head(LIFO)로 순회(순회 중 추가/제거 없음 — closed 가드).
    let node = this.tail;
    this.head = null;
    this.tail = null;
    while (node) {
      const prev = node.prev;
      runFinalizer(node.finalizer, exit);
      node = prev;
    }
  }

  fork(): Scope {
    const child = new ScopeImpl();

    if (this.closed) {
      // 부모가 이미 닫혔으면 자식을 곧장 닫는다.
      child.close(this.closeExit);
      return child;
    }

    // 부모 close → 자식 close (현재 LIFO 위치에 링크)
    const link = this.append(exit => child.close(exit));

    // 자식이 먼저 닫히면 부모에서 링크를 제거(누수·중복 close 방지; 부모 close 경로면 closed 가드로 no-op).
    child.addFinalizer(() => {
      if (this.closed) return;
      this.unlink(link);
    });

    return child;
  }
}

/**
 * 새 루트 Scope를 만든다(터미널이 구독 시작 시 1개 생성, 항상 실재).
 *
 * @example
 * ```ts
 * const scope = makeScope();
 * scope.addFinalizer(() => cleanup());
 * scope.close(Exit.success); // finalizer LIFO 해제
 * ```
 */
export function makeScope(): Scope {
  return new ScopeImpl();
}

/** 내부 재귀 핸들 — lazy child scope의 비공개 확장(공개 Scope는 넓히지 않음). */
interface LazyScope extends Scope {
  /** 이미 실재면 반환, 아니면 부모를 먼저 실체화한 뒤 자신을 fork. */
  materialize(): Scope;
}

function isLazyScope(scope: Scope): scope is LazyScope {
  return 'materialize' in scope;
}

/** lazy면 실체화, 아니면(=실재 root/ScopeImpl) 그대로. */
function materializeScope(scope: Scope): Scope {
  return isLazyScope(scope) ? scope.materialize() : scope;
}

/**
 * lazy child scope — addFinalizer 최초 호출 시에만 실재 ScopeImpl을 fork한다(비용 0).
 * 모든 불변 로직은 실재 ScopeImpl에 위임하고 래퍼는 라우터일 뿐이다.
 */
export function makeLazyChildScope(parent: Scope): Scope {
  let real: Scope | null = null;
  let closed = false;
  let closeExit: Exit<unknown, unknown> = Exit.interrupt;

  const ensureReal = (): Scope => {
    if (real) return real;
    // 부모를 먼저 실체화 → root-first 링크.
    real = materializeScope(parent).fork();
    // 닫힌 뒤 자식 lazy가 실체화를 요구했으면 곧장 닫는다 — 그 자식은 닫힌 부모의 fork라 부모 exit로 닫힌다.
    if (closed) {
      real.close(closeExit);
    }
    return real;
  };

  const lazy: LazyScope = {
    addFinalizer(finalizer: Finalizer): void {
      if (closed && real === null) {
        // 실체화 전에 닫혔다 — 해제할 것이 없으니 조상을 실체화하지 않고 자기 exit로 곧장 돌린다.
        runFinalizer(finalizer, closeExit);
        return;
      }
      ensureReal().addFinalizer(finalizer);
    },
    close(exit: Exit<unknown, unknown>): void {
      if (closed) return; // 멱등 + 재실체화 방지
      closed = true;
      closeExit = exit;
      // 실체화 안 됐으면 해제할 것이 없다(no-op). close는 실체화하지 않는다.
      if (real) {
        real.close(exit);
      }
    },
    fork(): Scope {
      return makeLazyChildScope(lazy);
    },
    materialize(): Scope {
      return ensureReal();
    },
  };

  return lazy;
}
