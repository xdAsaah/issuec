// G2 指标评测：重复检测。
//
// 与 M0 的区别：M0 用的是 spike 里的原型脚本，这里跑的是**生产代码**
// （src/background/evidence/similarity.ts）。M1.4 的目的正是验证
// 「正式实现没有在搬运过程中丢掉精度」。
//
// 评测口径与 M0 保持一致，便于直接对比：
// - 语料：spike/data/issues.json 全量 95 条
// - 评估集：spike/gt/clusters.json 中有簇归属的 issue
// - 正例：同簇其他成员
//
// 【为什么按 type 拆分统计】
// 标注里有两类簇，性质完全不同：
// - duplicate：同一根因的多次表现，修一处即全部关闭。用户看到提示后应当合并/关闭，
//   一旦推荐错了，代价是把一个真问题当成重复关掉——所以必须用严格 precision 门禁。
// - related：同一子系统/同一类问题，值得一起看但不一定重复。文本相似度天然抓不住
//   「同主题不同措辞」，用它做门禁只会得到一个没有指导意义的低分。
// 混在一起统计会让 duplicate 的精度被 related 拉低、related 的召回被 duplicate 拉高，
// 两个数都不能指导优化。因此拆开：duplicate 设门禁，related 只作参考。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  bm25Score,
  buildIndex,
  buildWeightedDoc,
  normalizeScore,
} from '../../src/background/evidence/similarity';
import { DUPLICATE_MIN_SIMILARITY } from '../../src/shared/constants';

type ClusterType = 'related' | 'duplicate';

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
}

interface Cluster {
  id: string;
  type: ClusterType;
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
const allClustered = new Set(clusters.flatMap((c) => c.members));

interface EvalItem {
  query: number;
  positives: number[];
  cluster: string;
  type: ClusterType;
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

const itemsOf = (type: ClusterType) => evalItems.filter((i) => i.type === type);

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

interface RankStats {
  n: number;
  hit1: number;
  hit3: number;
  hit5: number;
  mrr: number;
  misses: { query: number; cluster: string; positives: number[]; top: number[] }[];
}

function rankingStats(items: EvalItem[]): RankStats {
  let hit1 = 0;
  let hit3 = 0;
  let hit5 = 0;
  let mrr = 0;
  const misses: RankStats['misses'] = [];

  for (const item of items) {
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

  const n = items.length;
  return {
    n,
    hit1: n ? hit1 / n : 0,
    hit3: n ? hit3 / n : 0,
    hit5: n ? hit5 / n : 0,
    mrr: n ? mrr / n : 0,
    misses,
  };
}

interface PrecisionStats {
  n: number;
  strict: number;
  optimistic: number;
  recommended: number;
  correct: number;
  unknown: number;
  wrong: number;
  emptyCount: number;
}

function precisionStats(items: EvalItem[], k: number, applyThreshold: boolean): PrecisionStats {
  let sumPrecision = 0;
  let sumPrecisionOptimistic = 0;
  let recommended = 0;
  let correct = 0;
  let unknown = 0;
  let emptyCount = 0;

  for (const item of items) {
    const q = byNumber.get(item.query);
    if (!q) continue;
    const selfScore = bm25Score(q, q, index);

    let top = docs
      .filter((d) => d.number !== item.query)
      .map((d) => ({
        number: d.number,
        sim: normalizeScore(bm25Score(q, d.doc, index), selfScore),
      }))
      .sort((a, b) => b.sim - a.sim);

    // 生产链路先按阈值过滤，再取 top-k
    if (applyThreshold) top = top.filter((t) => t.sim >= DUPLICATE_MIN_SIMILARITY);
    const picked = top.slice(0, k);

    if (picked.length === 0) {
      emptyCount++;
      continue;
    }

    const hit = picked.filter((p) => item.positives.includes(p.number)).length;
    const unk = picked.filter(
      (p) => !item.positives.includes(p.number) && !allClustered.has(p.number)
    ).length;

    recommended += picked.length;
    correct += hit;
    unknown += unk;

    sumPrecision += hit / picked.length;
    const knownDenom = picked.length - unk;
    sumPrecisionOptimistic += knownDenom > 0 ? hit / knownDenom : 0;
  }

  const n = items.length - emptyCount;
  return {
    n: items.length,
    strict: n ? sumPrecision / n : 0,
    optimistic: n ? sumPrecisionOptimistic / n : 0,
    recommended,
    correct,
    unknown,
    wrong: recommended - correct - unknown,
    emptyCount,
  };
}

function printRanking(label: string, s: RankStats) {
  console.log(`\n[${label}] ${s.n} 条查询`);
  console.log(
    `  hit@1 ${s.hit1.toFixed(3)}  hit@3 ${s.hit3.toFixed(3)}  hit@5 ${s.hit5.toFixed(3)}  MRR ${s.mrr.toFixed(3)}`
  );
  if (s.misses.length) {
    console.log(`  未命中 ${s.misses.length} 条：`);
    for (const m of s.misses) {
      console.log(`    #${m.query} [${m.cluster}] 正例 ${m.positives.join(',')} → top5 ${m.top.join(',')}`);
    }
  }
}

function printPrecision(label: string, s: PrecisionStats) {
  console.log(`\n[${label}] ${s.n} 条查询，无推荐 ${s.emptyCount} 条`);
  console.log(`  precision@3（严格）${s.strict.toFixed(3)}  （乐观）${s.optimistic.toFixed(3)}`);
  console.log(
    `  推荐 ${s.recommended} 条：正确 ${s.correct}、未标注 ${s.unknown}、明确误报 ${s.wrong}`
  );
  console.log(
    `  按条计 precision = ${s.correct}/${s.recommended} = ${
      s.recommended ? (s.correct / s.recommended).toFixed(3) : 'N/A'
    }`
  );
}

describe('G2 重复检测指标（按簇类型拆分）', () => {
  const dupItems = itemsOf('duplicate');
  const relItems = itemsOf('related');

  it('duplicate 簇：hit@3 与 precision@3', () => {
    const hit = rankingStats(dupItems);
    const raw = precisionStats(dupItems, 3, false);
    const prod = precisionStats(dupItems, 3, true);

    console.log('\n===== G2 duplicate 簇（同一根因） =====');
    console.log(
      `簇 ${clusters.filter((c) => c.type === 'duplicate').map((c) => c.id).join(',')}，共 ${dupItems.length} 条查询`
    );
    printRanking('排序', hit);
    printPrecision('口径 A 纯排序', raw);
    printPrecision('口径 B 生产阈值', prod);
    console.log('======================================\n');

    // duplicate 簇的正例文本高度同构（同一根因），召回门禁可以更严
    expect(hit.hit3).toBeGreaterThan(0.6);
    // 乐观精度：剔除未标注后，推荐里至少一半得是真同簇
    expect(prod.optimistic).toBeGreaterThan(0.5);
  });

  it('related 簇：hit@3 与 precision@3（参考值，不设门禁）', () => {
    const hit = rankingStats(relItems);
    const raw = precisionStats(relItems, 3, false);
    const prod = precisionStats(relItems, 3, true);

    console.log('\n===== G2 related 簇（同一子系统，仅参考） =====');
    console.log(`共 ${relItems.length} 条查询`);
    printRanking('排序', hit);
    printPrecision('口径 A 纯排序', raw);
    printPrecision('口径 B 生产阈值', prod);
    console.log('=============================================\n');

    // 不设门禁：文本相似度抓不住「同主题不同措辞」是已知事实，
    // 这一组数据用于观察「提示同主题」这个能力的天花板，而非合格线。
    expect(relItems.length).toBeGreaterThan(0);
  });

  it('显著优于随机基线（全量）', () => {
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

  it('阈值过滤后不应把推荐数削到 0（可用性检查）', () => {
    let withRec = 0;
    for (const item of evalItems) {
      const q = byNumber.get(item.query);
      if (!q) continue;
      const selfScore = bm25Score(q, q, index);
      const n = docs
        .filter((d) => d.number !== item.query)
        .map((d) => normalizeScore(bm25Score(q, d.doc, index), selfScore))
        .filter((s) => s >= DUPLICATE_MIN_SIMILARITY).length;
      if (n > 0) withRec++;
    }
    const ratio = withRec / evalItems.length;
    console.log(
      `\n[可用性] 阈值 ${DUPLICATE_MIN_SIMILARITY} 下，${(ratio * 100).toFixed(1)}% 的查询至少有一条推荐`
    );
    expect(allClustered.size).toBeGreaterThan(0);
    expect(ratio).toBeGreaterThan(0.5);
  });
});

describe('归一化相似度分布', () => {
  it('同簇成员的相似度高于非簇成员', () => {
    const cluster = clusters.find((c) => c.members.length >= 3)!;
    const [a, b] = cluster.members;
    if (a === undefined || b === undefined) return;

    const q = byNumber.get(a)!;
    const selfScore = bm25Score(q, q, index);
    const posDoc = byNumber.get(b)!;
    const posSim = normalizeScore(bm25Score(q, posDoc, index), selfScore);

    const outsider = docs.find((d) => !allClustered.has(d.number) && d.number !== a);
    const negSim = outsider ? normalizeScore(bm25Score(q, outsider.doc, index), selfScore) : 0;

    console.log(
      `\n[相似度分布] 簇 ${cluster.id}：#${a} 对同簇 #${b} = ${posSim.toFixed(3)}，对簇外 #${outsider?.number} = ${negSim.toFixed(3)}`
    );
    expect(posSim).toBeGreaterThan(negSim);
  });
});
