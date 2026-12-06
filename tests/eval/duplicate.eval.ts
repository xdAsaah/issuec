// G2 指标评测：重复检测 hit@3。
//
// 与 M0 的区别：M0 用的是 spike 里的原型脚本，这里跑的是**生产代码**
// （src/background/evidence/similarity.ts）。M1.4 的目的正是验证
// 「正式实现没有在搬运过程中丢掉精度」。
//
// 评测口径与 M0 保持一致，便于直接对比：
// - 语料：spike/data/issues.json 全量 95 条
// - 评估集：spike/gt/clusters.json 中 50 条有簇归属的 issue
// - 正例：同簇其他成员
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  bm25Score,
  buildIndex,
  buildWeightedDoc,
  normalizeScore,
} from '../../src/background/evidence/similarity';

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
}

interface Cluster {
  id: string;
  type: 'related' | 'duplicate';
  topic: string;
  members: number[];
}

const ROOT = join(process.cwd(), 'spike');
const issues: RawIssue[] = JSON.parse(readFileSync(join(ROOT, 'data', 'issues.json'), 'utf8'));
const clusters: Cluster[] = JSON.parse(
  readFileSync(join(ROOT, 'gt', 'clusters.json'), 'utf8')
).clusters;

/** 与生产链路一致：只用 title + body 构建加权词袋 */
const docs = issues.map((i) => ({
  number: i.number,
  doc: buildWeightedDoc({ title: i.title, body: i.body ?? '' }),
}));
const byNumber = new Map(docs.map((d) => [d.number, d.doc]));
const index = buildIndex(docs.map((d) => d.doc));

interface EvalItem {
  query: number;
  positives: number[];
  cluster: string;
  type: 'related' | 'duplicate';
}

const evalItems: EvalItem[] = [];
for (const c of clusters) {
  for (const m of c.members) {
    if (!byNumber.has(m)) continue;
    evalItems.push({
      query: m,
      positives: c.members.filter((x) => x !== m),
      cluster: c.id,
      type: c.type,
    });
  }
}

/** 对单条查询返回 top-k 编号（排除自身） */
function rank(query: number, k: number): number[] {
  const q = byNumber.get(query);
  if (!q) return [];
  return docs
    .filter((d) => d.number !== query)
    .map((d) => ({ number: d.number, raw: bm25Score(q, d.doc, index) }))
    .sort((a, b) => b.raw - a.raw)
    .slice(0, k)
    .map((s) => s.number);
}

describe('G2 重复检测指标', () => {
  it('hit@3 达到门禁 60%', () => {
    let hit1 = 0;
    let hit3 = 0;
    let hit5 = 0;
    let mrr = 0;
    const misses: { query: number; cluster: string; positives: number[]; top: number[] }[] = [];

    for (const item of evalItems) {
      const top5 = rank(item.query, 5);
      const top3 = top5.slice(0, 3);
      const hitIndex = top5.findIndex((n) => item.positives.includes(n));

      if (item.positives.includes(top5[0] ?? -1)) hit1++;
      if (top3.some((n) => item.positives.includes(n))) hit3++;
      if (hitIndex >= 0) {
        hit5++;
        mrr += 1 / (hitIndex + 1);
      } else {
        misses.push({
          query: item.query,
          cluster: item.cluster,
          positives: item.positives,
          top: top5,
        });
      }
    }

    const n = evalItems.length;
    const rate = {
      hit1: hit1 / n,
      hit3: hit3 / n,
      hit5: hit5 / n,
      mrr: mrr / n,
    };

    console.log('\n===== G2 重复检测（生产代码） =====');
    console.log(`语料 ${issues.length} 条，评估 ${n} 条查询`);
    console.log(
      `hit@1 ${rate.hit1.toFixed(3)}  hit@3 ${rate.hit3.toFixed(3)}  hit@5 ${rate.hit5.toFixed(3)}  MRR ${rate.mrr.toFixed(3)}`
    );

    // 分簇拆解，定位弱项
    const perCluster = new Map<string, { topic: string; total: number; hit: number }>();
    for (const item of evalItems) {
      const c = clusters.find((x) => x.id === item.cluster)!;
      const cur = perCluster.get(item.cluster) ?? { topic: c.topic, total: 0, hit: 0 };
      cur.total++;
      const top3 = rank(item.query, 3);
      if (top3.some((x) => item.positives.includes(x))) cur.hit++;
      perCluster.set(item.cluster, cur);
    }

    console.log('\n最弱 5 个簇：');
    const sorted = [...perCluster.entries()].sort(
      (a, b) => a[1].hit / a[1].total - b[1].hit / b[1].total
    );
    for (const [id, v] of sorted.slice(0, 5)) {
      console.log(
        `  ${id} ${(v.hit / v.total).toFixed(2)} (${v.hit}/${v.total})  ${v.topic}`
      );
    }

    if (misses.length) {
      console.log(`\n未命中 ${misses.length} 条：`);
      for (const m of misses) {
        console.log(
          `  #${m.query} [${m.cluster}] 正例 ${m.positives.join(',')} → top5 ${m.top.join(',')}`
        );
      }
    }
    console.log('=====================================\n');

    // 门禁：PRD G2 要求 > 60%
    expect(rate.hit3).toBeGreaterThan(0.6);
  });

  it('显著优于随机基线', () => {
    // 随机 top3 的期望命中率 ≈ 1 - C(N-1-p,3)/C(N-1,3)，用蒙特卡洛近似
    const N = issues.length;
    let hits = 0;
    const trials = 500;
    for (const item of evalItems) {
      for (let t = 0; t < trials / evalItems.length; t++) {
        const pick = new Set<number>();
        while (pick.size < 3) {
          const cand = docs[Math.floor(Math.random() * docs.length)];
          if (cand && cand.number !== item.query) pick.add(cand.number);
        }
        if ([...pick].some((x) => item.positives.includes(x))) hits++;
      }
    }
    const randomRate = hits / trials;
    console.log(`\n随机基线 hit@3 ≈ ${randomRate.toFixed(3)}（语料 ${N} 条）`);

    let hit3 = 0;
    for (const item of evalItems) {
      const top3 = rank(item.query, 3);
      if (top3.some((n) => item.positives.includes(n))) hit3++;
    }
    expect(hit3 / evalItems.length).toBeGreaterThan(randomRate * 3);
  });
});

describe('归一化相似度分布', () => {
  it('同簇成员的相似度高于非簇成员', () => {
    // 取一个样本量足够的簇做对比
    const cluster = clusters.find((c) => c.members.length >= 3)!;
    const [a, b] = cluster.members;
    if (a === undefined || b === undefined) return;

    const q = byNumber.get(a)!;
    const selfScore = bm25Score(q, q, index);
    const posDoc = byNumber.get(b)!;
    const posSim = normalizeScore(bm25Score(q, posDoc, index), selfScore);

    // 取一个明确不在同簇的 issue
    const allClustered = new Set(clusters.flatMap((c) => c.members));
    const outsider = docs.find((d) => !allClustered.has(d.number) && d.number !== a);
    const negSim = outsider
      ? normalizeScore(bm25Score(q, outsider.doc, index), selfScore)
      : 0;

    console.log(
      `\n[相似度分布] 簇 ${cluster.id}：#${a} 对同簇 #${b} = ${posSim.toFixed(3)}，对簇外 #${outsider?.number} = ${negSim.toFixed(3)}`
    );
    expect(posSim).toBeGreaterThan(negSim);
  });
});
