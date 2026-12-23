import { fromCallback } from '@/stream/source/fromCallback';
import type { Stream } from '@/stream/stream';

/**
 * push-native 소스 — EventTarget의 이벤트를 도착 즉시 emit한다(backpressure 없음). 스스로 완료하지 않아 종료는
 * 하류 cancel로만이고, options는 add/removeEventListener에 그대로 넘긴다. 이미 닫힌 scope로 시작하면 리스너를
 * 등록하지 않는다.
 *
 * @example
 * ```ts
 * fromEvent(window, 'click').map(e => e.clientX)
 * ```
 * ```text
 * fromEvent(el, 'click'):   // 이벤트마다 emit, 자가 완료 없음
 * --c----c--c--...
 * ```
 */
export function fromEvent<K extends keyof WindowEventMap>(
  target: Window,
  type: K,
  options?: AddEventListenerOptions | boolean
): Stream<WindowEventMap[K], never, never>;
export function fromEvent<K extends keyof DocumentEventMap>(
  target: Document,
  type: K,
  options?: AddEventListenerOptions | boolean
): Stream<DocumentEventMap[K], never, never>;
export function fromEvent<K extends keyof HTMLElementEventMap>(
  target: HTMLElement,
  type: K,
  options?: AddEventListenerOptions | boolean
): Stream<HTMLElementEventMap[K], never, never>;
export function fromEvent<E extends Event = Event>(
  target: EventTarget,
  type: string,
  options?: AddEventListenerOptions | boolean
): Stream<E, never, never>;
export function fromEvent(
  target: EventTarget,
  type: string,
  options?: AddEventListenerOptions | boolean
): Stream<Event, never, never> {
  return fromCallback<Event>(push => {
    target.addEventListener(type, push, options);
    return () => target.removeEventListener(type, push, options);
  });
}
