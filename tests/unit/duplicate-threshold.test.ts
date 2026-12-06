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

// 回归防护：M1.4 发现阈值 0.5 会让重复检测近乎永远返回空（实测召回 0.9%）。
//
// 这组用例用**真实仓库全量语料**锁定「阈值与归一化方式的匹配关系」。
// 刻意不用手写短文本：BM25 的 IDF 依赖语料规模，2 篇语料的分数与真实场景
// 不可比（手写样例实测只有 0.04，会得出错误结论）。
interface RawIssue {
  number: number;
  title: string;
  body: string | null;
}
interface Cluster {
  id: string;
  members: number[];
}

const ROOT = join(process.cwd(), 'spike');
const issues: RawIssue[] = JSON.parse(readFileSync(join(ROOT, 'data', 'issues.json'), 'utf8'));
const clusters: Cluster[] = JSON.parse(
  readFileSync(join(ROOT, 'gt', 'clusters.json'), 'utf8')
).clusters;

const docs = issues.map((i) => ({
  number: i.number,
  doc: buildWeightedDoc({ title: i.title, body: i.body ?? '' }),
}));
const byNumber = new Map(docs.map((d) => [d.number, d.doc]));
const index = buildIndex(docs.map((d) => d.doc));

function similarity(a: number, b: number): number {
  const q = byNumber.get(a);
  const d = byNumber.get(b);
  if (!q || !d) return 0;
  return normalizeScore(bm25Score(q, d, index), bm25Score(q, q, index));
}

describe('重复检测阈值回归防护', () => {
  it('阈值必须落在经校准的区间', () => {
    // 0.5 会让功能失效（召回 0.9%）；0.05 误报 16%。锁定在 [0.08, 0.15]。
    expect(DUPLICATE_MIN_SIMILARITY).toBeGreaterThanOrEqual(0.08);
    expect(DUPLICATE_MIN_SIMILARITY).toBeLessThanOrEqual(0.15);
  });

  it('真实同簇 issue 的相似度能越过阈值', () => {
    const cluster = clusters.find((c) => c.id === 'A')!;
    const [a, b] = cluster.members;
    const sim = similarity(a!, b!);

    console.log(`\n[阈值回归] 簇 A #${a} ↔ #${b} 相似度 = ${sim.toFixed(3)}（阈值 ${DUPLICATE_MIN_SIMILARITY}）`);
    expect(sim).toBeGreaterThanOrEqual(DUPLICATE_MIN_SIMILARITY);
  });

  it('同簇对的平均相似度显著高于跨簇对', () => {
    const posScores: number[] = [];
    for (const c of clusters) {
      for (const m of c.members) {
        for (const other of c.members) {
          if (m !== other) posScores.push(similarity(m, other));
        }
      }
    }
    // 跨簇抽样
    const negScores: number[] = [];
    const all = new Set(clusters.flatMap((c) => c.members));
    const members = [...all];
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i]!;
        const b = members[j]!;
        const sameCluster = clusters.some((c) => c.members.includes(a) && c.members.includes(b));
        if (!sameCluster) negScores.push(similarity(a, b));
      }
    }

    const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
    const posAvg = avg(posScores);
    const negAvg = avg(negScores);

    console.log(
      `[阈值回归] 同簇均值 ${posAvg.toFixed(4)}（n=${posScores.length}） 跨簇均值 ${negAvg.toFixed(4)}（n=${negScores.length}） 倍数 ${(posAvg / negAvg).toFixed(1)}x`
    );
    expect(posAvg).toBeGreaterThan(negAvg * 3);
  });

  it('与自身的相似度必须为 1', () => {
    const doc = docs[0]!.doc;
    const self = bm25Score(doc, doc, index);
    expect(normalizeScore(self, self)).toBe(1);
  });
});
