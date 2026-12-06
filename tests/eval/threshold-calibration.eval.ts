// 诊断：归一化相似度的实际分布，用于校准 DUPLICATE_MIN_SIMILARITY。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'vitest';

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

describe('相似度阈值校准', () => {
  it('打印同簇与簇外的归一化分数分布', () => {
    const posScores: number[] = [];
    const negScores: number[] = [];

    for (const c of clusters) {
      for (const m of c.members) {
        const q = byNumber.get(m);
        if (!q) continue;
        const self = bm25Score(q, q, index);
        for (const other of c.members) {
          if (other === m) continue;
          const d = byNumber.get(other);
          if (d) posScores.push(normalizeScore(bm25Score(q, d, index), self));
        }
        // 抽样取 5 个簇外文档作为负例
        const outsiders = docs.filter((d) => !c.members.includes(d.number)).slice(0, 5);
        for (const o of outsiders) {
          negScores.push(normalizeScore(bm25Score(q, o.doc, index), self));
        }
      }
    }

    const stats = (arr: number[]) => {
      const s = [...arr].sort((a, b) => a - b);
      const at = (p: number) => s[Math.floor((s.length - 1) * p)] ?? 0;
      return {
        n: s.length,
        min: at(0),
        p25: at(0.25),
        p50: at(0.5),
        p75: at(0.75),
        p90: at(0.9),
        max: s[s.length - 1] ?? 0,
      };
    };

    console.log('\n===== 归一化相似度分布 =====');
    console.log('同簇（正例）:', JSON.stringify(stats(posScores), null, 0));
    console.log('簇外（负例）:', JSON.stringify(stats(negScores), null, 0));

    const thresholds = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5];
    console.log('\n阈值 → 召回率 / 误报率：');
    for (const t of thresholds) {
      const recall = posScores.filter((s) => s >= t).length / posScores.length;
      const fp = negScores.filter((s) => s >= t).length / negScores.length;
      console.log(
        `  ${t.toFixed(2)} → 召回 ${(recall * 100).toFixed(1)}%  误报 ${(fp * 100).toFixed(1)}%`
      );
    }
    console.log('==============================\n');
  });
});
