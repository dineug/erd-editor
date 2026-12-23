# fx Stream

**Parent context:** `../../AGENTS.md`

## 범위

Stream, protocol, source, operator, terminal, Subject, Signal을 소유한다. Stream은 cold·reusable이고 구독마다 독립 lifecycle을 만든다.

## 지도

| 위치 | 책임 |
| --- | --- |
| stream.ts, index.ts | 파사드 클래스와 메서드, static 나열을 붙인 Stream |
| types.ts, sink-signal.ts | source/sink/talkback protocol |
| _drive.ts, _deliver.ts | gen 드라이버와 완주 함수(closeGenIterator), 이음매(makeSeam)·fan-out(deliverAll)·받을 호출부 없는 Cancel(cancelQuietly)·R1 정산(cleanupThen) |
| _hub.ts | Subject와 groupBy의 그룹이 함께 쓰는 핫 멀티캐스트 허브(makeHub) |
| _schedule.ts | 대기 시간 타입 Wait(밀리초나 'microtask')와 취소할 수 있는 예약(schedule) |
| source | 생성·변환 source |
| operator.ts, operators | operator 저작 엔진(네 모드)과 연산자 |
| terminal | subscribe와 interop terminal, 구독 핵(openSubscription), 구독 거절 오류(SubscriptionRefusedError) |
| subject | hot multicast Subject |
| signal | current-value Signal과 신호 트랜잭션 |
| emit.ts | Stream.gen의 push instruction(Stream.emit) |

## protocol과 수명

- source는 start handshake 뒤에 demand와 cancel을 Talkback으로 받는다. demand·cancel·terminal race의 teardown을 새 code가 바꾸지 않는다.
- 새 source, operator, terminal은 해당 하위 폴더와 index에 두며 기존 protocol 도우미(makeSeam·deliverAll·cancelQuietly·cleanupThen·closeGenIterator·openSubscription)를 재구현하지 않는다. static 나열과 메서드의 짝은 src/namespace.test.ts가 문다.

### 오류 정산 공통

- 호출부 없는 프레임(타이머·마이크로태스크·외래 콜백)의 하류 접촉면은 _deliver.ts의 makeSeam을 지난다 — 배달 throw는 구독이 살아 있으면 Failure(UnknownError)로 1회 끝내고, 배달 중 Cancel로 닫혔으면 훅으로 보고한다.
- 이음매는 종료 전에 래치를 세우고 scope를 모른다 — scope 해제는 종료를 받은 터미널·부모가 진다. 소스는 하류 배달을 삼키는 try/catch를 두지 않는다.
- 정리의 R1은 정리 뒤 보낼 신호가 남은 자리, R2는 보낼 신호가 없는 자리, R3는 Scope 격리다. R1은 되던지되 비동기 프레임이거나 보낼 신호가 뒤 Pull로 미뤄진 자리(실패가 실린 lockstep 버퍼)면 보고 뒤 이어 간다. R2·R3는 보고한다.
- 정리 단계와 뒤따르는 일(종료 배달·대체 구독)이 함께 던지면 뒤따르는 일 쪽을 되던지고 정리 쪽은 보고한다 — _deliver.ts의 cleanupThen이 진다.
- 정리 단계가 둘이면(cancelActive·cancelAll·disposeSecondaries) 첫 throw를 되던지고 둘째는 보고한다. 이 정산은 도우미로 올리지 않고 자리마다 적는다 — 올리면 자리별 변이 증인이 무뎌진다.
- 저자 콜백 try에 닿는 throw가 하류發이 아님이 구조적으로 보장되는 자리만 접는다 — 외래 subscribe·greet 호출(배달은 이음매가, Start throw는 표식이 거둔다)과 저자 콜백이 돌려준 Stream의 Start 전 run throw(그 연산자의 Failure). 상류·보조 run과 Start 뒤의 run은 감싸 접지 않는다.
- 그 밖에서 새는 throw는 동기 프레임이면 호출부가, 호출부 없는 프레임이면 이음매가 정산한다.
- 정지 뒤 도착한 신호는 그 생산자 프로토콜의 오류 채널이면(iterator의 next() 결과·throw, Promise 정산·거부, Observable error, callbag end) 버리고 보고하지 않는다. 정지 뒤 fx가 직접 부른 콜백(저자·소비자·정리·SPI)과 외래 subscribe·greet의 throw는 채널 밖이라 보고한다(source/source.test.ts 「정지 뒤 생산자 오류」).
- 터미널은 받을 자격이 있는 첫 호출부다. 자기 run·Pull 프레임에 도착한 throw는 이 구독의 Failure(UnknownError)로 접고 확보한 talkback에 Cancel을 보낸다 — env를 쓰지 않는 hot 구독은 scope 해제로 끊기지 않아 그 Cancel이 유일한 해제다.
- 구독자의 next·terminate가 던진 것은 그 스트림의 실패가 아니다 — subscribe와 toObservable은 보고하고 다음 값을 당긴다(conformance/boundary.test.ts). 그래서 하류 배달을 관통하는 throw는 toCallbag의 소비자, 직접 단 sink, 저작 결함에서만 온다.
- 터미널이 이미 정산한 뒤 도착한 throw는 훅으로 보고한다. toCallbag의 Pull은 소비자가 보내므로 관통 throw는 그 소비자에게 간다.
- 예외 하나 — 정산 전 run 프레임에 닿은 SubscriptionRefusedError는 구독이 서지 않은 것이라 Failure로 접지 않는다. 터미널 넷은 정지 래치를 세우고 확보한 talkback에 Cancel을 보내고(그 throw는 보고) scope를 Interrupt로 닫은 뒤 종료 통지 없이 그 오류를 되던진다.
- 되던지는 자리는 subscribe·toObservable의 subscribe·toCallbag의 greet(0) 줄이고 toAsyncIterable은 첫 next()를 reject한다. Pull·next 프레임의 거절은 예외가 아니다(terminal/refusal.test.ts).
- 터미널의 정지 래치는 상류 Cancel과 종료 통지보다 먼저 선다. 래치 뒤에는 Pull을 보내지 않고, 쓰지 않을 talkback(종료 뒤·두 번째 Start)은 받자마자 Cancel한다. Start 전 Push·Terminate는 진단하지 않고 수요 없이 온 신호로 받는다.
- 터미널이 스스로 보내는 Cancel(실패 정산·쓰지 않을 Start·떠난 소비자)의 throw는 보고하고, 소비자가 요청한 Cancel(dispose·return()·callbag terminate·unsubscribe)의 throw는 그 호출자에게 되던진다.

### 소스

- 닫힌 scope로 run된 소스 가운데 자원(타이머·리스너·외래 구독·생성기·상류 구독)을 쥐는 것은 백스톱을 획득보다 먼저 달고, 백스톱이 곧장 돌면 Start만 보낸다. 종료를 지어내지 않는다.
- 접근자·genFn 호출은 백스톱보다 앞이라 닫힌 scope에서는 획득 직후 놓는다(fromAsyncIterable은 return() 1회, 본문·next()는 0회).
- 자원 없는 소스(of·return 없는 배열 fromIterable·fromPromise·fromEffect·context)와 env를 쓰지 않는 hot 소스(Subject·Signal)는 scope를 보지 않는다 — 판정은 그 아래 operator와 터미널이 진다.
- 자원을 쥐는 소스는 Cancel과 백스톱이 같은 정지 함수를 쓰고 정지는 이음매를 닫고 자원을 한 번만 놓는다 — 타이머만 지우면 stale Pull이 다시 무장한다(timer.test.ts 「타이머 소스」).
- Iterable·AsyncIterable 판별은 isIterable·isAsyncIterable만 쓰고, 두 프로토콜을 다 가진 값은 동기 쪽을 쓴다 — 첫 오버로드의 E=never와 맞는다(fromIterable.test.ts 「fromIterable — 입력 판별」).
- iterator를 쥔 소스는 자기 프로토콜 접촉면(접근자·next 동기 throw·reject·결과 게터)의 실패를 Failure(UnknownError)로 접고 그 iterator에 return()을 부르지 않는다. E가 never인 fromIterable도 같다 — 날것으로 던지면 하류 catchAll을 건너뛰어 터미널만 받는다. 결함은 E 밖으로 흐르므로 타입은 never로 둔다(fromIterable.test.ts).
- 배달 전 구간에서 난 저자 throw(접근자·fromPromise의 make·defer의 f·context의 조회)는 source/fail.ts의 failDefect가 Start 뒤 Failure(UnknownError)로 끝낸다. Start 중 Cancel한 하류에는 종료를 보내지 않는다.
- defer는 f의 호출과 반환값 검사만 감싼다 — 만든 스트림의 run throw는 그 스트림의 것이다. context(Ctx)는 요구를 R에 싣는 1-값 소스이고 조회는 구독할 때 한다.
- fromCallback은 Start를 보낸 뒤 등록하고 값을 이음매로 바로 민다. 스스로 완료하지 않는다. 등록의 throw는 Failure(UnknownError)이고, 등록 중에 하류가 떠나면 해제를 받은 자리에서 부르며 그 throw는 보고한다. fromEvent는 이것 위에 서고 대상을 인자로 받아 전역을 읽지 않는다.
- fromEffect·Stream.gen은 Effect 결함(exec throw·Emit)을 같은 Failure(UnknownError)로 내고, 값 배달을 관통한 throw 뒤 남은 종료는 effect를 다시 돌리지 않고 다음 Pull이 낸다.
- Promise 소스는 처리자를 Start보다 먼저 단다 — Start 배달이 던지거나 Start 중 Cancel이어도 거절은 처리자를 얻는다. 처리자 부착은 자원 획득이 아니라 위 백스톱 규율과 어긋나지 않는다. fromPromise는 구독마다 make를 부른다(fromPromise.test.ts 「fromPromise — 게으른 입력」).
- 외래 프로토콜 소스(fromObservable·fromCallbag)는 외래 코드로 throw를 내보내지 않는다 — 배달은 makeSeam을 지나고 외래 setup throw는 그 구독의 Failure(UnknownError)다. 외래 teardown throw는 Cancel이면 호출부로, 종료·래치에서는 보고한다.
- fromCallbag은 첫 greet만 받고 겹친·늦은 greet는 end(2)로 닫으며, greet 전 data·end는 Failure(UnknownError(TypeError))다(fromCallbag.test.ts 「fromCallbag 오류 경계」).
- fx Stream은 ObservableLike가 아니다(run?: never) — fromObservable은 TypeError로 거부한다. 동기로 쏟는 Observable은 observer의 closed나 ES start(subscription)를 쓸 때만 도중에 멈추고, rxjs는 둘 다 쓰지 않아 생산이 끝까지 돈다.
- source는 cold·reusable이고 terminal이 source 수명을 소유한다. shared mutable subscription state를 module global에 두지 않는다.

### operator 엔진

- operator는 operator.ts helper를 통하고 demand mode를 명시한다. 엔진이 표현하지 못하는 다섯만 원시 Source로 짓는다 — concurrent·catch 계열·flatMap 계열·share·groupBy. 그때도 _deliver.ts의 도우미를 쓴다(operator.test.ts 「operator 저작 헬퍼」).
- mode는 next 한 번이 내는 값의 수로 고른다 — 정확히 하나면 passthrough, 0개나 1개면 relay, 둘 이상이면 lockstep, 하류 수요와 무관하게 상류를 다 봐야 하면 eager다.
- relay는 하류 Pull을 owed로 세어 상류에 전하고 push는 바로 배달한다. 값을 버린 next 뒤에는 owed가 남아 엔진이 다시 당긴다 — 콜드 상류를 미리 소비하지 않으면서 멈추지도 않는다. filter·take·skip·distinctUntilChanged·chunk가 쓴다.
- 재진입 push는 깊이 우선이다 — 배달 중에 되보낸 값은 바깥 배달이 끝나기 전에 끝까지 나간다. passthrough·relay·eager의 push가 직행하는 까닭이고 rxjs와 같다. lockstep만 버퍼에 실어 바깥 배달 뒤로 미루며 내장 연산자는 쓰지 않는다.
- author context method는 bound arrow field를 prototype method로 바꾸지 않는다. 저작 표면은 E·R을 묶는다 — 새 E는 EX에, 요구가 있는 notifier는 RX에 선언한다(operator.test.ts 「저작 표면의 오류·요구 채널」).
- 엔진은 저자 throw만 Failure(UnknownError)로 접고, ctx 메서드가 일으킨 하류 배달·상류 talkback·보조 구독의 throw는 표식해 저자 콜백 경계를 그대로 지나게 한다(operator.test.ts 「operator — 저자 throw와 배달 throw의 출처」).
- 연산자가 스스로 연 프레임에서 부르는 저자 콜백(throttle timing)은 연산자가 ctx.terminate(Failure(UnknownError))로 접는다.
- setup은 배달 깊이 0 구간이다 — 그 throw는 Start 뒤 Failure(UnknownError)이고 상류·보조를 열지 않으며 적재한 값도 나가지 않는다(「operator — setup은 배달 깊이 0의 저자 콜백이다」).
- setup이 돌려준 cleanup의 throw는 어느 경로에서든 보고 1건이고 호출부로 가지 않는다(「operator — cleanup throw는 경로와 무관하게 보고 1건이다」).
- lockstep이 ctx.push로 버퍼에 실은 값은 뒤따른 종료의 종류·출처와 무관하게 종료보다 먼저 나가고, Terminate는 마지막 값을 배달한 Pull 프레임에 실린다(「operator — 종료 앞에 낸 값은 먼저 나간다」).
- cleanup은 Terminate와 함께 미뤄진다 — 버퍼를 비우는 동안 setup이 쥔 자원은 살아 있다.
- 버퍼를 버리는 것은 하류 Cancel·scope 종료·setup throw뿐이고, 이때 실리지 못한 종료는 보고 없이 버린다. 실패가 실린 채 남은 버퍼에서 상류·보조 Cancel이 던지면 보고한다(「operator — 상류 Cancel과 종료 배달이 함께 던질 때」).
- 연산자가 아직 출력으로 정하지 않은 재료(chunk 잔여·buffer 수집분·debounce·throttle 대기 값·zip 짝 없는 큐)는 버퍼 규칙 밖이고 Failure에서 버린다.
- operator의 scope backstop은 setup보다 먼저 걸린다. 닫힌 scope로 run하면 Start만 보내고 아무것도 열지 않으며, 연 뒤 scope가 닫히면 신호 없이 inert가 되고 상류·보조를 끊는다(「operator — 닫힌 scope에서 시작된 구독」).
- 보조 구독은 주류와 같은 handshake race 규칙을 따른다 — 해지·settle 뒤 늦게 온 Start는 즉시 Cancel하고 그 Cancel의 throw는 보고한다. 보조 구독의 run·Start Pull throw는 관통이다.
- 보조 notifier의 완료와 Interrupt는 takeUntil과 buffer가 모두 무시하고 소스를 잇는다. notifier의 Failure는 둘 다 전파한다.
- 보조는 주류보다 먼저 구독한다. buffer만 뒤집는다 — 소스를 먼저 구독해야 같은 소스에서 난 notifier가 동기로 닫는 윈도우에 그 값이 들어 있다. buffer는 소스가 완료할 때 남은 배열을 비었어도 내고, 실패하면 버린다.
- debounce는 완료 때 대기 값을 바로 내고, throttle은 trailing 값을 쥔 채 완료되면 윈도우 끝에 그 값을 내고 완료한다. 시간 인자는 Wait이고 'microtask'는 지금 동기 배치가 끝난 직후다.
- flatMap과 concatMap은 자리가 없을 때 온 outer 값을 줄 세운다. 자리가 없으면 outer를 당기지 않으므로 콜드 소스는 쌓이지 않고, Pull을 기다리지 않는 핫 소스의 값만 쌓인다. 상한은 없고 값을 잃지 않는다. switchMap은 줄이 없다.
- 끝난 inner와 zip·combine의 끝난 멤버는 그때 자기 scope를 자기 exit로 닫는다. 전체가 끝날 때까지 미루지 않는다(flatMap.test.ts 13a, zip.test.ts).
- groupBy는 엔진 밖의 원시 Source이고 상류를 하류 env.scope가 아니라 스스로 만든 scope에서 구독한다 — 하류가 떠나도 구독자가 있는 그룹은 이어지므로 상류가 하류보다 오래 살 수 있다. 하류 scope에는 떠남만 걸고, 하류와 그룹 구독자가 모두 떠났을 때 상류를 끊고 그 scope를 Interrupt로 닫는다.
- groupBy의 그룹은 핫 허브다 — 받은 자리에서 구독해야 첫 값을 받고, 종료는 그룹들에 먼저, 하류에 나중에 간다. 하류가 떠난 뒤 처음 보는 키의 값은 버린다.
- 자가구동 드라이버(flatMap 계열·groupBy·zip·combine·concurrent)는 첫 하류 Pull로 구동을 시작하고, 그 뒤의 하류 Pull은 관통 throw가 표식을 세운 항목만 다시 당긴다 — 무조건 당기면 배달 중 재진입 Pull이 순서와 윈도우를 바꾼다(flatMap.test.ts 「flatMap 계열 — 관통 throw 뒤 자가구동 재개」).
- Terminate를 보낸 상류(outer·멤버)에는 Cancel을 보내지 않는다. 하류가 떠난 뒤 도착한 Start에는 Cancel을 보내고 그 throw는 보고한다 — Start를 배달한 상류 프레임은 받을 자리가 아니다.
- switchMap의 갈아치움은 R1이다 — 직전 inner의 Cancel이 던져도 대체 inner 구독과 outer 재-Pull을 이어 가고, throw는 그 프레임의 주인이 정산한다.
- Stream을 돌려줘야 하는 저자 콜백(catch handler·flatMap 계열 f)은 반환값을 그 try 안에서 검사해 Stream이 아니면 Failure(UnknownError(TypeError))로 접는다(「flatMap 계열 — f의 반환값 검사」, 「catch — handler 반환값」).
- 술어(filter·takeWhile)는 truthiness로만 판정하므로 PromiseLike 반환에는 타입이 유일한 방어선이다 — 비동기 값은 Stream.from·Stream.fromPromise로 올린다.
- catch 계열은 상류를 lazy child scope에서 구독하고 매치된 Failure로 전환할 때만 그 scope를 먼저 닫는다 — catch를 붙였다고 성공 경로 자원의 수명이 줄지 않는다(catch.test.ts 「catch — 상류의 경계 scope」). 전환 창에 하류가 떠나면 handler를 구독하지 않는다(「catch — 전환 창의 하류 Cancel」).
- catch는 직전 상류 Push 배달을 관통한 throw가 Failure(UnknownError)로 되돌아오면 복구하지 않고 통과시킨다 — 관통 throw를 중간 catchAll이 못 잡는 규칙을 이음매·fan-out 경로에도 같게 둔다(「catch — 되돌아온 배달 throw」).
- mapError는 엔진의 terminate 옵저버 위에 선다 — f의 throw는 그 구독의 Failure(UnknownError)가 되어 하류 catchAll이 잡고, f는 UnknownError도 받는다.
- 개수 인자(take·skip·chunk·slice·concurrent·flatMap의 concurrency)는 operators/_count.ts의 requireCount로 생성 시점에 검사하고 어기면 RangeError다 — 클램프·절삭하지 않는다. take·skip·concurrency는 Infinity를 받는다. throttle은 leading·trailing이 둘 다 false면 RangeError다.
- 재시도·시간 초과·빈 스트림 판정·materialize 연산자는 두지 않는다.

### gen

- 드라이버가 일찍 끝낼 때(타입드 Fail·exec throw·Cancel·scope backstop) body scope를 먼저 닫고 본문 finally를 closeGenIterator로 완주한다(source/gen.test.ts 「stream 빌더 — 조기 종료의 finally 완주」).
- closeGenIterator는 finally 안 yield*의 Value·Emit을 재개하고(Emit 값은 버린다) Fail·throw는 그 finally를 단축한다. 정리 중 실패는 답을 바꾸지 않고 첫 것은 호출부가, 나머지와 정리 중 타입드 Fail은 훅이 받는다. Effect.gen도 같다.
- 스스로 끝낼 때는 완주가 끝난 뒤 하류 종료를 보내며 async 본문도 return()의 정산을 기다린다. 밖에서 끝낼 때는 기다리지 않는다 — Cancel은 abort, body scope, finally 순서다(「stream 빌더 — AbortSignal의 순서와 범위」).
- 동기 자기 종료의 정리 실패는 종료를 보낸 뒤 Pull 호출부로 던지고, 자기 종료 정리 중 하류가 Cancel했으면 종료를 보내지 않고 보고한다. abort 리스너의 throw는 EventTarget이 호스트로 보고한다 — fx 훅을 지나지 않는다.
- 생성기가 실행 중일 때 온 Cancel·backstop은 정지·abort·body scope 해제를 즉시 하고 return()은 다음 정지 지점에서 부른다. 정지 뒤 그 걸음과 exec 결과는 내지 않고, 정지 뒤 본문·iterator의 throw는 종료 뒤 신호로 버린다. fromIterable도 같다.
- genFn 호출과 판별은 배달 전 저자 구간이라 Failure(UnknownError)다.

### 터미널·interop

- 완료와 실패에서 subscribe와 toObservable은 소비자에게 종료를 먼저 알리고 root scope를 닫는다 — 소비자가 terminate를 들은 뒤에 scope finalizer와 operator cleanup(finalize 포함)이 돈다(subscribe.test.ts 「종료를 먼저 알리고 scope를 닫는다」).
- 다만 take·takeUntil처럼 상류를 스스로 끊는 연산자는 종료를 배달하기 전에 상류를 놓으므로, 그 위쪽에 둔 finalize는 terminate보다 먼저 돈다(conformance/edge.test.ts 「완료와 해제의 순서」).
- toAsyncIterable과 toCallbag은 반대로 root scope를 먼저 닫고 done·reject나 end(2)를 낸다.
- 소비자의 종료 처리자는 terminate(exit) 하나다. Observer 타입이 error·complete를 never로 막는다 — rxjs 모양의 observer가 처리자를 조용히 잃지 않게 한다.
- Stream.subscribe에 terminate가 함수로 없으면 Failure는 훅으로 간다. terminate 콜백과 ES observer 콜백이 던진 오류도 같은 훅으로 가며 생산자로 되돌아가지 않는다.
- subscribe·toAsyncIterable·toObservable의 sink는 던지지 않는다. toCallbag만 소비자 콜백의 throw를 상류 Cancel·scope 해제 뒤 배달 호출부로 되던진다 — 그 호출부가 fan-out·이음매·엔진 저자 프레임이면 그쪽이 보고한다.
- fx 밖 출구(toAsyncIterable·toObservable·toCallbag)는 UnknownError를 풀어 원래 throw 값을 싣고 타입드 오류는 그대로 싣는다. callbag end에서 풀린 값이 undefined인 결함만 래퍼를 남긴다. Interrupt는 Success와 같은 출구로 낸다.
- toAsyncIterable의 return()은 Cancel 오류를 rejected Promise로 싣고, throw(e)는 상류를 끊은 뒤 e로 reject한다. 떠난 뒤 남은 버퍼와 전하지 않은 Failure는 보고 없이 버린다(toAsyncIterable.test.ts 「toAsyncIterable — 실패 정산·해지·출구」).
- toObservable은 ES 소비자 콜백의 throw를 보고하고 구독을 잇는다. subscribe와 같은 구독 핵(openSubscription)을 쓰고 래치·Cancel·보고 규칙을 다시 짜지 않는다.
- terminal/interop은 cancel과 native resource cleanup을 함께 검증한다.

## Subject와 Signal

- Subject.make는 hot·lossy·동기 fan-out이다. plain Subject는 값을 replay하지 않고 pull은 no-op이며 종료의 Exit만 늦은 구독자에 replay한다. 몸통은 groupBy의 그룹과 같은 _hub.ts의 makeHub다.
- Signal은 Subject를 품지 않는다 — 구독마다 전달 래퍼를 등록하고 deliverAll로 직접 fan-out하며 Start는 한 번만 보낸다. 래퍼가 등록 키라 같은 sink를 두 번 구독하면 두 등록이다.
- Signal의 공개 타입은 둘이다 — ReadonlySignal<T>(get)는 T에 공변, Signal<in out T>(set·asStream)는 불변이고 구현 클래스는 내보내지 않는다(signal/signal-type.test.ts 「Signal의 공개 타입」).
- set은 메서드가 아니라 함수 속성이다 — 메서드로 되돌리면 매개변수가 양변으로 비교되어 좁은 신호가 넓은 Signal 자리에 들어간다. 인터페이스는 구조 타입이라 Signal.transaction의 adopt가 Signal.make가 만든 신호만 받는 것은 타입이 아니라 실행(TypeError)이 가린다.
- fan-out은 deliverAll을 지나며 되던지지 않는다 — 던진 sink만 떼고 Failure(UnknownError)로 끝내며, 배달 직전마다 생존을 다시 보아 종료·Cancel 뒤에는 보내지 않는다. 종료 라운드의 throw와 배달 중 스스로 떠난 sink의 throw는 보고한다.
- registry의 drop은 던지지 않는다 — 떼는 중 생긴 throw는 registry 구현이 보고한다.
- Subject.push·Signal.set은 구독자 throw로 던지지 않는다. subscribe한 구독자의 throw는 터미널이 보고하고 그 구독은 다음 값을 받는다. fan-out까지 던지는 것은 직접 단 sink와 toCallbag의 소비자이고, 그 sink만 Failure(UnknownError)로 끝나 빠진다.
- 라운드 안에서 되보낸 값은 형제에게도 깊이 우선이다 — 앞 구독자가 1을 받는 중에 99를 밀면 뒤 구독자는 99, 1 순서로 받는다(subject.test.ts, conformance/combine.test.ts).
- 소유자의 onCommit이 던지면 값과 통지가 끝난 뒤 그 set이나 commit이 던진다. 한 확정에서 난 오류의 우선순위는 signal-transaction.test.ts 「Signal.transaction — 한 확정에서 난 오류의 행방」이 문다.
- Subject·share의 등록 키는 sink 함수다 — 같은 sink를 동시에 두 번 구독하면 한 등록이다. Subject는 라운드 뒤 목록을 비우고, share는 종료 라운드 전에 구독자를 떼어 종료 통지 안의 재구독이 새 연결을 얻게 한다.
- Signal의 현재값과 닫힌 Subject의 종료 replay는 push 라운드와 같은 생존 술어를 지난다 — Start 중 Cancel·terminate된 sink와 terminal 뒤에는 내지 않는다.
- Signal은 Object.is로 dedupe하고 re-entrant set은 throw한다 — rollbackOnly 자리에서는 던지지 않고 값만 바뀐다. 통지 중인 신호의 set은 값이 같아도 throw다. 든 신호가 열려 있는 동안 구독이 받는 현재값은 마지막으로 통지된 값이다.
- share 상류 env는 연결마다 연결을 연 구독자의 context로 만든다 — 뒤에 합류한 구독자의 provide는 상류에 닿지 않는다(share.test 「상류는 연결을 연 구독자의 ambient Reference를 본다」). 연결 scope는 상류 종료면 그 Exit으로, 마지막 구독자 이탈이면 Interrupt로 닫는다.
- share는 상류 구독마다 연결 상태와 sink를 새로 만든다. 연결 중 동기 throw는 연결을 되돌리고 합류한 구독자를 Failure(UnknownError)로 끝낸 뒤 되던진다(「share — 연결 중 동기 throw」).
- share는 Push 라운드 중 온 하류 Pull을 래치해 라운드 뒤 상류 Pull 1회로 보낸다 — 동기 응답 상류에서도 형제는 원천 순서로 받고 스택은 값 수만큼 깊어지지 않는다.
- share는 상류 종료·refCount 0 모두 cold로 돌아가며 종료를 replay하지 않는다 — 실패·완료를 기억하는 공유는 표현하지 않는다.
- 해제·종료된 구독자의 talkback은 inert다. 구독 배달(Start·현재값)이 던지면 그 등록을 걷고 되던진다 — 걷는 중 Cancel이 던지면 원래 오류를 되던지고 Cancel 오류는 보고한다. Subject·Signal·share 공통이다.

## 검증

~~~bash
pnpm exec vp run --filter @dineug/fx --fail-if-no-match test
cd packages/fx && pnpm exec vp test run src/stream/operator.test.ts -t '종료 앞에 낸 값은 먼저 나간다'
~~~

- rxjs에 짝이 있는 동작은 src/conformance의 대조 스펙이 정본이다 — 케이스를 더하는 법은 ../../AGENTS.md의 Testing Requirements에 있다.
- 테스트 도우미는 src/test-utils.ts의 export다 — 새 모형을 짜기 전에 그 파일을 본다.
- 되돌림 변이는 수리 조각이 아니라 catch·가드 줄 하나씩 잘라 돌린다 — 보고 줄은 답을 바꾸지 않으므로 captureUnhandled 단정이 있는 증인이 따로 있어야 물린다.
