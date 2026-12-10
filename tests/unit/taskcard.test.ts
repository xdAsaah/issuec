// 任务卡片生成（ADR-031）。
//
// 目标：使用者点一下就把「问题 + 位置 + 要求 + 验收标准」复制给智能体。
// 关键约束：纯本地拼装，不调用模型——数据都已校验过，拼装是确定性的。
import { describe, expect, it } from 'vitest';

import {
  buildOneLiner,
  buildTaskPrompt,
  isTaskCardUseful,
  isTitleRestatement,
  isVagueReason,
} from '../../src/shared/taskcard';
import type { TriageCard } from '../../src/shared/types';

function makeCard(over: Partial<TriageCard> = {}): TriageCard {
  return {
    key: { owner: 'acme', repo: 'widget', number: 42 },
    issueTitle: 'UTF-16 截断切掉半个字符',
    type: { value: 'bug', confidence: 0.9, rationale: '正文提到 isWellFormed() 为 false' },
    quality: { gaps: [] },
    duplicates: [],
    owners: [],
    actions: [],
    evidence: [],
    isSpam: false,
    spamReason: '',
    report: {
      summary: '失败原因显示时因 UTF-16 切割导致半字符残留',
      rootCause: 'tail() 用 slice 按 UTF-16 code unit 截断，未处理代理对边界',
      locations: [
        { raw: 'worker/agents.ts:92', path: 'worker/agents.ts', line: 92, inIssueText: true, code: 'const tail = s.slice(-300);' },
        { raw: 'cli/status.ts:141', path: 'cli/status.ts', line: 141, inIssueText: true, code: null },
      ],
      severity: 'high',
      severityReason: '5 处调用点共用该逻辑，所有失败日志都会乱码',
      nextSteps: ['抽一个 safeTail() 统一处理代理对', '用 isWellFormed() 做回归断言'],
    },
    model: { provider: 'ollama', name: 'qwen2.5:7b' },
    generatedAt: Date.now(),
    promptVersion: 'v2',
    ...over,
  };
}

describe('buildTaskPrompt', () => {
  it('包含来源仓库与编号', () => {
    const t = buildTaskPrompt({ card: makeCard() });
    expect(t).toContain('acme/widget#42');
    expect(t).toContain('https://github.com/acme/widget/issues/42');
  });

  it('包含摘要、根因、位置、要求、验收标准五个部分', () => {
    const t = buildTaskPrompt({ card: makeCard() });
    expect(t).toContain('## 摘要');
    expect(t).toContain('## 推断根因');
    expect(t).toContain('## 涉及位置');
    expect(t).toContain('## 要求');
    expect(t).toContain('## 验收标准');
  });

  it('位置带行号与真实代码', () => {
    const t = buildTaskPrompt({ card: makeCard() });
    expect(t).toContain('worker/agents.ts:92');
    expect(t).toContain('const tail = s.slice(-300);');
  });

  it('无行号的位置只给路径', () => {
    const t = buildTaskPrompt({
      card: makeCard({
        report: { ...makeCard().report!, locations: [{ raw: 'a.ts', path: 'a.ts', line: null, inIssueText: true, code: null }] },
      }),
    });
    expect(t).toContain('`a.ts`');
    expect(t).not.toContain('a.ts:null');
  });

  it('bug 类型的验收标准要求补测试', () => {
    const t = buildTaskPrompt({ card: makeCard() });
    expect(t).toContain('补一个能复现的测试');
  });

  it('feature 类型的验收标准不同', () => {
    const t = buildTaskPrompt({
      card: makeCard({ type: { value: 'feature', confidence: 0.9, rationale: '' } }),
    });
    expect(t).toContain('新功能按上述要求可用');
    expect(t).not.toContain('补一个能复现的测试');
  });

  it('附上原始描述节选', () => {
    const t = buildTaskPrompt({ card: makeCard(), body: '复现步骤：1. 打开 2. 崩溃' });
    expect(t).toContain('## 原始描述（节选）');
    expect(t).toContain('复现步骤');
  });

  it('超长正文被截断', () => {
    const t = buildTaskPrompt({ card: makeCard(), body: 'x'.repeat(3000) });
    expect(t.length).toBeLessThan(3000);
  });

  it('无报告时仍能生成（退化到标题 + 类型）', () => {
    const t = buildTaskPrompt({ card: makeCard({ report: null }) });
    expect(t).toContain('UTF-16 截断切掉半个字符');
    expect(t).toContain('## 验收标准');
    expect(t).not.toContain('## 推断根因');
  });

  it('不含维护者专属信息（标签/负责人）', () => {
    const t = buildTaskPrompt({
      card: makeCard({
        actions: [{ kind: 'label', value: 'bug', confidence: 0.9, evidenceIds: ['label'] }],
        owners: [{ login: 'alice', evidenceIds: ['co'] }],
      }),
    });
    // 智能体不需要知道维护者要打什么标签
    expect(t).not.toContain('alice');
  });

  it('严重度写入类型段', () => {
    const t = buildTaskPrompt({ card: makeCard() });
    expect(t).toContain('严重度 高');
  });

  it('类型理由被带上', () => {
    const t = buildTaskPrompt({ card: makeCard() });
    expect(t).toContain('isWellFormed()');
  });
});

describe('buildOneLiner', () => {
  it('优先用报告摘要', () => {
    expect(buildOneLiner(makeCard())).toContain('UTF-16 切割');
  });

  it('垃圾内容直接提示忽略', () => {
    expect(buildOneLiner(makeCard({ isSpam: true }))).toContain('可忽略');
  });

  it('无报告时退化为类型 + 标题', () => {
    const s = buildOneLiner(makeCard({ report: null }));
    expect(s).toContain('缺陷');
    expect(s).toContain('UTF-16');
  });

  // ADR-043：实测 #42 摘要逐字照抄标题，等于把标题说第二遍
  it('摘要只是复述标题时退化为类型 + 标题', () => {
    const card = makeCard({
      issueTitle: '规则删除或改名后，队列中的 run 会永久卡住且没有提示',
      report: {
        ...makeCard().report!,
        summary: '规则删除或改名后，队列中的 run 会永久卡住且没有提示',
      },
    });
    expect(buildOneLiner(card)).toContain('缺陷');
  });

  it('摘要与标题仅标点不同也算复述', () => {
    const card = makeCard({
      issueTitle: '规则删除或改名后，队列中的 run 会永久卡住且没有提示',
      report: { ...makeCard().report!, summary: '规则删除或改名后 队列中的 run 会永久卡住且没有提示' },
    });
    expect(buildOneLiner(card)).toContain('缺陷');
  });
});

describe('isTitleRestatement', () => {
  it('完全相同 → true', () => {
    expect(isTitleRestatement('队列会永久卡住', '队列会永久卡住')).toBe(true);
  });

  it('只差标点空格 → true', () => {
    expect(isTitleRestatement('队列，会 永久卡住。', '队列会永久卡住')).toBe(true);
  });

  it('换了说法 → false', () => {
    expect(isTitleRestatement('查找失败的结果被缓存', 'worker 一直报找不到，直到重启')).toBe(false);
  });

  it('空摘要 → false（交给上层决定不显示）', () => {
    expect(isTitleRestatement('', '某标题')).toBe(false);
  });

  // ADR-044：只换连接词的复述，第一级「完全相等」判不出来
  it('实测 #233 回归：只把连接词换掉仍算复述', () => {
    const title = 'init 不校验 --command 里的程序是否存在：装好了但规则永远跑不起来';
    const summary = 'init 不校验 --command 里的程序是否存在，导致规则永远跑不起来';
    expect(isTitleRestatement(summary, title)).toBe(true);
  });

  it('实测 #269 回归：真正重写的摘要不算复述', () => {
    const title = 'worker 第一次没找到 Agent 程序后一直报「找不到」，直到重启';
    const summary = '查找失败的结果被缓存，导致后续每轮都直接报错';
    expect(isTitleRestatement(summary, title)).toBe(false);
  });

  it('实测 #42 回归：真摘要与标题重合度低，不误杀', () => {
    const title = '规则删除或改名后，队列中的 run 会永久卡住且没有提示';
    const summary = 'run 引用的规则已不存在，但队列仍按旧规则等待';
    expect(isTitleRestatement(summary, title)).toBe(false);
  });

  it('短标题不做覆盖率判断，避免误杀', () => {
    // 「修复崩溃」只有 4 字，任何提到崩溃的摘要都会高度重合
    expect(isTitleRestatement('崩溃发生在解析 JSON 时', '修复崩溃')).toBe(false);
  });
});

describe('buildTaskPrompt 摘要去重（ADR-043）', () => {
  it('摘要复述标题时不输出摘要段', () => {
    const card = makeCard({
      issueTitle: '规则删除或改名后队列永久卡住',
      report: { ...makeCard().report!, summary: '规则删除或改名后队列永久卡住' },
    });
    const t = buildTaskPrompt({ card });
    expect(t).not.toContain('## 摘要');
    expect(t).toContain('## 问题');
  });
});

describe('buildTaskPrompt 不产生悬空引用（ADR-045）', () => {
  // 实测 xdAsaah/issuec#1（other 类型、无报告）生成的任务卡里，
  // 验收标准写了「按上述要求完成」和「局限在上述位置」，
  // 但卡里既没有「要求」段也没有「位置」段——智能体拿到无从下手。
  it('没有位置段时不说「上述位置」', () => {
    const card = makeCard({
      report: { ...makeCard().report!, locations: [] },
    });
    const t = buildTaskPrompt({ card });
    expect(t).not.toContain('## 涉及位置');
    expect(t).not.toContain('上述位置');
  });

  it('没有要求段时不说「上述要求」，改为提示先确认', () => {
    const card = makeCard({
      report: { ...makeCard().report!, nextSteps: [] },
    });
    const t = buildTaskPrompt({ card });
    expect(t).not.toContain('## 要求');
    expect(t).not.toContain('上述要求');
    expect(t).toContain('先确认要做什么');
  });

  it('有位置和要求时保留原有措辞', () => {
    const t = buildTaskPrompt({ card: makeCard() });
    expect(t).toContain('上述位置');
  });
});

describe('isVagueReason（ADR-051）', () => {
  // 这组用例全部来自实测输出。提示词连改两轮（ADR-044 禁开头、ADR-050 禁句中）
  // 仍无法让 7B 模型稳定给出具体理由，因此改为展示层确定性过滤。
  it('实测 #10 回归：「影响用户体验」塞在句子中间也算空泛', () => {
    expect(isVagueReason('缺少保存提示，影响用户体验但无明确损坏')).toBe(true);
  });

  it('实测 #5 回归：「影响核心功能」这类评价性结论算空泛', () => {
    expect(isVagueReason('当前没有明确影响核心功能或用户体验，只是优化建议')).toBe(true);
  });

  it('实测 #7 回归：「影响核心功能」算空泛', () => {
    expect(isVagueReason('环境变量名错误，但不影响核心功能')).toBe(true);
  });

  it('实测 #275 回归：「仅涉及具体场景」算空泛', () => {
    expect(isVagueReason('仅涉及具体场景优化，不影响核心功能')).toBe(true);
  });

  it('空字符串算空泛', () => {
    expect(isVagueReason('')).toBe(true);
    expect(isVagueReason('   ')).toBe(true);
  });

  // 实测 #3 回归：含具体路径/函数时，即使带「需要变通办法」也不算空泛。
  // 黑名单不能凌驾于具体线索之上。
  it('含具体线索时不受黑名单短语影响', () => {
    expect(
      isVagueReason(
        'tail() 在 worker/agents.ts 和 worker/worker.ts 两处截断，导致预取模式下部分行分析失败，需要变通办法'
      )
    ).toBe(false);
  });

  it('有函数调用即可豁免黑名单', () => {
    expect(isVagueReason('findProgram() 找不到时影响用户体验')).toBe(false);
  });

  // 以下是「不能误杀」的用例。首版加了「不含英文/数字就判空泛」的第二级，
  // 回放 95 条时误杀 47 条，这条是典型代表。
  it('实测 #372 回归：全中文但信息量高 → 不空泛', () => {
    expect(
      isVagueReason('影响所有使用该模板的插件，导致发送方最后字符被截断为替换字符；无绕过办法')
    ).toBe(false);
  });

  it('实测 #208 回归：具体到后果与恢复方式 → 不空泛', () => {
    expect(
      isVagueReason('更新失败会直接导致中台离线，影响所有依赖该服务的后台规则，且用户需要手工恢复服务')
    ).toBe(false);
  });

  it('实测 #8 回归：含具体对象 → 不空泛', () => {
    expect(isVagueReason('token 和 API key 明文存储，同一机器上的其他程序可读')).toBe(false);
  });

  it('短且无空泛短语 → 不空泛（可能是诚实的「不重要」）', () => {
    expect(isVagueReason('纯建议类')).toBe(false);
  });

  // ADR-053：提示词里的类别词被模型当答案抄了回来。
  // 实测「具体界面操作后无反馈，用户无法确认操作结果」——「具体界面」不是任何界面。
  it('类别词占位不算具体内容', () => {
    expect(isVagueReason('具体界面操作后无反馈，用户无法确认操作结果')).toBe(true);
    expect(isVagueReason('具体页面操作后无反馈，有绕过办法但用户体验差')).toBe(true);
    expect(isVagueReason('相关代码逻辑存在缺陷')).toBe(true);
  });

  it('类别词的变体也能拦住（模型会自造近义说法）', () => {
    // 改完「具体界面」它写「具体页面」，所以用模式匹配而非穷举
    for (const w of ['具体页面', '某个操作', '某处功能', '相关位置', '具体模块']) {
      expect(isVagueReason(`${w}存在问题`), w).toBe(true);
    }
  });

  it('真实名词不受类别词规则影响', () => {
    // 「设置页」是具体页面名，不是类别词
    expect(isVagueReason('设置页保存后无反馈，用户无法判断操作结果')).toBe(false);
    // 「预取模式」是具体功能名
    expect(isVagueReason('预取模式下部分行卡住，需刷新页面')).toBe(false);
  });
});

describe('isTaskCardUseful（ADR-045）', () => {
  it('有根因或位置或下一步 → 可用', () => {
    expect(isTaskCardUseful(makeCard())).toBe(true);
  });

  it('other 类型 → 不可用（ADR-040 本就不给动作）', () => {
    expect(isTaskCardUseful(makeCard({ type: { value: 'other', confidence: 0.5, rationale: '' } }))).toBe(
      false
    );
  });

  it('无报告 → 不可用', () => {
    expect(isTaskCardUseful(makeCard({ report: null }))).toBe(false);
  });

  it('报告里根因、位置、下一步全空 → 不可用', () => {
    const card = makeCard({
      report: { ...makeCard().report!, rootCause: '  ', locations: [], nextSteps: [] },
    });
    expect(isTaskCardUseful(card)).toBe(false);
  });

  it('已关闭 / 进行中 / 垃圾 → 不可用', () => {
    expect(isTaskCardUseful(makeCard({ issueState: 'closed' }))).toBe(false);
    expect(isTaskCardUseful(makeCard({ inProgress: true }))).toBe(false);
    expect(isTaskCardUseful(makeCard({ isSpam: true }))).toBe(false);
  });
});
