import { describe, expect, it } from 'vite-plus/test';

import { createContext } from '@/core/context';
import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { Subject } from '@/stream/subject';
import { collect, defectOf, describeExit, runBoom } from '@/test-utils';

describe('defer', () => {
  it('만들 때는 f를 부르지 않고 구독마다 한 번 부른다', () => {
    let made = 0;
    const stream = Stream.defer(() => Stream.of(++made));
    expect(made).toBe(0);
    expect(collect(stream).values).toEqual([1]);
    expect(collect(stream).values).toEqual([2]);
  });

  it('만든 스트림의 실패와 해지를 그대로 잇는다', () => {
    expect(collect(Stream.defer(() => Stream.fail('E'))).exit).toEqual(
      Exit.fail('E')
    );

    const subject = Subject.make<number>();
    const dispose = Stream.defer(() => subject).subscribe({});
    expect(subject.observed).toBe(true);
    dispose();
    expect(subject.observed).toBe(false);
  });

  it('f의 throw는 Failure(UnknownError)이고 하류 catchAll이 되살린다', () => {
    const boom = new Error('make boom');
    const broken = Stream.defer((): Stream<number, never, never> => {
      throw boom;
    });
    expect(defectOf(collect(broken).exit)).toBe(boom);
    expect(collect(broken.catchAll(() => Stream.of(0))).values).toEqual([0]);
  });

  it('Stream이 아닌 반환값은 Failure(UnknownError(TypeError))다', () => {
    const { exit } = collect(
      Stream.defer(() => 1 as unknown as Stream<number, never, never>)
    );
    expect(describeExit(exit)).toBe(
      'Failure:UE(defer: f must return a Stream)'
    );
  });

  it('만든 스트림의 run throw는 f의 오류로 접지 않고 터미널이 받는다', () => {
    const boom = new Error('run boom');
    expect(defectOf(collect(Stream.defer(() => runBoom(boom))).exit)).toBe(
      boom
    );
  });

  it('만든 스트림의 요구 서비스를 바깥에서 준다', () => {
    const Name = createContext('Name')<string>();
    const stream = Stream.defer(() => Stream.context(Name));
    expect(collect(stream.pipe(Name.provide('fx'))).values).toEqual(['fx']);
  });
});
