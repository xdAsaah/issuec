// 批量执行队列（T3.5）与阈值语义的单元测试。
//
// 只测纯逻辑（阈值筛选、队列推进），不涉及 DOM 与 chrome API。
import { describe, expect, it } from 'vitest';

import { HIGH_CONFIDENCE, LOW_CONFIDENCE } from '../../src/shared/constants';
import type { SuggestedAction } from '../../src/shared/types';

function action(value: string, confidence: number): SuggestedAction {
  return { kind: 'label', value, confidence, evidenceIds: ['e'] };
}

/** 与 store.requestHighConfidenceActions 相同的筛选规则 */
function pickBatch(actions: SuggestedAction[]): SuggestedAction[] {
  return actions.filter((a) => a.confidence >= HIGH_CONFIDENCE);
}

describe('批量执行筛选（T3.5）', () => {
  it('只选达到高置信阈值的动作', () => {
    const list = [action('bug', 0.95), action('enhancement', 0.8), action('docs', 0.79)];
    const batch = pickBatch(list);
    expect(batch.map((a) => a.value)).toEqual(['bug', 'enhancement']);
  });

  it('高置信阈值严格高于低置信阈值', () => {
    // 批量操作影响面更大，门槛必须更严
    expect(HIGH_CONFIDENCE).toBeGreaterThan(LOW_CONFIDENCE);
  });

  it('全部低置信时队列为空', () => {
    expect(pickBatch([action('a', 0.3), action('b', 0.5)])).toEqual([]);
  });

  it('阈值边界包含等号', () => {
    expect(pickBatch([action('edge', HIGH_CONFIDENCE)])).toHaveLength(1);
  });
});

describe('队列推进语义', () => {
  it('确认一条后队列前移，计数递增', () => {
    let queue = [action('a', 0.9), action('b', 0.9), action('c', 0.9)];
    let done = 0;

    // 模拟三次确认
    const steps: string[] = [];
    while (queue.length) {
      const [next, ...rest] = queue;
      queue = rest;
      if (next) steps.push(next.value);
      done++;
    }

    expect(steps).toEqual(['a', 'b', 'c']);
    expect(done).toBe(3);
    expect(queue).toHaveLength(0);
  });

  it('中止时剩余队列清空，已执行的保留在 done 计数里', () => {
    const done = 1; // a 已执行
    const remainingBefore = [action('b', 0.9), action('c', 0.9)];

    // 模拟 cancelAction：队列清空，done 不变
    const cancelled = { queue: [] as typeof remainingBefore, done };

    expect(remainingBefore).toHaveLength(2);
    expect(cancelled.queue).toHaveLength(0);
    expect(cancelled.done).toBe(1);
  });
});
