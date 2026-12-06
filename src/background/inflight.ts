// 同 issue 的并发分诊合并（ADR-015）。
//
// 场景：用户同时打开两个侧边栏，或快速点击重试。
// 若不去重，两次请求会各自拉 GraphQL + 调模型，成本翻倍且可能写入冲突。
//
// 注意：这个 Map 只在 SW 存活期间有效。SW 重启后 Map 清空，
// 但那时并发的旧请求也随 SW 一起消失了，所以不存在跨生命周期的去重需求。
import type { IssueKey, TriageCard } from '@shared/types';

import { issueKeyToString } from '@shared/types';

const inflight = new Map<string, Promise<TriageCard>>();

export function dedupeTriage(
  key: IssueKey,
  run: () => Promise<TriageCard>
): Promise<TriageCard> {
  const id = issueKeyToString(key);
  const existing = inflight.get(id);
  if (existing) return existing;

  const promise = run().finally(() => {
    inflight.delete(id);
  });
  inflight.set(id, promise);
  return promise;
}

/** 仅供测试 */
export function __inflightSize(): number {
  return inflight.size;
}
