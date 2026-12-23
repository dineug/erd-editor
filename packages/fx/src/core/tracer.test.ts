import { describe, expect, it } from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { noOpSpan, noOpTracer } from '@/core/tracer';

describe('noOpSpan', () => {
  it('기록 메서드를 불러도 공유 싱글턴의 상태가 바뀌지 않는다', () => {
    const other = noOpTracer.startSpan('other', undefined);
    noOpSpan.setAttribute('k', 1);
    noOpSpan.addLink({ span: other, attributes: { why: 'link' } });
    noOpSpan.addEvent('evt', { at: 1 });
    noOpSpan.end(Exit.success);

    expect(noOpSpan.attributes.size).toBe(0);
    expect(noOpSpan.links).toEqual([]);
    expect(noOpSpan.events).toEqual([]);
    expect(noOpSpan.status).toEqual({ _tag: 'Started', startTime: 0 });
  });

  it('noOpTracer는 이름·부모와 무관하게 같은 noOpSpan을 돌려준다', () => {
    const root = noOpTracer.startSpan('a', undefined);
    const child = noOpTracer.startSpan('b', root, { kind: 'client' });
    expect(root).toBe(noOpSpan);
    expect(child).toBe(noOpSpan);
  });
});
