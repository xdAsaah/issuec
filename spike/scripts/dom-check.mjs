// M0-4 DOM 解析验证：回答 H3（issue 页能否稳定解析出分诊所需字段）。
// 用真实抓取的页面 HTML 检查选择器，并统计每个字段的解析成功率。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DATA = join(ROOT, 'data');
const HTML_PATH = join(DATA, 'issue-page.html');

if (!existsSync(HTML_PATH)) {
  console.error('[dom] 缺少 issue-page.html，先抓取页面');
  process.exit(1);
}

const html = readFileSync(HTML_PATH, 'utf8');

/**
 * 检查项：每项给出「主选择器」与「备选选择器」，任一命中即算成功。
 * 只做字符串级验证，不引 DOM 库——M0 只需判断这些锚点是否存在。
 */
const checks = [
  {
    field: 'issueTitle',
    primary: 'data-testid="issue-title"',
    fallback: ['<h1', 'js-issue-title'],
    note: '标题',
  },
  {
    field: 'issueBody',
    primary: 'data-testid="issue-body"',
    fallback: ['comment-body', 'markdown-body'],
    note: '正文容器',
  },
  {
    field: 'labels',
    primary: 'data-testid="issue-labels"',
    fallback: ['IssueLabel', 'labels'],
    note: '标签',
  },
  {
    field: 'commentCount',
    primary: 'data-testid="issue-viewer-comments-container"',
    fallback: ['comments'],
    note: '评论容器',
  },
  {
    field: 'author',
    primary: 'data-testid="issue-body-header-author"',
    fallback: ['author'],
    note: '作者',
  },
  {
    field: 'stateBadge',
    primary: 'data-testid="header-state"',
    fallback: ['State State--'],
    note: '状态徽标',
  },
  {
    field: 'assignee',
    primary: 'data-testid="sidebar-assignees-section"',
    fallback: ['discussion-sidebar'],
    note: '指派人（右侧栏）',
  },
  {
    field: 'milestone',
    primary: 'data-testid="sidebar-milestones-section"',
    fallback: ['milestone'],
    note: '里程碑',
  },
  {
    field: 'timeline',
    primary: 'data-testid="issue-timeline-container"',
    fallback: ['timeline'],
    note: '时间线（关联 PR 来源）',
  },
];

function present(haystack, needle) {
  return haystack.includes(needle);
}

const results = checks.map((c) => {
  const primaryHit = present(html, c.primary);
  const fallbackHit = c.fallback.find((f) => present(html, f)) || null;
  return {
    field: c.field,
    note: c.note,
    primary: c.primary,
    primaryHit,
    fallbackHit,
    ok: primaryHit || Boolean(fallbackHit),
    stability: primaryHit ? 'stable' : fallbackHit ? 'fallback-only' : 'missing',
  };
});

// React 前端标记：判断当前是经典页还是新版 issue 视图
const signals = {
  hasReactRoot: html.includes('react-app') || html.includes('react-partial'),
  hasDataTestId: (html.match(/data-testid=/g) || []).length,
  hasEmbeddedJson: html.includes('embeddedData') || html.includes('application/json'),
  htmlSizeKb: Math.round(html.length / 1024),
};

const okCount = results.filter((r) => r.ok).length;
const primaryCount = results.filter((r) => r.primaryHit).length;

// ---------- 列表页检查 ----------
const LIST_PATH = join(DATA, 'list-page.html');
let listReport = null;
if (existsSync(LIST_PATH)) {
  const listHtml = readFileSync(LIST_PATH, 'utf8');
  const listChecks = [
    { field: 'listContainer', primary: 'data-listview-component="items-list"', note: '行列表容器' },
    { field: 'rowItem', primary: 'data-listview-item-title-container', note: '单行容器' },
    { field: 'titleLink', primary: 'data-testid="issue-listitem-title-link"', note: '标题链接（含 issue 号）' },
    { field: 'listSurface', primary: 'data-testid="issues-list-surface"', note: '列表外壳' },
    { field: 'reactRoot', primary: 'react-app', note: 'React 根（MutationObserver 观察点）' },
  ];
  const listResults = listChecks.map((c) => ({
    field: c.field,
    note: c.note,
    primary: c.primary,
    primaryHit: listHtml.includes(c.primary),
    ok: listHtml.includes(c.primary),
  }));
  const rowCount = (listHtml.match(/data-listview-item-title-container/g) || []).length;
  const okList = listResults.filter((r) => r.ok).length;
  listReport = {
    page: 'https://github.com/KKKKhazix/agent-autoloop/issues?q=is%3Aissue',
    checks: listResults,
    rowCountInHtml: rowCount,
    summary: { total: listResults.length, ok: okList, passRate: +(okList / listResults.length).toFixed(2) },
  };
}

const report = {
  page: 'https://github.com/KKKKhazix/agent-autoloop/issues/463',
  checkedAt: new Date().toISOString(),
  signals,
  checks: results,
  summary: {
    total: results.length,
    ok: okCount,
    primaryHit: primaryCount,
    passRate: +(okCount / results.length).toFixed(2),
    primaryRate: +(primaryCount / results.length).toFixed(2),
  },
  listPage: listReport,
};

writeFileSync(join(DATA, 'dom-check-result.json'), JSON.stringify(report, null, 2), 'utf8');

console.log(`页面大小 ${signals.htmlSizeKb}KB，data-testid 数量 ${signals.hasDataTestId}`);
for (const r of results) {
  const mark = r.primaryHit ? 'OK  ' : r.fallbackHit ? 'WARN' : 'FAIL';
  console.log(`${mark} ${r.field.padEnd(14)} primary=${r.primaryHit} fallback=${r.fallbackHit ?? '-'}`);
}
console.log(`\n解析成功率 ${report.summary.passRate}（主选择器命中率 ${report.summary.primaryRate}）`);

if (listReport) {
  console.log(`\n--- 列表页 ---（HTML 内行数 ${listReport.rowCountInHtml}）`);
  for (const r of listReport.checks) {
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.field.padEnd(14)} ${r.primary}`);
  }
  console.log(`列表页成功率 ${listReport.summary.passRate}`);
}

const pass = okCount === results.length && (!listReport || listReport.summary.ok === listReport.summary.total);
console.log(`\nH3 门禁（详情页 + 列表页全部可解析）: ${pass ? 'PASS' : 'FAIL'}`);
