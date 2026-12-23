// ===== Stream / Effect / Layer / Runtime / Subject 네임스페이스 =====
export { Effect } from '@/effect';
export { Layer } from '@/layer';
export { Runtime, type RuntimeOptions } from '@/runtime';
export { Stream } from '@/stream';
export {
  type ReadonlySignal,
  Signal,
  type SignalBeginOptions,
  type SignalTransaction,
  type SignalTransactionHandle,
  type SignalTransactionOptions,
} from '@/stream/signal';
// 추론된 타입이 가리키는 클래스의 이름이다 — 없으면 소비 패키지의 선언 방출이 TS2883으로 빠지고
// pnpm dist-shape가 붉는다. 코드에서 직접 쓰지 않는다.
export type { Stream as StreamInstance } from '@/stream/stream';
export type { SubjectImpl as SubjectInstance } from '@/stream/subject';
export { Subject } from '@/stream/subject';

// ===== core 공유 프리미티브 (flat) =====
export {
  type Context,
  type ContextRegistry,
  createContext,
  createReference,
  isServiceNotProvidedError,
  type Reference,
  ServiceNotProvidedError,
} from '@/core/context';
export { type Env } from '@/core/env';
export { Exit, type UnknownError } from '@/core/exit';
export {
  getUnhandledErrorHook,
  reportUnhandledError,
  reportUnhandledFailure,
  setUnhandledErrorHook,
  type UnhandledErrorHook,
} from '@/core/report';
export { type Scope } from '@/core/scope';
export {
  noOpSpan,
  noOpTracer,
  type Span,
  type SpanEvent,
  type SpanKind,
  type SpanLink,
  type SpanOptions,
  type SpanStatus,
  type Tracer,
  TracerRef,
} from '@/core/tracer';

// ===== 프로토콜 타입·저수준 헬퍼 (커스텀 source/operator 작성용) =====
export {
  type EffectInstruction,
  type EmitOf,
  type ErrorOf,
  type InstructionOperator,
  type RequirementOf,
  type StepResult,
} from '@/core/instruction';
export { type Wait } from '@/stream/_schedule';
export {
  type OperatorContext,
  type OperatorObserver,
  type SecondaryObserver,
} from '@/stream/operator';
export { type Group } from '@/stream/operators/groupBy';
export { type ThrottleConfig } from '@/stream/operators/throttle';
export { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
export { type Callbag } from '@/stream/source/callbag';
export {
  type Observable,
  type ObservableLike,
  type ObservableObserver,
  type ObservableSubscription,
  type Unsubscribe,
} from '@/stream/source/observable';
export { SubscriptionRefusedError } from '@/stream/terminal/refusal';
export { type Observer } from '@/stream/terminal/subscribe';
export {
  type Operator,
  type Push,
  type Sink,
  type SinkSignal,
  SinkSignalKind,
  type Source,
  type Start,
  type Talkback,
  TalkbackKind,
  type Terminate,
} from '@/stream/types';
