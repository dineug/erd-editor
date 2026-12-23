# fx

**Parent context:** `../../AGENTS.md`
**Generated:** 2026-12-23 · **Updated:** 2026-12-23

## Purpose

`@dineug/fx`(private)는 런타임 의존성이 없는 반응형 런타임이다. `Effect`·`Stream`·`Layer`·`Runtime`·`Subject`·`Signal`을 내고, 값·오류·요구 서비스의 세 타입 채널 A, E, R을 유지한다. `erd-editor`가 rxjs 대신 쓰는 것이라 `Stream`과 `Subject`의 동작은 rxjs 7.8을 기준으로 맞추고, 다른 자리는 의도해서 다른 것만 남긴다(`README.md`의 「rxjs와 의도해서 다른 점」). 이름은 fx의 것만 쓴다. 종료는 `terminate(exit)` 하나이고 `error`·`complete` 처리자는 없다.

## Making a Change

1. **`src/stream/` 아래를 고치면 `src/stream/AGENTS.md`를 먼저 읽는다.** 프로토콜, 오류 정산, 수명 규칙이 거기 있다.
2. **rxjs에 짝이 있는 동작을 바꾸면 대조 스펙을 함께 쓴다**(Testing Requirements, 대조 스펙). rxjs의 동작은 추측하지 않고 두 라이브러리에 같은 대본을 돌려 확인한다.
3. **공개 이름을 더하거나 빼면** `src/index.ts`나 `src/stream/index.ts`와 함께 `src/namespace.test.ts`의 정확한 목록을 고치고, 쓰는 법이 달라지면 `README.md`도 고친다.
4. **`pnpm exec vp run --filter @dineug/fx --fail-if-no-match test`를 돌린다.** `tsc --noEmit` 다음에 Vitest가 돈다. export나 타입을 바꿨으면 `pnpm test`도 돌린다. `erd-editor`가 이 패키지의 `dist/index.d.ts`로 타입 검사를 한다.
5. **`src/`를 고쳤으면 `pnpm --filter @dineug/fx test:coverage`를 돌린다.** 파일마다 80%다.
6. **루트 5단계를 `pnpm peer-graph`, `pnpm dist-shape`, `pnpm consumer-bundles`, `pnpm size`까지 돌린다.** `erd-editor`가 이 패키지를 인라인하므로 여기 코드가 그 산출물에 실린다.
7. **루트 6·7단계로 끝낸다.**

## Key Files

| 자리 | 책임 |
| --- | --- |
| `src/index.ts` | 유일한 공개 배럴 |
| `src/core/` | `Exit`, `Context`·`Reference`, `Env`, `Scope`, tracer SPI, instruction 프로토콜(`StepResult`·`EffectInstruction`·`Source`와의 분기), 전역 미처리 오류 훅(`report.ts`) |
| `src/stream/` | 프로토콜, 소스, 연산자, 터미널, `Subject`, `Signal`과 신호 트랜잭션. 지도는 `src/stream/AGENTS.md` |
| `src/effect/` | `Effect` 파사드 |
| `src/layer/` | 동기 `Layer` 조합과 run-local memo |
| `src/runtime/` | `Layer`를 한 번 build하는 장수명 `Runtime` |
| `src/conformance/` | 같은 대본을 rxjs와 fx에 돌려 기록을 맞대는 대조 스펙. `harness.ts`가 연주자다 |
| `src/test-utils.ts` | 스펙 공용 도우미. 배럴에 올리지 않는다 |
| `src/namespace.test.ts` | 배럴의 값 export와 `Stream` static의 정확한 목록, static과 메서드의 짝 |
| `src/folder-direction.test.ts` | 폴더 사이 값 수입의 방향 |
| `src/declaration-emit.test.ts`, `declaration-fixtures/` | `Signal.make` 값을 내보낸 모듈이 선언 방출 진단 0임을 고립된 프로그램으로 본다. 픽스처는 `src/` 밖이라 방출되지 않는다 |

## Rules

### 공개 표면

- **배럴은 `src/index.ts` 하나다.** 서브패스는 만들지 않는다. `makeSeam`·`deliverAll`·`openSubscription`·`closeGenIterator`·`makeRootEnv`·`makeScope`·`emptyContext`와 `test-utils.ts`는 올리지 않는다. 값 이름 전체를 `src/namespace.test.ts`가 정확한 목록으로 문다.
- **기능은 모두 남긴다**(오너 결정, 2026-12-23). 저장소 안에 소비자가 없다는 이유로 API를 걷지 않는다. 새 API는 실제로 쓰는 자리가 있을 때만 더한다.
- **생성자는 닫혀 있다.** `Effect`·`Layer`·`Runtime`은 private이고, `Stream`은 `Subject`·`Signal`이 상속하므로 protected다. 짓는 길은 정적 생성자(`make`·`gen`·`succeed` 등)다.
- **구독마다 만드는 객체의 비공개 멤버는 `private` 키워드나 클로저로 숨긴다**(`Stream`, `Subject`, `Scope`, `ContextRegistry`, 연산자의 `ctx`). 빌드가 브라우저 하한에 맞춰 `#private`를 WeakMap으로 내리므로, 사슬 하나를 만들고 놓는 데 약 4.8 µs가 들던 것이 0.5 µs로 준다(Node 24, 2026-12-23).
- **`asStream()`은 생산자 쪽을 감춘다.** `Subject`의 `push`·`terminate`와 `Signal`의 `get`·`set`이 없는 `Stream`을 준다. 소비자에게는 이것을 넘긴다.
- **`Stream.emit`과 배럴의 `push`는 다르다.** 앞은 `Stream.gen` 본문의 방출 instruction이고 뒤는 sink 신호 생성자다. 연산자를 새로 쓰는 도우미는 `Stream.operator` 하나다.
- **`Stream`과 `Subject` 인스턴스는 동결한다.** r-html의 `observable()`은 동결한 객체를 Proxy로 싸지 않는다. 싸이면 원본과 신원이 달라져 비교가 어긋난다(`src/conformance/edge.test.ts` 「상태 관리자의 Proxy 안에 둔 Subject는 싸이지 않고 그대로 동작한다」). `Signal`은 동결하지 않고 `#private`를 쓰므로 싸이면 TypeError다. `observable()` 상태 안에 넣지 않는다. 넣을 자리에는 `asStream()`을 둔다.

### 오류의 행방

- **오류 하나의 행방은 하나다.** 받을 자격이 있는 호출부(run 프레임의 터미널, Pull을 보낸 하류, 구독을 시작한 호출자)가 스택에 있으면 되던지고, 없으면 그 구독 하나를 `Failure(UnknownError)`로 끝내고, 그 구독도 닫혔으면 전역 훅으로 보고한다. 기본 훅은 마이크로태스크에서 호스트로 다시 던진다.
- **구독 콜백의 throw는 스트림의 실패가 아니다.** `subscribe`의 `next`·`terminate`가 던지면 훅으로 보고하고 구독은 다음 값을 받는다. 생산자와 형제 구독자에는 닿지 않는다.
- **전한 오류는 보고하지 않는다.** `Failure`로 전했거나 되던진 오류가 그렇다. 하류가 받기 전에 떠나 전하지 못한 `Failure`도 보고하지 않는다.
- **삼키는 catch는 쓰지 않는다.** 전할 곳이 없으면 `reportUnhandledError`로 보낸다. `src/no-silent-catch.test.ts`는 문장이 없는 catch만 잡으니, 그냥 `return`하는 catch는 쓰는 사람이 가린다.
- **저자 콜백과 SPI 호출만 try로 접는다.** 접은 throw는 `Failure`나 무동작 폴백이 된다. 하류 배달, 상류 talkback, 보조 구독, 해지 핸들의 throw는 접지 않는다. 한 스택에 상류발과 하류발이 섞이면 출처를 가를 수 없다(예외 자리는 `src/stream/AGENTS.md`).
- **`SubscriptionRefusedError`는 구독 직전 검사가 던지는 거절이다.** 터미널은 `Failure`로 접지 않고 구독을 시작한 호출자에게 되던진다(`src/stream/terminal/refusal.test.ts`).
- **`UnknownError`는 `Exit.unknownError`만 만들고 `Exit.isUnknownError`로만 판별한다.** 생성은 멱등이라 결함은 경계를 몇 번 지나도 한 겹이다. 브랜드 키는 `Symbol.for('@dineug/fx/UnknownError')`이고 열거되지 않아 복제·직렬화한 값은 `UnknownError`가 아니다. 브랜드 읽기가 던지는 값(revoke된 Proxy 등)은 판별이 false로 접는다.
- **`_tag` 비교로 결함을 가르지 않는다.** `catchTag('UnknownError')`는 태그 매치라 같은 태그의 도메인 오류도 잡는다.
- **`catchAll`·`catchTag`·`mapError`의 handler는 `E | UnknownError`를 받는다.** 상류 결함은 E 밖의 `UnknownError`로 도착하고 스트림의 E 채널은 넓히지 않는다. 원시 신호 `Terminate<E>`의 exit는 `Exit<void, E | UnknownError>`다.
- **`Effect.exit`는 타입드 Fail만 거둔다.** 결함(throw)은 그대로 던진다. Effect 쪽에서 실패를 값으로 받는 수단은 이것 하나다.
- **`ServiceNotProvidedError`는 결함이다.** `subscribe`·`Effect.run`·`Runtime.run`·`catchAll` handler에는 `UnknownError`의 defect로, 외래 터미널에는 풀린 값으로 오고, `Runtime.get`만 날것으로 던진다. 태그가 없어 `catchTag`로는 잡지 못한다.

### 서비스와 실행

- **`Effect.run`·`Stream.subscribe`·`share`는 R=never만 받는다.** `share` 상류의 서비스는 `share` 앞에서 해소한다.
- **`Context`의 정체성은 key 리터럴이다**(`createContext(key)<T>()`). `Env`·`ContextRegistry`·`Layer`·`Runtime`의 제공 집합은 반공변이라, R≠never 자리의 `makeRootEnv()`나 다른 서비스로의 `provide`는 컴파일 오류다.
- **key는 프로그램 안에서 유일하게 짓는다.** 같은 key·같은 T로 만든 둘은 타입이 통과시키고 실행이 `ServiceNotProvidedError`로 끝난다.
- **`Effect.exec`에는 R 게이트가 없다.** 루트 env는 R=never 효과에만 쓰고, 게이트는 `Effect.run`·`Runtime.run`이 진다.
- **`Layer` build는 동기이고 run-local `MemoMap`을 쓴다.** 실패의 해석(타입드 Fail과 throw 가르기)은 `layer.ts`의 `buildLayer` 하나가 진다. `merge`의 키 충돌은 오른쪽이 이기고, `Runtime`은 한 번 build해 여러 번 실행하고 따로 dispose한다.
- **`Effect.gen`과 `Stream.gen`은 본문 finally의 완주를 `src/stream/_drive.ts`의 `closeGenIterator` 하나로 한다**(규칙은 `src/stream/AGENTS.md`의 gen 절).

### Scope

- **finalizer는 LIFO이고 한 번만 돈다.** 부모가 닫히면 자식도 같은 exit로 닫히고, 먼저 닫힌 자식은 부모에서 떨어져 부모가 붙들지 않는다(`src/core/scope.test.ts`).
- **finalizer의 throw는 나머지 정리를 막지 않는다.** 하나마다 한 건씩 보고하고 close 호출부로 던지지 않는다.
- **닫힌 scope에 더한 finalizer는 그 scope의 exit로 곧장 돈다.** 실체화 전에 닫힌 lazy 자식도 같다.

### 관측

- **SPI를 믿지 않는다.** `tracer.startSpan`이 던지거나 Span이 아닌 값을 주면 `noOpSpan`으로 폴백하고 훅으로 보고한다. `addPush`·`enter`·`leave`의 감지나 호출이 던져도 실행은 바꾸지 않는다(`src/stream/operators/withSpan.ts`).
- **부모가 `noOpSpan`이면 `undefined`로 바꿔 `startSpan`에 넘긴다.** SPI 구현은 `noOpSpan` 부모를 받지 않는다.
- **`enter`·`leave`는 둘 다 함수일 때만 부르고, `leave`는 `enter`가 던져도 부른다.** 창은 셋이다. Effect 실행 전체(leave가 end보다 먼저), Stream 구독 호출 전체, 하향 배달 한 신호. Stream의 종료 배달 중에는 end가 창 안에서 와 leave가 end 뒤다.
- **창은 LIFO다.** Effect가 동기라서 성립하므로, 비동기 Effect를 들이는 변경은 이 정의를 다시 정한다(`src/stream/operators/observability.test.ts` 「실행 창 통지」).
- **이 패키지에 tracer 구현은 없다.** 어댑터는 여기 두지 않고, OpenTelemetry 의존성은 `src/no-otel-dependency.test.ts`가 막는다.

### 모듈 구조

- **값 수입은 `core` ← `stream` ← `effect` ← `layer` ← `runtime` 한 방향이다.** 앞 폴더가 뒤 폴더를 가리킬 때는 `import type`만 쓰고, 소스 폴더 안에서 배럴(`@/index`)을 값으로 수입하지 않는다. 어기면 순환이 서고 `Effect`의 static `withSpan`이 진입 순서에 따라 TDZ를 읽는다.
- **공용 연산자는 주인 곁에 둔다.** `provide`는 `core/context.ts`, `provideTo`는 `layer/layer.ts`, `withSpan`은 `stream/operators/withSpan.ts`다.
- **공용 연산자 넷(`Ctx.provide`·`Ref.provide`·`Layer.provideTo`·`withSpan`)을 `.pipe` 밖에서 직접 적용하면 결과가 원시 꼴이다**(`core/instruction.ts`의 `Lowered`). 파사드는 `.pipe`와 메서드가 되감는다.
- **instruction factory는 `Effect` 파사드와 순환을 만들지 않는다.** static 필드가 뒤에 선언된 factory를 TDZ에서 읽게 하지 않는다.

### 런타임

- **브라우저 하한(`build-target.ts`)보다 새 내장 함수를 부르지 않는다.** `Array.prototype.at`이 그렇다(`signal.ts`의 `lastOf`가 그 자리다).
- **전역은 부를 때 읽는다.** `erd-editor`의 `peer.js`가 이 패키지에 닿을 수 있으므로 코드에 `window.`·`document.`·`navigator.`·`SharedWorker`·`customElements`를 적지 않는다. DOM 대상은 `Stream.fromEvent(target, …)`처럼 인자로 받는다. `pnpm peer-graph`가 산출물에서 본다.
- **콘솔에 나가는 런타임 메시지는 영어로 쓴다.** 주석과 스펙 제목은 한국어다.

## Testing Requirements

- `pnpm exec vp run --filter @dineug/fx --fail-if-no-match test`는 `tsc --noEmit` 다음에 Node 환경의 Vitest를 돌린다. 스펙 하나만 볼 때는 `packages/fx`에서 `pnpm exec vp test run src/stream/operator.test.ts -t '<이름>'`을 쓴다. 이쪽은 타입을 보지 않는다.
- **대조 스펙은 `src/conformance/`에 둔다.** rxjs가 기준인 동작이 여기 산다.
  - 파일은 주제로 나눈다. `boundary`(예외 경계와 재진입), `transform`(변환·복구), `combine`(펼치기·합치기·`share`·`takeUntil`·`groupBy`·`finalize`), `time`(시간), `edge`(구독자 콜백·등록 함수·`Subject`·`Signal`·iterable·터미널).
  - 케이스는 `runBoth({ rx, fx, script })`에 같은 대본을 준다. `script`는 `Probe`로 입력을 밀고 끝내고 시계를 돌리며, `onNext`는 구독자 안에서 던지거나 되보내거나 떠나는 자리다. 대본은 두 번 연주되므로 밖에 둔 상태는 `script` 첫 줄에서 되돌린다.
  - 두 가지를 단정한다. `expect(fx).toEqual(rxjs)`로 둘이 같음을, `expect(rxjs.log).toEqual([...])`로 대본이 헛돌지 않았음을 본다.
  - 의도한 차이는 제목에 두 쪽의 동작을 적고 두 기록을 각각 리터럴로 단정한다. `README.md`의 표에 까닭과 함께 한 줄을 더한다.
- **보고를 기대하는 스펙은 `captureUnhandled`로 받는다.** `flush` 뒤에 단정하고 `finally`나 `afterEach`에서 `restore`한다. 겹친 캡처는 나중에 연 것부터 푼다. 어긋나면 `restore`가 던진다.
- **캡처를 연 스펙은 보고가 없을 때도 빈 `errors`를 단정한다.** 단정하지 않는 수집기는 의도하지 않은 보고를 삼킨다.
- **보고를 단정하지 않는 스펙에는 캡처를 두지 않는다.** 전역 setup으로 훅을 끄지도 않는다. 의도하지 않은 보고는 Vitest의 Unhandled Error로 실패해야 한다.
- **타입 증인은 실행하지 않는 함수에 가두고 `@ts-expect-error`로 세운다.** 되돌리면 `tsc`가 쓰이지 않은 지시문으로 실패한다.
- **고친 스펙은 소스를 되돌려 실패하는 것을 본다.** 멱등한 정리처럼 결과가 같아지는 자리는 횟수가 아니라 누가 언제 불렀는지를 단정한다.

## Dependencies

### Internal

없음. 잎 패키지다. `erd-editor`가 devDependency로 두고 인라인한다(루트 § Working In This Directory, Externals).

### External

런타임 의존성은 없다. `rxjs`(대조 스펙)와 `fast-check`(속성 스펙)는 devDependency이고 배송 소스가 수입하지 않는다.

## Manual Notes

Notes under this heading are written by humans and preserved on regeneration.
