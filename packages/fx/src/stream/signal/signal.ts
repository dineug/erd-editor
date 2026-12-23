import { reportUnhandledError } from '@/core/report';
import { deliverAll, type FanOutRegistry } from '@/stream/_deliver';
import { push, start } from '@/stream/sink-signal';
import { Stream } from '@/stream/stream';
import { type Sink, TalkbackKind } from '@/stream/types';

/** 현재값을 동기로 읽는 읽기 전용 신호다. set이 타입에 없고 T에 공변이라 좁은 Signal이 넓은 자리에 들어간다. */
export interface ReadonlySignal<T> extends Stream<T, never, never> {
  /**
   * 현재값(live)을 동기 조회한다. 트랜잭션이 열려 있으면 그 안에서 쓴 값이다.
   *
   * @example
   * ```ts
   * count.get(); // 0
   * ```
   */
  get(): T;
}

/** Signal.make가 돌려주는 쓰기 가능한 신호다. in out과 함수 속성 set으로 T에 불변이라 좁은 신호를 넓은 Signal 자리에 넘기면 타입 오류다. */
export interface Signal<in out T> extends ReadonlySignal<T> {
  /**
   * 값을 바꾸고 구독자 전원에 동기 통지한다. 같은 값(Object.is)이면 no-op이고 통지 중 재진입 set은
   * throw다. 구독자가 던져도 set은 던지지 않는다. 든 트랜잭션이 열려 있으면 값만 바꾸고 통지는 확정으로
   * 미룬다. 함수 속성이라 교차 타입을 거친 구조 비교에서도 매개변수가 반변으로 비교된다.
   *
   * @example
   * ```ts
   * count.set(1);
   * ```
   */
  set: (value: T) => void;
  /**
   * .get/.set 없는 읽기전용 base Stream 뷰를 반환한다(같은 셀을 behavior 구독하되 생산자 API 비노출).
   * 새 래퍼라 signal !== signal.asStream()(동일성이 아니라 뷰).
   *
   * @example
   * ```ts
   * const view = count.asStream(); // Stream — .get/.set 없음
   * ```
   */
  asStream(): Stream<T, never, never>;
}

/** begin이 연 자리 하나다. commit과 rollback 가운데 먼저 부른 것만 듣고 그 뒤의 호출은 no-op이다. */
export interface SignalTransactionHandle {
  /**
   * 확정한다. 안쪽 자리면 바깥 자리에 합치고, 가장 바깥 자리면 값이 달라진 신호마다 한 번 통지한다.
   * rollbackOnly 자리의 commit은 rollback과 같다.
   */
  commit(): void;
  /** 이 자리를 연 뒤의 쓰기를 모두 되돌린다. 통지는 없다. */
  rollback(): void;
}

/** begin의 선택지. */
export interface SignalBeginOptions {
  /**
   * 되감기만 하는 자리다. 어떻게 닫아도 되감긴다. 이 자리와 그 안에 겹쳐 연 자리의 쓰기는 남지 않으므로
   * 통지 중인 신호를 써도 재진입으로 치지 않고 값만 바꾼다.
   */
  readonly rollbackOnly?: boolean;
}

/**
 * 함께 확정되고 함께 되감기는 신호의 트랜잭션이다. 신호를 받아 두고 begin으로 연다. 열려 있는 동안
 * 든 신호의 set은 값만 바꾸고, 열려 있지 않을 때 든 신호는 트랜잭션 밖의 신호처럼 그 자리에서 통지한다.
 */
export interface SignalTransaction {
  /** 신호를 이 트랜잭션에 넣는다. Signal.make가 만든 신호가 아니면 TypeError, 닫히지 않은 다른 트랜잭션에 든 신호면 throw다. */
  adopt<T>(signal: Signal<T>): Signal<T>;
  /** 연다. 겹쳐 열 수 있고 안쪽 자리는 바깥 자리의 저장점이다. */
  begin(options?: SignalBeginOptions): SignalTransactionHandle;
  /** 닫는다. 열린 자리는 되감기고 들었던 신호는 트랜잭션 밖의 신호로 돌아간다. 닫힌 뒤에는 열지 못한다. */
  dispose(): void;
  /** 든 신호 전체의 값의 신원이다. 든 신호가 쓰일 때마다 새 객체이고, 되감기면 그 자리를 열 때의 객체다. */
  readonly revision: object;
}

/** 트랜잭션의 선택지. */
export interface SignalTransactionOptions {
  /**
   * 든 신호가 구독될 때마다 구독이 서기 전에 불린다. 던지면 그 구독은 서지 않는다 — run의 throw라 터미널이
   * 그 구독의 Failure로 접고, SubscriptionRefusedError면 접지 않고 구독을 시작한 줄로 되던진다. 열려 있는
   * 동안의 구독을 받지 않으려는 소유자가 여기서 거절을 던진다.
   */
  readonly onSubscribe?: () => void;
  /**
   * 확정의 통지가 끝난 뒤에 불린다 — 가장 바깥 자리의 commit과 열려 있지 않을 때의 set이다. 통지나 든
   * 신호의 첫 배달 도중의 확정은 가장 바깥 겹이 끝날 때 한 번에 친다. 여기서 던지면 값과 통지가 끝난 뒤
   * 그 commit이나 set이 던지고, 같은 겹에서 먼저 난 오류가 있으면 그것을 되던지고 이것은 보고한다.
   */
  readonly onCommit?: () => void;
}

interface OpenScope {
  /** 쓰기를 되돌리는 클로저 — 일어난 순서대로 쌓이고 되감을 때 거꾸로 돈다. */
  readonly undo: (() => void)[];
  /** 확정 때 통지를 물을 신호 — 처음 쓰인 순서이고 신호마다 하나다. */
  readonly pending: Set<() => void>;
  readonly revision: object;
  readonly rollbackOnly: boolean;
  /** 이 자리나 바깥 자리 가운데 되감기만 하는 자리가 있다 — 여기의 쓰기는 어느 길로도 남지 않는다. */
  readonly dry: boolean;
  settled: boolean;
}

interface TransactionState {
  readonly open: OpenScope[];
  /** 열린 자리가 처음 쓰기 전의 값 — 신호마다 하나이고 열린 자리가 모두 닫히면 비운다. */
  readonly base: Map<object, unknown>;
  /** 지금 돌고 있는 통지의 겹 — 확정의 통지와 든 신호의 첫 배달이 한 겹씩이다. */
  flushing: number;
  /** 통지 도중의 확정이 onCommit을 미뤘다 — 가장 바깥 겹이 끝날 때 한 번 부른다. */
  owed: boolean;
  revision: object;
  readonly onSubscribe: (() => void) | null;
  readonly onCommit: (() => void) | null;
  closed: boolean;
}

/** 마지막 원소 — Array.prototype.at은 지원하는 브라우저 하한에 없다. */
const lastOf = <T>(items: readonly T[] | undefined): T | undefined =>
  items?.[items.length - 1];

class SignalImpl<T> extends Stream<T, never, never> implements Signal<T> {
  #current: T;
  /** 구독자 전원이 마지막으로 받은 값. 트랜잭션이 열려 있지 않으면 늘 #current와 같다. */
  #delivered: T;
  /** 구독마다 하나인 전달 래퍼 — 같은 sink를 두 번 구독해도 등록은 둘이고 끝난 구독의 talkback은 남의 등록을 건드리지 않는다. */
  readonly #targets = new Set<Sink<T, never>>();
  /** 통지 라운드의 생존 술어 — Cancel로 떠났거나 던져 떼인 구독에는 보내지 않는다. Signal은 끝나지 않아 종료 라운드가 없다. */
  readonly #registry: FanOutRegistry<T, never> = {
    isLive: target => this.#targets.has(target),
    drop: target => {
      this.#targets.delete(target);
    },
  };
  /** 통지 중 재진입 가드 — 재진입 set은 버그라 던진다. */
  #notifying = false;
  #transaction: TransactionState | null = null;
  /** 열린 자리의 pending에 드는 이 신호의 통지 — 신원이 하나라 Set이 중복을 거른다. */
  readonly #notify = (): void => {
    this.#emit();
  };

  constructor(initial: T) {
    // 구독 함수는 super에 저장만 된다(동기 미호출) — 필드는 구독 시점에 읽히므로 초기화 순서가 안전하다.
    super((_env, sink) => this.#subscribe(sink));
    this.#current = initial;
    this.#delivered = initial;
  }

  #subscribe(sink: Sink<T, never>): void {
    const transaction = this.#live();
    transaction?.onSubscribe?.();
    // 확정 통지가 남은 신호를 다른 신호의 구독자가 구독한다 — 남은 통지를 먼저 내 첫 값이 get()과 같게 한다.
    if (
      transaction !== null &&
      transaction.open.length === 0 &&
      !this.#notifying
    ) {
      this.#emit();
    }
    const target: Sink<T, never> = signal => sink(signal);
    this.#targets.add(target);
    // 배달도 통지다 — 재진입 set이 여기서만 조용히 통과하면 같은 값이 두 번 나간다. 통지 중 재구독은
    // 허용해야 하므로 prev를 저장·복원해 바깥 set의 가드를 되돌리지 않는다.
    const prev = this.#notifying;
    this.#notifying = true;
    // 든 신호의 첫 배달도 통지의 한 겹이다 — 그 안의 확정이 미룬 onCommit은 배달이 끝난 뒤에 한 번 간다.
    if (transaction !== null) {
      transaction.flushing += 1;
    }
    let rising = false;
    // 구독 배달이 던지면 등록을 걷는다 — 남으면 실패한 구독이 이후 set을 받는 유령이 된다.
    try {
      sink(
        start(kind => {
          if (kind === TalkbackKind.Cancel) {
            this.#targets.delete(target);
          }
        })
      );
      // 마지막으로 통지된 값 1회. Start 중 Cancel한 구독에는 보내지 않고, 열린 자리가 쓴 값은 내지 않는다.
      if (this.#targets.has(target)) {
        sink(push(this.#delivered));
      }
    } catch (error) {
      rising = true;
      this.#targets.delete(target);
      throw error;
    } finally {
      this.#notifying = prev;
      this.#drain();
      if (transaction !== null) {
        transaction.flushing -= 1;
        SignalImpl.#payOwedCommit(transaction, rising);
      }
    }
  }

  get(): T {
    return this.#current;
  }

  set(value: T): void {
    const transaction = this.#live();
    const open = lastOf(transaction?.open);
    if (this.#notifying && open?.dry !== true) {
      // 재진입 set은 어떤 구독자의 콜백 안에서만 발생한다. 그 throw는 형제와 바깥 set에 닿지 않으므로
      // (구독자의 콜백이면 보고, 연산자의 콜백이면 그 구독의 Failure) 상태 무결성은 지켜진다.
      throw new Error(
        'Signal.set was re-entered: it cannot be set again while its change is being notified. ' +
          'Do not set a Signal from a subscriber of the same Signal. ' +
          'A transaction does not lift this: write after the notification, or to another Signal.'
      );
    }
    if (Object.is(value, this.#current)) {
      return; // 무변경 — 통지 없음
    }
    if (transaction === null) {
      this.#current = value;
      this.#emit();
      return;
    }
    transaction.revision = {};
    if (open !== undefined) {
      const before = this.#current;
      if (!transaction.base.has(this)) {
        transaction.base.set(this, before);
      }
      open.undo.push(() => {
        this.#current = before;
      });
      open.pending.add(this.#notify);
      this.#current = value;
      return;
    }
    // 열려 있지 않을 때의 쓰기 하나가 확정 하나다.
    this.#current = value;
    SignalImpl.#flush(transaction, [this.#notify]);
  }

  asStream(): Stream<T, never, never> {
    return Stream.make((env, sink) => this.run(env, sink));
  }

  /** 닫히지 않은 트랜잭션 — 닫힌 트랜잭션에 들었던 신호는 트랜잭션 밖의 신호와 같다. */
  #live(): TransactionState | null {
    const transaction = this.#transaction;
    return transaction === null || transaction.closed ? null : transaction;
  }

  /**
   * 구독자가 마지막으로 받은 값과 열린 자리가 쓰지 않은 값이 다르면 통지한다. 통지 도중 구독자가 열고
   * 닫지 않은 자리의 값은 그 자리의 확정이 낸다. 통지 중인 신호에 여기서 닿는 길은 통지 전에 쓴 자리를
   * 그 신호의 구독자가 확정하는 것뿐이다 — 재진입이라 throw이고 값은 지금 도는 통지 뒤에 나간다.
   */
  #emit(): void {
    const base = this.#live()?.base;
    const value =
      base !== undefined && base.has(this)
        ? (base.get(this) as T)
        : this.#current;
    if (Object.is(this.#delivered, value)) {
      return;
    }
    if (this.#notifying) {
      throw new Error(
        'Signal notification was re-entered: a transaction that wrote this Signal cannot commit while it is being notified. ' +
          'Do not commit an outer transaction from a subscriber.'
      );
    }
    this.#delivered = value;
    this.#notifying = true;
    try {
      deliverAll([...this.#targets], push(value), this.#registry);
    } finally {
      this.#notifying = false;
    }
  }

  /**
   * 첫 배달이 끝난 자리에서 부른다. 그 배달 도중의 확정이 재진입으로 던지고 남긴 값을 지금 낸다 —
   * 남겨 두면 같은 값의 set이 no-op이라 구독자가 get()과 갈린 채 남는다. 열린 자리의 값은 그 자리의
   * 확정이 낸다.
   */
  #drain(): void {
    if (this.#notifying || Object.is(this.#delivered, this.#current)) {
      return;
    }
    const transaction = this.#live();
    if (transaction === null || transaction.open.length === 0) {
      this.#emit();
    }
  }

  /**
   * 확정 하나의 통지 — 신호마다 통지하고 한 신호가 던져도 나머지를 통지한다. 처음 던진 것은 onCommit
   * 뒤에 되던지고 둘째부터는 한 건씩 보고한다. 통지나 첫 배달 도중의 확정은 onCommit을 바깥 겹에 맡긴다.
   */
  static #flush(
    transaction: TransactionState,
    notifications: Iterable<() => void>
  ): void {
    let failure: { readonly error: unknown } | null = null;
    transaction.flushing += 1;
    for (const notify of notifications) {
      try {
        notify();
      } catch (error) {
        if (failure === null) {
          failure = { error };
        } else {
          reportUnhandledError(error);
        }
      }
    }
    transaction.flushing -= 1;
    transaction.owed = true;
    SignalImpl.#payOwedCommit(transaction, failure !== null);
    if (failure !== null) {
      throw failure.error;
    }
  }

  /**
   * 통지의 겹이 모두 끝났고 미룬 확정이 있으면 onCommit을 한 번 부른다. 같은 겹에서 먼저 난 오류가
   * 위로 올라가는 중이면 onCommit의 오류가 그것을 덮지 않게 보고한다.
   */
  static #payOwedCommit(transaction: TransactionState, rising: boolean): void {
    if (transaction.flushing !== 0 || !transaction.owed) {
      return;
    }
    transaction.owed = false;
    try {
      transaction.onCommit?.();
    } catch (error) {
      if (!rising) {
        throw error;
      }
      reportUnhandledError(error);
    }
  }

  /**
   * 신호의 트랜잭션을 만든다. 열려 있는 동안 든 신호의 set은 값만 바꾸고, 통지는 가장 바깥 자리의
   * 확정 때 처음 쓰인 순서로 신호마다 한 번 나간다. 통지가 시작될 때 모든 신호는 끝 값이다. 되감기는
   * 값을 되돌리고 통지하지 않는다.
   *
   * @example
   * ```ts
   * const transaction = Signal.transaction();
   * const count = transaction.adopt(Signal.make(0));
   * const handle = transaction.begin();
   * count.set(1); // 통지 없음 — count.get()은 1
   * handle.rollback(); // count.get()은 0, 통지 없음
   * ```
   */
  static transaction(
    options: SignalTransactionOptions = {}
  ): SignalTransaction {
    const state: TransactionState = {
      open: [],
      base: new Map(),
      flushing: 0,
      owed: false,
      revision: {},
      onSubscribe: options.onSubscribe ?? null,
      onCommit: options.onCommit ?? null,
      closed: false,
    };
    const settle = (target: OpenScope, commit: boolean): void => {
      if (target.settled) {
        return;
      }
      const keep = commit && !target.rollbackOnly;
      // 위에 남은 안쪽 자리도 함께 닫는다 — 닫지 않고 남긴 안쪽 자리는 되감긴다.
      const closing = state.open.splice(state.open.lastIndexOf(target));
      for (const scope of closing.reverse()) {
        scope.settled = true;
        if (scope !== target || !keep) {
          for (const undo of scope.undo.reverse()) {
            undo();
          }
          state.revision = scope.revision;
        }
      }
      if (state.open.length === 0) {
        state.base.clear();
      }
      if (!keep) {
        return;
      }
      const outer = lastOf(state.open);
      if (outer !== undefined) {
        for (const undo of target.undo) {
          outer.undo.push(undo);
        }
        for (const notify of target.pending) {
          outer.pending.add(notify);
        }
        return;
      }
      // 가장 바깥 자리 — 스택이 빈 뒤에 통지하므로 구독자가 다시 열거나 열지 않고 set해도 된다.
      SignalImpl.#flush(state, target.pending);
    };
    return {
      adopt: <A>(signal: Signal<A>): Signal<A> => {
        if (
          typeof signal !== 'object' ||
          signal === null ||
          !(#current in signal)
        ) {
          throw new TypeError(
            'Signal.transaction.adopt: not a Signal made by Signal.make.'
          );
        }
        if (state.closed) {
          throw new Error(
            'Signal.transaction.adopt: the transaction is closed.'
          );
        }
        if (signal.#live() !== null && signal.#transaction !== state) {
          throw new Error(
            'Signal.transaction.adopt: the Signal is already in another transaction, and it can be in one alone.'
          );
        }
        signal.#transaction = state;
        return signal;
      },
      begin: (
        beginOptions: SignalBeginOptions = {}
      ): SignalTransactionHandle => {
        if (state.closed) {
          throw new Error(
            'Signal.transaction.begin: the transaction is closed.'
          );
        }
        const rollbackOnly = beginOptions.rollbackOnly === true;
        const opened: OpenScope = {
          undo: [],
          pending: new Set(),
          revision: state.revision,
          rollbackOnly,
          dry: rollbackOnly || lastOf(state.open)?.dry === true,
          settled: false,
        };
        state.open.push(opened);
        return {
          commit: () => settle(opened, true),
          rollback: () => settle(opened, false),
        };
      },
      dispose: (): void => {
        const outermost = state.open[0];
        if (outermost !== undefined) {
          settle(outermost, false);
        }
        state.closed = true;
      },
      get revision() {
        return state.revision;
      },
    };
  }
}

/**
 * Signal 네임스페이스 — Signal.make(initial)로 현재값 보유 리액티브 셀을, Signal.transaction()으로
 * 함께 확정되고 되감기는 신호의 트랜잭션을 만든다(Subject/Stream 컨벤션).
 */
export const Signal = {
  make: <T>(initial: T): Signal<T> => new SignalImpl<T>(initial),
  transaction: (options?: SignalTransactionOptions): SignalTransaction =>
    SignalImpl.transaction(options),
};
