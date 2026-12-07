// 建议否决记录（T3.4）。
//
// 存储结构：仓库级一个数组，键 `dismissals:owner/repo`。
// 用数组而非 Map，因为要落盘且要按时间清理；条目数量天然很小（用户手动否决）。
import { STORAGE_KEYS } from '@shared/constants';
import { DismissRecordSchema, type DismissRecord, type IssueKey } from '@shared/types';

import { readStored, writeStored } from './storage';

/** 最多保留 200 条，防止长期使用无限膨胀 */
const MAX_RECORDS = 200;

function storageKey(owner: string, repo: string): string {
  return `${STORAGE_KEYS.DISMISSALS}:${owner}/${repo}`;
}

function isValid(v: unknown): v is DismissRecord[] {
  return Array.isArray(v) && v.every((x) => DismissRecordSchema.safeParse(x).success);
}

export async function readDismissals(key: IssueKey): Promise<DismissRecord[]> {
  const raw = await readStored<DismissRecord[]>(storageKey(key.owner, key.repo), isValid);
  return raw ?? [];
}

/** 记录一次否决；同一 kind + value 累计次数 */
export async function recordDismissal(
  key: IssueKey,
  kind: DismissRecord['kind'],
  value: string,
  now = Date.now()
): Promise<void> {
  const records = await readDismissals(key);
  const normalized = value.toLowerCase();
  const existing = records.find(
    (r) => r.kind === kind && r.value.toLowerCase() === normalized
  );

  if (existing) {
    existing.count += 1;
    existing.lastDismissedAt = now;
  } else {
    records.push({
      owner: key.owner,
      repo: key.repo,
      kind,
      value,
      count: 1,
      lastDismissedAt: now,
    });
  }

  // 超限时淘汰最久未否决的
  const trimmed =
    records.length > MAX_RECORDS
      ? records.sort((a, b) => a.lastDismissedAt - b.lastDismissedAt).slice(-MAX_RECORDS)
      : records;

  await writeStored(storageKey(key.owner, key.repo), trimmed);
}

/**
 * 计算降权系数：0 表示未否决，越大表示越应降低置信度。
 *
 * 设计：每次否决减 0.15，最多减 0.45（三次封顶）。
 * 不直接归零——用户可能只是那次判断不合适，不应永久屏蔽。
 */
export function dismissalPenalty(
  records: DismissRecord[],
  kind: DismissRecord['kind'],
  value: string
): number {
  const normalized = value.toLowerCase();
  const rec = records.find((r) => r.kind === kind && r.value.toLowerCase() === normalized);
  if (!rec) return 0;
  return Math.min(0.45, rec.count * 0.15);
}
