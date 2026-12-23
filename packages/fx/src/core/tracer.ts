import { createReference, type Reference } from '@/core/context';
import type { Exit } from '@/core/exit';

/** OTel SpanKind 패리티(문자열 유니온; 런타임 OTel enum 비의존). */
export type SpanKind =
  | 'internal'
  | 'server'
  | 'client'
  | 'producer'
  | 'consumer';

/** 한 스팬에서 다른 스팬으로의 관계(로컬 트리 한정 — span은 fx Span). */
export interface SpanLink {
  readonly span: Span;
  readonly attributes: Readonly<Record<string, unknown>>;
}

/** 스팬 수명 내 시점 이벤트. startTime은 epoch ms. */
export interface SpanEvent {
  readonly name: string;
  readonly startTime: number;
  readonly attributes: Readonly<Record<string, unknown>>;
}

/** 수명 상태 — Started(시작시각) | Ended(시작·종료시각 + 종료 Exit). 시각은 epoch ms. */
export type SpanStatus =
  | { readonly _tag: 'Started'; readonly startTime: number }
  | {
      readonly _tag: 'Ended';
      readonly startTime: number;
      readonly endTime: number;
      readonly exit: Exit<unknown, unknown>;
    };

/** OTel 데이터모델과 같은 모양의 fx Span. 이 패키지의 구현은 noOpSpan뿐이고 나머지는 tracer 구현이 채운다. */
export interface Span {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parent: Span | undefined;
  readonly kind: SpanKind;
  readonly status: SpanStatus;
  readonly attributes: ReadonlyMap<string, unknown>;
  readonly links: ReadonlyArray<SpanLink>;
  readonly events: ReadonlyArray<SpanEvent>;
  setAttribute(key: string, value: unknown): void;
  addLink(link: SpanLink): void;
  addEvent(name: string, attributes?: Record<string, unknown>): void;
  /**
   * (옵션) Stream 하향 Push 값 통지 — withSpan이 흐르는 값마다 호출한다(값 흐름 계측).
   * 미구현 span은 zero-cost: withSpan이 addPush 부재를 보고 탭 자체를 건너뛴다.
   * noOpSpan은 구현하지 않는다.
   */
  addPush?(value: unknown): void;
  /**
   * (옵션) 이 span이 지금 실행 중인 동기 창에 든다 — withSpan이 Effect 실행·Stream 구독·하향 배달마다 부른다.
   * leave와 짝으로만 불리고 창은 LIFO로 겹치며 같은 span이 여러 겹 들 수 있다. enter가 던져도 leave는 온다.
   * noOpSpan은 구현하지 않는다.
   */
  enter?(): void;
  /** (옵션) enter로 든 창을 떠난다 — 창마다 정확히 한 번이고, Stream 축에서는 end 뒤에 올 수 있다. */
  leave?(): void;
  end(exit?: Exit<unknown, unknown>): void;
}

/** startSpan 추가 옵션(전부 optional — 후방호환). */
export interface SpanOptions {
  readonly kind?: SpanKind;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly links?: ReadonlyArray<SpanLink>;
}

export interface Tracer {
  /**
   * span을 만든다 — parent === undefined가 루트이고, 어댑터는 그것으로 traceId를 발급한다.
   * withSpan은 noOpSpan 부모를 undefined로 바꿔 넘기므로 어댑터는 noOpSpan을 받지 않는다.
   * withSpan은 이 호출의 throw와 Span이 아닌 반환을 noOpSpan으로 접고 보고한다.
   */
  startSpan(
    name: string,
    parent: Span | undefined,
    options?: SpanOptions
  ): Span;
}

// 무상태·불변이라 구독 간 공유가 안전하다.
export const noOpSpan: Span = {
  name: '',
  traceId: '',
  spanId: '',
  parent: undefined,
  kind: 'internal',
  status: { _tag: 'Started', startTime: 0 },
  attributes: new Map(),
  links: [],
  events: [],
  setAttribute() {},
  addLink() {},
  addEvent() {},
  end() {},
};

/** 기본 tracer — 아무 것도 기록하지 않는다. 관찰성을 타입·런타임 모두 투명하게. */
export const noOpTracer: Tracer = {
  startSpan() {
    return noOpSpan;
  },
};

/**
 * tracer를 나르는 ambient Reference — withSpan이 조회하고, 미주입 시 noOpTracer(zero-cost)다. 주입·조회 모두 R을
 * 바꾸지 않는다. provide는 withSpan보다 바깥(.pipe에서 더 나중)이어야 하고, 안쪽이면 조용히 noOp가 된다.
 *
 * @example
 * ```ts
 * // ✅ provide가 withSpan보다 나중(=바깥)
 * stream.pipe(Stream.withSpan('load'), TracerRef.provide(tracer));
 * program.pipe(TracerRef.provide(tracer)); // 전체를 감싸면 A/E/R 불변
 * ```
 */
export const TracerRef: Reference<Tracer> = createReference<Tracer>(
  noOpTracer,
  'fx/Tracer'
);
