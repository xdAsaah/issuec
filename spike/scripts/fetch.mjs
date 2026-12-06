// M0 抓取：拉取目标仓库全部 issue（含正文与评论），落盘为 fixtures。
// 凭据来源：`gh auth token`，避免在脚本或环境变量里明文保存。
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DATA = join(ROOT, 'data');

const OWNER = process.env.SPIKE_OWNER || 'KKKKhazix';
const REPO = process.env.SPIKE_REPO || 'agent-autoloop';

function ghToken() {
  return execSync('gh auth token', { encoding: 'utf8' }).trim();
}

const TOKEN = ghToken();

async function api(path) {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'issuec-m0',
    },
  });
  if (!res.ok) {
    throw new Error(`${path} -> ${res.status} ${await res.text()}`);
  }
  return { data: await res.json(), headers: res.headers };
}

/** 逐页拉取 issue 列表（REST 会把 PR 也混进来，按 pull_request 字段过滤） */
async function listAllIssues() {
  const items = [];
  for (let page = 1; page <= 20; page++) {
    const { data } = await api(
      `/repos/${OWNER}/${REPO}/issues?state=all&per_page=100&page=${page}`
    );
    if (!Array.isArray(data) || data.length === 0) break;
    items.push(...data);
    if (data.length < 100) break;
  }
  return items;
}

/** 拉取单条 issue 的评论 */
async function listComments(number) {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const { data } = await api(
      `/repos/${OWNER}/${REPO}/issues/${number}/comments?per_page=100&page=${page}`
    );
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 100) break;
  }
  return out;
}

function slimIssue(i) {
  return {
    number: i.number,
    title: i.title,
    body: i.body ?? '',
    state: i.state,
    createdAt: i.created_at,
    closedAt: i.closed_at,
    author: i.user?.login ?? null,
    authorAssociation: i.author_association ?? null,
    labels: (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)),
    assignees: (i.assignees ?? []).map((a) => a.login),
    milestone: i.milestone?.title ?? null,
    commentCount: i.comments,
    htmlUrl: i.html_url,
    isPullRequest: Boolean(i.pull_request),
  };
}

function slimComment(c) {
  return {
    id: c.id,
    author: c.user?.login ?? null,
    authorAssociation: c.author_association ?? null,
    body: c.body ?? '',
    createdAt: c.created_at,
  };
}

async function main() {
  mkdirSync(DATA, { recursive: true });
  console.log(`[fetch] ${OWNER}/${REPO}`);

  const raw = await listAllIssues();
  const all = raw.map(slimIssue);
  const issues = all.filter((i) => !i.isPullRequest);
  const prs = all.filter((i) => i.isPullRequest);
  console.log(`[fetch] 原始条目 ${all.length}（issue ${issues.length} / PR ${prs.length}）`);

  writeFileSync(join(DATA, 'issues.json'), JSON.stringify(issues, null, 2), 'utf8');
  writeFileSync(
    join(DATA, 'prs.json'),
    JSON.stringify(prs.map((p) => ({ number: p.number, title: p.title, state: p.state })), null, 2),
    'utf8'
  );

  // 逐条拉评论，节流避免触发次级限流
  const comments = {};
  for (const issue of issues) {
    if (!issue.commentCount) {
      comments[issue.number] = [];
      continue;
    }
    const cs = await listComments(issue.number);
    comments[issue.number] = cs.map(slimComment);
    process.stdout.write(`\r[fetch] 评论 ${issue.number} (${cs.length})   `);
    await new Promise((r) => setTimeout(r, 120));
  }
  console.log('');
  writeFileSync(join(DATA, 'comments.json'), JSON.stringify(comments, null, 2), 'utf8');

  const meta = {
    owner: OWNER,
    repo: REPO,
    fetchedAt: new Date().toISOString(),
    issueCount: issues.length,
    prCount: prs.length,
    issuesWithComments: issues.filter((i) => i.commentCount > 0).length,
  };
  writeFileSync(join(DATA, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  console.log(`[fetch] 完成：${issues.length} issue，${meta.issuesWithComments} 条有评论`);
}

main().catch((e) => {
  console.error('[fetch] 失败:', e.message);
  process.exit(1);
});
