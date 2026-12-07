import { describe, expect, it } from 'vitest';

import {
  bm25Score,
  buildIndex,
  buildSearchQuery,
  buildWeightedDoc,
  extractCodeIdentifiers,
  extractErrorSignals,
  extractPaths,
  normalizeScore,
  tokenizeEn,
  tokenizeZh,
} from '../../src/background/evidence/similarity';

describe('分词', () => {
  it('英文去停用词且保留标识符', () => {
    const t = tokenizeEn('The findProgram is broken');
    expect(t).toContain('findprogram');
    expect(t).not.toContain('the');
    expect(t).not.toContain('is');
  });

  it('中文按二元组切分', () => {
    expect(tokenizeZh('登录失败')).toEqual(['登录', '录失', '失败']);
  });

  it('单字中文也保留', () => {
    expect(tokenizeZh('好')).toEqual(['好']);
  });

  it('无中文时返回空数组', () => {
    expect(tokenizeZh('hello world')).toEqual([]);
  });
});

describe('信号提取', () => {
  it('识别异常类名', () => {
    expect(extractErrorSignals('throws TypeError here')).toContain('typeerror');
  });

  it('识别 errno 常量', () => {
    expect(extractErrorSignals('spawn ENAMETOOLONG')).toContain('enametoolong');
  });

  it('识别反引号内的代码标识符', () => {
    const ids = extractCodeIdentifiers('see `findProgram` and `retryLater`');
    expect(ids).toContain('findprogram');
    expect(ids).toContain('retrylater');
  });

  it('识别驼峰与下划线标识符', () => {
    const ids = extractCodeIdentifiers('the findProgram uses retry_later');
    expect(ids).toContain('findprogram');
    expect(ids).toContain('retry_later');
  });

  it('识别文件路径', () => {
    expect(extractPaths('in worker/agents.ts line 92')).toContain('worker/agents.ts');
  });
});

describe('加权词袋', () => {
  it('错误信号权重高于正文', () => {
    const doc = buildWeightedDoc({ title: 'x', body: 'TypeError happened' });
    // TypeError 出现在正文（1）+ 错误信号（5）= 6
    expect(doc.get('typeerror')).toBeGreaterThanOrEqual(5);
  });

  it('标题词权重为 3', () => {
    const doc = buildWeightedDoc({ title: 'unique', body: '' });
    expect(doc.get('unique')).toBe(3);
  });
});

describe('BM25', () => {
  const docs = [
    buildWeightedDoc({ title: 'login fails with TypeError', body: 'auth module crash' }),
    buildWeightedDoc({ title: 'render error in view', body: 'component throws' }),
    buildWeightedDoc({ title: 'add dark mode', body: 'feature request' }),
  ];
  const index = buildIndex(docs);

  it('相关文档得分高于无关文档', () => {
    const query = buildWeightedDoc({ title: 'login TypeError', body: '' });
    const s1 = bm25Score(query, docs[0]!, index);
    const s3 = bm25Score(query, docs[2]!, index);
    expect(s1).toBeGreaterThan(s3);
  });

  it('完全不相关的词得 0 分', () => {
    const query = buildWeightedDoc({ title: 'zzzz', body: '' });
    expect(bm25Score(query, docs[0]!, index)).toBe(0);
  });

  it('归一化后不超过 1', () => {
    expect(normalizeScore(10, 5)).toBe(1);
  });

  it('selfScore 为 0 时返回 0，不产生 NaN', () => {
    expect(normalizeScore(5, 0)).toBe(0);
  });
});

describe('buildSearchQuery', () => {
  it('优先使用错误信号', () => {
    const q = buildSearchQuery({ title: 'crash', body: 'throws ENAMETOOLONG' });
    expect(q).toContain('enametoolong');
  });

  it('无错误信号时用路径', () => {
    const q = buildSearchQuery({ title: 'x', body: 'in worker/agents.ts' });
    expect(q).toContain('worker/agents.ts');
  });

  it('都没有时回退到标题长词', () => {
    const q = buildSearchQuery({ title: 'authentication failure report', body: '' });
    expect(q.split(' ').length).toBeGreaterThan(0);
    expect(q).not.toBe('');
  });

  // 回归防护（真实 issue #348 / #360 暴露）：多短语用空格连接时 GitHub 按 AND 处理，
  // 同簇 issue 文件名不同 → 必然召回 0 条，重复检测完全失效。
  it('多个路径之间用 OR 连接，不能用空格（AND）', () => {
    const q = buildSearchQuery({
      title: 'x',
      body: 'in worker/agents.ts and cli/status.ts',
    });
    expect(q).toContain(' OR ');
    expect(q).not.toMatch(/"\s+"/); // 两个引号短语之间不能只有空格
  });

  it('多个错误信号之间同样用 OR', () => {
    const q = buildSearchQuery({ title: 'x', body: 'throws ENAMETOOLONG and EACCES' });
    expect(q).toContain(' OR ');
  });

  it('标题词兜底也用 OR，避免全词 AND 导致零召回', () => {
    const q = buildSearchQuery({ title: 'authentication failure report crash', body: '' });
    expect(q).toContain(' OR ');
  });
});
