// 标签合理性校验（ADR-030）。
//
// 背景：提示词里写「不满足条件就不要给」，实测模型仍会凑数——
// 95 条里 67 条给满 3 个标签，needs-repro 给了 43 条（45%），
// 其中多数正文已有完整复现步骤。提示词约束不住，必须代码兜底。
import { describe, expect, it } from 'vitest';

import { filterImplausibleLabels } from '../../src/background/evidence/actions';

describe('filterImplausibleLabels', () => {
  it('正文已有复现步骤时剔除 needs-repro', () => {
    const text = '复现步骤：1. 打开应用 2. 点击按钮，出现白屏。';
    const { kept, dropped } = filterImplausibleLabels(['bug', 'needs-repro'], text);
    expect(kept).toEqual(['bug']);
    expect(dropped[0]?.label).toBe('needs-repro');
    expect(dropped[0]?.reason).toContain('复现');
  });

  it('正文没有复现步骤时保留 needs-repro', () => {
    const text = '软件崩了，不知道什么原因。';
    const { kept } = filterImplausibleLabels(['bug', 'needs-repro'], text);
    expect(kept).toContain('needs-repro');
  });

  it('正文已有环境信息时剔除 needs-info', () => {
    const text = '环境：Windows 11，Node v22.1.0，版本 1.2.3。';
    const { kept } = filterImplausibleLabels(['bug', 'needs-info'], text);
    expect(kept).not.toContain('needs-info');
  });

  it('涉及并发/状态机时剔除 good first issue', () => {
    const text = '这个状态机在并发场景下出现竞态，导致死锁。';
    const { kept, dropped } = filterImplausibleLabels(['bug', 'good first issue'], text);
    expect(kept).not.toContain('good first issue');
    expect(dropped[0]?.reason).toContain('复杂');
  });

  it('简单的文档问题保留 good first issue', () => {
    const text = '文档里的链接写错了，指向 404 页面。';
    const { kept } = filterImplausibleLabels(['documentation', 'good first issue'], text);
    expect(kept).toContain('good first issue');
  });

  // ADR-035 回归：实测 #323「把飞书群 bot 作为一种 Agent」被判 good first issue。
  // 正文没有「并发/协议」等关键词，但它是新增一种 Agent 类型 + 通用化改造，
  // 涉及架构扩展，不该标 good first issue。
  it('涉及新增能力/架构扩展时剔除 good first issue', () => {
    const text = '功能建议：把活交给飞书群里的某个 bot，作为一种 Agent。现有实现依赖本地文件约定，缺乏通用解决方案。';
    const { kept, dropped } = filterImplausibleLabels(['enhancement', 'good first issue'], text);
    expect(kept).not.toContain('good first issue');
    expect(dropped[0]?.reason).toContain('新增能力');
  });

  it('正文未提到 windows 时剔除 windows 标签', () => {
    const text = '在 macOS 上运行正常，但在服务器上偶发失败。';
    const { kept, dropped } = filterImplausibleLabels(['bug', 'windows'], text);
    expect(kept).not.toContain('windows');
    expect(dropped[0]?.reason).toContain('未提到');
  });

  it('正文提到 Windows 时保留 windows 标签', () => {
    const text = 'Windows 11 上安装后找不到可执行文件。';
    const { kept } = filterImplausibleLabels(['bug', 'windows'], text);
    expect(kept).toContain('windows');
  });

  it('win32 别名也能识别为 Windows', () => {
    const text = '在 win32 平台下路径解析失败。';
    const { kept } = filterImplausibleLabels(['bug', 'windows'], text);
    expect(kept).toContain('windows');
  });

  it('正文提到 macOS 时剔除 windows 但保留 macos', () => {
    const text = 'macOS 上一切正常，Windows 上失败。';
    const { kept } = filterImplausibleLabels(['bug', 'windows', 'macos'], text);
    expect(kept).toContain('windows');
    expect(kept).toContain('macos');
  });

  it('无明确反证时保留模型判断', () => {
    const text = '一些描述。';
    const { kept } = filterImplausibleLabels(['bug', 'help wanted'], text);
    expect(kept).toEqual(['bug', 'help wanted']);
  });

  it('空标签列表返回空', () => {
    const { kept, dropped } = filterImplausibleLabels([], '任意正文');
    expect(kept).toEqual([]);
    expect(dropped).toEqual([]);
  });

  it('类型标签永远不被剔除', () => {
    const text = '复现步骤：1. 打开 2. 崩溃。环境：Windows 11。并发场景。';
    const { kept } = filterImplausibleLabels(['bug', 'enhancement'], text);
    expect(kept).toEqual(['bug', 'enhancement']);
  });
});
