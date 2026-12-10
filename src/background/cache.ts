// 分诊结果缓存（ADR-015）。
//
// 三条约束：
// 1. TTL 24h——issue 会被处理，过期判断不能长期展示；
// 2. 容量上限 300——只有 TTL 会撑爆 storage.local（约 10MB 配额）；
// 3. 键含 promptVersion + modelKey——提示词或模型变了，旧结论不可复用。
import { CACHE, PROMPT_VERSION, STORAGE_KEYS } from '@shared/constants';
import { CacheRecordSchema, type CacheRecord, type IssueKey, type ModelConfig, type TriageCard } from '@shared/types';

import { readStored, removeStored, writeStored } from './storage';

/** 缓存索引键：记录所有缓存键与其最后访问时间，用于 LRU 淘汰 */
const INDEX_KEY = 'cacheIndex';

interface IndexEntry {
  key: string;
  lastAccess: number;
}

function modelKeyOf(model: ModelConfig): string {
  return `${model.provider}:${model.model}`;
}

async function readIndex(): Promise<IndexEntry[]> {
  const raw = await readStored<IndexEntry[]>(INDEX_KEY, (v): v is IndexEntry[] => Array.isArray(v));
  return raw ?? [];
}

async function writeIndex(entries: IndexEntry[]): Promise<void> {
  await writeStored(INDEX_KEY, entries);
}

/**
 * 读缓存。命中返回卡片，否则 null。
 *
 * 命中判定同时检查 TTL、promptVersion、modelKey 三项——
 * 任何一项不匹配都当作未命中，而不是返回一个「可能过时」的结论。
 */
export async function getCachedCard(
  key: IssueKey,
  model: ModelConfig,
  now = Date.now()
): Promise<TriageCard | null> {
  const storageKey = STORAGE_KEYS.cacheKey(key.owner, key.repo, key.number);
  const record = await readStored<CacheRecord>(
    storageKey,
    (v): v is CacheRecord => CacheRecordSchema.safeParse(v).success
  );
  if (!record) return null;

  const expired = now - record.cachedAt > ttlFor(record.card);
  const staleVersion = record.promptVersion !== PROMPT_VERSION;
  const staleModel = record.modelKey !== modelKeyOf(model);
  if (expired || staleVersion || staleModel) {
    await removeStored(storageKey);
    return null;
  }

  // 降级卡片不算有效命中（ADR-057）。
  //
  // 背景：模型调用失败时 judgeSafely / buildReportSafely 会静默降级，
  // 产出的卡片 verdict 为 null。它仍被当作 full 卡片写进缓存，
  // 之后每次读取都命中——用户看到「已分析 N 条」但每行都没有严重度，
  // 点「继续分析」也命中同一份坏缓存，永远修不好。
  //
  // 判据：full + 非垃圾 + verdict 为空 → 视为未命中，下次重新分析。
  // 垃圾卡片豁免：它本就不评严重度，verdict 为 null 是正确结果。
  if (record.card.detailLevel === 'full' && !record.card.isSpam && !record.card.verdict) {
    await removeStored(storageKey);
    return null;
  }

  await touch(storageKey, now);
  return record.card;
}

/**
 * 已关闭 issue 的缓存不过期（ADR-037）。
 *
 * TTL 存在的意义是「issue 会被处理，结论会变」。已关闭的 issue 内容已冻结，
 * 结论不会再变——给它 24h 过期只会让用户每次打开都重跑一次模型（实测 4–20s）。
 *
 * 仍受 promptVersion / modelKey 约束：换提示词或换模型时结论可能不同，
 * 那部分失效逻辑与 TTL 无关，保持原样。
 */
function ttlFor(card: TriageCard): number {
  return card.issueState === 'closed' ? Number.POSITIVE_INFINITY : CACHE.TTL_MS;
}

export async function setCachedCard(
  key: IssueKey,
  model: ModelConfig,
  card: TriageCard,
  now = Date.now()
): Promise<void> {
  const storageKey = STORAGE_KEYS.cacheKey(key.owner, key.repo, key.number);

  // 只升不降（ADR-034）：列表页预取写的是轻量卡片，
  // 若直接覆盖已有的完整卡片，用户从列表点进详情页时反而丢失报告，
  // 每次都要重跑完整分诊。因此完整卡片不被轻量结果覆盖。
  if (card.detailLevel === 'light') {
    const existing = await getCachedCard(key, model, now);
    if (existing?.detailLevel === 'full') {
      await touch(storageKey, now);
      return;
    }
  }

  const record: CacheRecord = {
    card,
    cachedAt: now,
    promptVersion: PROMPT_VERSION,
    modelKey: modelKeyOf(model),
  };
  await writeStored(storageKey, record);
  await touch(storageKey, now);
  await evictIfNeeded(now);
}

async function touch(storageKey: string, now: number): Promise<void> {
  const index = await readIndex();
  const existing = index.find((e) => e.key === storageKey);
  if (existing) existing.lastAccess = now;
  else index.push({ key: storageKey, lastAccess: now });
  await writeIndex(index);
}

/**
 * 超出容量时按最久未访问淘汰。
 *
 * 同时清理索引里「已失效」的条目——缓存键可能因版本不符被 getCachedCard 删掉，
 * 但索引不知道，会持续膨胀。
 */
async function evictIfNeeded(now: number): Promise<void> {
  let index = await readIndex();

  // 先剔除已不存在的缓存（过期或被版本失效删除的）
  const alive: IndexEntry[] = [];
  for (const entry of index) {
    const record = await readStored<CacheRecord>(
      entry.key,
      (v): v is CacheRecord => CacheRecordSchema.safeParse(v).success
    );
    if (record && now - record.cachedAt <= CACHE.TTL_MS) alive.push(entry);
  }
  index = alive;

  if (index.length > CACHE.MAX_ENTRIES) {
    index.sort((a, b) => a.lastAccess - b.lastAccess);
    const overflow = index.length - CACHE.MAX_ENTRIES;
    for (const entry of index.slice(0, overflow)) {
      await removeStored(entry.key);
    }
    index = index.slice(overflow);
  }

  await writeIndex(index);
}

/** 清掉单条 issue 的缓存（写操作后调用，否则 UI 仍显示旧状态） */
export async function clearCachedCard(key: IssueKey): Promise<void> {
  const storageKey = STORAGE_KEYS.cacheKey(key.owner, key.repo, key.number);
  await removeStored(storageKey);
  const index = await readIndex();
  await writeIndex(index.filter((e) => e.key !== storageKey));
}

/** 仅供测试：清空索引 */
export async function clearCacheIndex(): Promise<void> {
  await removeStored(INDEX_KEY);
}
