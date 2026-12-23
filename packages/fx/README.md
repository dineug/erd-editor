# fx

> 런타임 의존성 없이 `Effect`와 `Stream`을 제공하는 반응형 런타임

`Effect<A, E, R>`는 한 값을, `Stream<A, E, R>`는 여러 값을 위한 불변 레시피입니다. 둘은 결과 `A`,
타입드 오류 `E`, 요구 서비스 `R`을 공유하고 `gen` 코루틴과 메서드 체인으로 합성합니다. `Stream`의
동작은 rxjs 7.8을 기준으로 맞췄고, [의도해서 다른 점](#rxjs와-의도해서-다른-점)만 남겼습니다.

`@dineug/fx`는 npm에 게시하지 않는 private 패키지입니다. [`erd-editor`](../erd-editor)가
`"@dineug/fx": "workspace:*"`로 `devDependencies`에 두고 인라인합니다.

## 사용법

### Effect

```ts
import { Effect, Exit } from '@dineug/fx';

const program = Effect.gen(function* () {
  const left = yield* Effect.succeed(1);
  const right = yield* Effect.succeed(2);
  return left + right;
});

const exit = Effect.run(program);
if (Exit.isSuccess(exit)) {
  console.log(exit.value); // 3
}
```

`Effect`는 동기입니다. `Effect.run`은 그 자리에서 `Exit`를 돌려주고, Effect 안에서 Promise를 기다리는 길은
없습니다. Promise·타이머·이벤트 같은 비동기는 `Stream`으로 올립니다.

### Stream

```ts
import { Stream } from '@dineug/fx';

const dispose = Stream.of(1, 2, 3, 4)
  .map(value => value * 10)
  .filter(value => value > 10)
  .take(2)
  .subscribe({ next: value => console.log(value) }); // 20, 30

dispose();
```

`subscribe`는 함수 하나나 `{ next, terminate }`를 받고 해지 함수를 돌려줍니다. 종료 처리자는
`terminate(exit)` 하나입니다. 완료와 실패를 `Exit`로 함께 받고, 해지했을 때는 부르지 않습니다. `error`나
`complete`를 넘기면 컴파일 오류입니다.

```ts
import { Exit, Stream } from '@dineug/fx';

Stream.fromPromise(() => fetch('/schema.json')).subscribe({
  next: response => console.log(response.status),
  terminate: exit => {
    if (Exit.isSuccess(exit)) console.log('done');
    if (Exit.isFailure(exit) && Exit.isUnknownError(exit.error)) {
      console.warn(exit.error.defect); // 원래 던져진 값
    }
  },
});
```

종료할 때는 구독자가 `terminate`를 먼저 듣고, 그다음에 scope와 finalizer가 돕니다. 그래서 정리는 사슬
끝의 `finalize`에 맡기면 됩니다. 완료, 실패, 해지 어느 쪽이든 한 번 돕니다.

### 값을 들여오기

| 소스 | 쓰임 |
| --- | --- |
| `Stream.of(...values)`, `Stream.fromIterable(iterable)` | 이미 있는 값 |
| `Stream.fromCallback(push => release)` | 콜백으로 값을 주는 API. 스스로 완료하지 않습니다 |
| `Stream.fromEvent(target, type, options)` | DOM 이벤트. 해지하면 리스너를 뗍니다 |
| `Stream.defer(f)` | 구독할 때마다 `f`로 스트림을 만듭니다 |
| `Stream.context(Ctx)` | 제공된 서비스를 값 하나로 냅니다 |
| `Stream.fromPromise(make)`, `Stream.fromAsyncIterable(iterable)` | 비동기 값 |
| `Stream.sleep(wait)`, `Stream.interval(ms)` | 타이머 |
| `Stream.gen(function* () {})` | 코루틴. `yield* Stream.emit(x)`로 냅니다. async 본문은 `signal`을 받습니다 |
| `Stream.fromEffect`, `Stream.fromObservable`, `Stream.fromCallbag`, `Stream.from` | 다른 모양에서 옮기기 |

나가는 쪽은 `toAsyncIterable()`, `toObservable()`, `toCallbag()`입니다.

### 변환을 나누고 묶기

`through`는 스트림을 받아 스트림을 내는 함수를 사슬에 끼웁니다. 여러 곳에서 쓰는 변환에 이름을 붙일 때 씁니다.

```ts
import { Stream } from '@dineug/fx';

const evens = <E, R>(self: Stream<number, E, R>) =>
  self.filter(value => value % 2 === 0);

Stream.of(1, 2, 3, 4)
  .through(evens)
  .map(value => value * 10)
  .subscribe(value => console.log(value)); // 20, 40
```

`groupBy`는 키마다 `{ key, stream }` 하나를 냅니다. 그룹은 핫이라 받는 자리에서 구독해야 첫 값을 받습니다.

```ts
import { Stream } from '@dineug/fx';

Stream.of('a1', 'b1', 'a2')
  .groupBy(value => value[0])
  .flatMap(({ key, stream }) => stream.map(value => `${key}:${value}`))
  .subscribe(value => console.log(value)); // a:a1, b:b1, a:a2
```

`throttle`·`debounce`·`delay`·`sleep`의 시간은 밀리초나 `'microtask'`입니다. `'microtask'`는 지금 동기 배치가
끝난 직후입니다. 동시에 도는 작업 수는 `flatMap(f, { concurrency })`로 제한합니다.

### Subject와 Signal

```ts
import { Exit, Signal, Subject } from '@dineug/fx';

const clicks = Subject.make<number>();
clicks.subscribe(value => console.log(value));
clicks.push(1); // 지금 듣는 구독자에게만 갑니다
clicks.terminate(Exit.success);

const count = Signal.make(0);
count.subscribe(value => console.log(value)); // 구독하자마자 0
count.set(1);
```

- `Subject`는 핫 멀티캐스트이고 값을 다시 내지 않습니다. `Signal`은 현재값을 쥔 셀입니다.
- 읽기만 하는 자리에는 `asStream()`이나, `set`이 없는 `ReadonlySignal`로 넘깁니다.
- `Signal.transaction()`은 든 신호의 통지를 미루고 되감을 수 있게 합니다. 그 `onSubscribe`가
  `SubscriptionRefusedError`를 던지면 구독은 서지 않고, `subscribe`를 부른 줄에서 그 오류가 던져집니다.
- `Stream`과 `Subject` 인스턴스는 동결되어 있습니다. r-html의 `observable()` 상태 안에 넣어도 Proxy에
  싸이지 않아 꺼낸 것이 넣은 것과 같은 객체입니다. `Signal`은 동결하지 않아 싸이면 던지니 상태 안에는 `asStream()`을 넣습니다.

### 서비스와 관측

```ts
import { createContext, Stream } from '@dineug/fx';

const Config = createContext('Config')<{ name: string }>();

const labels = Stream.context(Config).flatMap(({ name }) =>
  Stream.of(1, 2).map(value => `${name}: ${value}`)
);

labels
  .provide(Config, { name: 'a' }) // 제공하기 전에는 subscribe가 컴파일되지 않습니다
  .subscribe(value => console.log(value)); // a: 1, a: 2
```

- `Context`는 반드시 제공해야 하는 서비스이고, `Reference`는 기본값이 있는 설정입니다. `Reference`에는
  `TracerRef`처럼 `Ref`를 붙여, 빠졌을 때 타입 오류인지 기본값인지 이름으로 알 수 있게 합니다.
- `Layer`는 서비스를 조합하고 `Runtime`은 한 번 만든 서비스로 여러 번 실행합니다.
- `withSpan`은 아무것도 하지 않는 것이 기본입니다. `TracerRef.provide(tracer)`로 tracer를 넣으면 기록합니다.
  이 패키지에 tracer 구현은 없습니다.

## 오류

- 연산자에 넘긴 콜백이 던지면 그 구독이 `Failure(UnknownError)`로 끝나고 하류의 `catchAll`이 잡습니다.
- 구독자의 `next`나 `terminate`가 던지면 전역 훅으로 보고하고, 구독은 이어져 다음 값을 받습니다. 형제
  구독자와 값을 민 쪽에는 닿지 않습니다.
- `terminate`가 없는 구독의 실패도 전역 훅으로 갑니다.

훅을 두지 않으면 마이크로태스크에서 호스트로 다시 던집니다. 앱은 시작할 때 훅을 한 번 걸어 자기 오류
채널에 잇습니다.

```ts
import { setUnhandledErrorHook } from '@dineug/fx';

declare function sendToErrorChannel(error: unknown): void;

const restore = setUnhandledErrorHook(error => {
  sendToErrorChannel(error);
});

// 앱을 내릴 때 직전 훅으로 되돌립니다.
restore();
```

- 훅은 보고한 호출부의 스택이 아니라 마이크로태스크에서, 보고한 순서대로 부릅니다. 받는 훅은 보고 시점의 훅입니다.
- 훅이 던진 오류는 다시 보고하지 않고 호스트로 갑니다. `null`을 주면 기본 동작으로 돌아갑니다.
- fx 밖의 코드도 `reportUnhandledError`로 같은 훅에 보고할 수 있습니다. `Failure`의 오류는
  `reportUnhandledFailure`로 보내면 `UnknownError`를 풀어 원래 던져진 값을 넘깁니다.

## rxjs와 의도해서 다른 점

표에 없는 동작 차이는 결함으로 봅니다. `src/conformance/`의 대조 스펙이 두 라이브러리에 같은 대본을 돌려 기록을
맞댑니다.

| 자리 | rxjs | fx | 까닭 |
| --- | --- | --- | --- |
| 종료 처리자 | `error`와 `complete` | `terminate(exit)` 하나 | 완료·실패·중단을 한 타입으로 받아, 처리자를 빠뜨린 실패가 조용히 지나가지 않습니다 |
| 콜백의 throw를 `catchAll`이 받는 모양 | 던진 값 그대로 | `UnknownError`로 싸서 줌 | 선언한 오류 `E`와 결함을 타입으로 가릅니다. 원래 값은 `defect`에 있습니다 |
| 구독이 끝난 뒤에 난 throw | 버림 | 전역 훅으로 보고 | 결함을 잃지 않습니다 |
| 보고하는 때 | `setTimeout` | 마이크로태스크 | 다음 태스크를 기다리지 않습니다 |
| 종료 중 정리가 던짐 | `UnsubscriptionError`로 완료를 부른 쪽에 던져 뒤 형제가 완료를 잃음 | 보고하고 나머지 형제를 끝냄 | 한 구독의 결함이 생산자와 형제에 닿지 않습니다 |
| 해지에서 `fromCallback`의 해제가 던짐 | `UnsubscriptionError`로 싸서 던짐 | 그 오류를 그대로 던짐 | 해지한 호출자가 원래 오류를 받습니다 |
| 해지에서 `finalize(f)`의 `f`가 던짐 | `UnsubscriptionError`로 싸서 던짐 | 전역 훅으로 보고 | 끝나는 길이 무엇이든 정리의 결함은 같은 곳으로 갑니다 |
| 여럿을 펼치다 하나가 실패할 때의 해제 순서 | 구독한 순서 | 실패한 쪽이 먼저 | 실패한 쪽의 scope를 `Interrupt`가 아니라 자기 실패로 닫습니다 |
| `take`처럼 상류를 스스로 끊는 연산자 위의 정리 | `complete` 뒤 | `terminate` 앞 | 종료를 전하는 동안 상류가 더 내지 못하게 먼저 놓습니다. 사슬 끝의 `finalize`는 rxjs와 같습니다 |
| 실패를 복구할 때의 정리 | handler를 부른 뒤 | handler를 부르기 전 | 실패한 쪽의 자원이 대체 스트림의 수명에 묶이지 않습니다 |
| 콜드 소스의 흐름 | 소스가 한꺼번에 밀어냄 | 하류가 당긴 만큼만 흐름 | 끝없는 소스를 미리 소비하지 않습니다. `of(1, 2).delay(100)`은 200ms에 끝나고, `interval`은 하류가 늦으면 밀리고, 배달 중에 넘어간 콜드 대체 스트림은 하류가 다시 당길 때 옵니다 |
| `delay('microtask')`와 `observeOn(asapScheduler)` | 모인 값을 한 마이크로태스크에 냄 | 값마다 제 마이크로태스크 | 값 사이에 예약한 다른 마이크로태스크가 제자리를 지킵니다 |
| `catchAll`이 배달 중이거나 하류가 당기지 않을 때 `merge`·`concat`으로 넘어감 | 바로 구독해 핫 값을 받음 | 하류가 다시 당길 때 구독해, 그 전에 온 핫 값은 받지 못함 | 콜드 소스와 같은 규칙입니다. 핫 스트림 하나로 넘어가면 바로 받습니다 |
| 같은 순간에 끝나는 `debounce` 여럿의 순서 | 처음 값을 받은 차례 | 마지막 값을 받은 차례 | 값마다 타이머를 새로 겁니다 |
| `throttle`의 trailing을 받은 구독자가 값을 되보냄 | 한 창에 여러 값이 나가며 불어남 | 창마다 하나 | 겹쳐 열린 창이 서로를 닫지 않습니다 |
| 상류가 끊긴 뒤에 구독한 그룹 | 완료하지 않음 | 완료함 | 끝난 그룹은 늦은 구독자에게 종료를 다시 알립니다 |
| `distinctUntilChanged`의 기본 비교 | `===` | `Object.is` | `Signal`과 같은 기준입니다. `NaN`은 같고 `0`과 `-0`은 다릅니다 |
| `BehaviorSubject`와 `Signal` | 같은 값도 다시 내고, 통지 중에 다시 쓸 수 있음 | 같은 값은 내지 않고, 통지 중인 자신을 쓰면 던짐 | 되먹임을 결함으로 드러냅니다 |

`Subject` 구독자가 값을 받는 중에 되보낸 값은 rxjs처럼 깊이 우선으로 갑니다. 첫 구독자가 1을 받으며 99를
보내면, 다음 구독자는 99를 1보다 먼저 받습니다.

rxjs의 이름은 이렇게 옮깁니다.

| rxjs | fx |
| --- | --- |
| `new Observable(subscriber => …)` | `Stream.fromCallback(push => …)`. 스스로 완료해야 하면 `Stream.operator`나 `Stream.make` |
| `subscription.add(f)`, `finalize(f)` | `.finalize(f)` |
| `mergeMap`, `mergeMap(f, n)` | `flatMap`, `flatMap(f, { concurrency: n })` |
| `bufferCount(n)`, `mergeAll()`, `catchError` | `chunk(n)`, `flat()`, `catchAll` |
| `combineLatest`, `timer(ms)` | `Stream.combine`, `Stream.sleep(ms)` |
| `race(a, b)`의 첫 값 | `Stream.merge(a, b).take(1)` |
| `startWith(x)` | `Stream.concat(Stream.of(x), s)` |
| `observeOn(asapScheduler)` | `.delay('microtask')` |
| `subject.next(x)`, `complete()`, `error(e)` | `push(x)`, `terminate(Exit.success)`, `terminate(Exit.fail(e))` |

## 개발

저장소 루트에서 돌립니다.

```sh
pnpm exec vp run --filter @dineug/fx --fail-if-no-match test
pnpm --filter @dineug/fx test:coverage
pnpm --filter @dineug/fx test:dev
pnpm exec vp run --filter @dineug/fx --fail-if-no-match build
```

`test`는 `tsc --noEmit` 다음에 Vitest를 돌립니다. `test:coverage`와 `test:dev`(감시 모드)는 Vitest만 돌립니다.
`build`는 `tsc --noEmit` 다음에 `dist/`를 씁니다. 소비자는 `package.json`이 내보내는 `dist/`를 읽습니다.
패키지를 고칠 때의 규칙과 검증은 [AGENTS.md](./AGENTS.md)에 있습니다.
