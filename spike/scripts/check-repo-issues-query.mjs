// 验证 ADR-055 新增的 REPO_OPEN_ISSUES_QUERY 在真实 GitHub 上可用。
//
// 为什么必须真跑：GraphQL 字段名/参数写错，单测（喂构造 JSON）发现不了——
// 这正是 ADR-022 的教训（指标达标但线上功能是死的）。
import { execSync } from 'node:child_process';

const token = execSync('gh auth token', { encoding: 'utf8' }).trim();

const QUERY = `
  query RepoOpenIssues($owner: String!, $repo: String!, $first: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      issues(
        first: $first
        after: $after
        states: [OPEN]
        orderBy: { field: UPDATED_AT, direction: DESC }
      ) {
        pageInfo { hasNextPage endCursor }
        nodes { number title updatedAt }
      }
    }
  }
`;

async function run(owner, repo) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'issuec-adr055-check',
    },
    body: JSON.stringify({
      query: QUERY,
      variables: { owner, repo, first: 5, after: null },
    }),
  });

  const json = await res.json();
  if (json.errors) {
    console.log(`❌ ${owner}/${repo} GraphQL 错误:`);
    console.log(JSON.stringify(json.errors, null, 2));
    return false;
  }

  const conn = json.data?.repository?.issues;
  if (!conn) {
    console.log(`❌ ${owner}/${repo} 无 issues 连接`);
    return false;
  }

  console.log(`✅ ${owner}/${repo}`);
  console.log(`   hasNextPage=${conn.pageInfo.hasNextPage} endCursor=${conn.pageInfo.endCursor}`);
  console.log(`   返回 ${conn.nodes.length} 条：`);
  for (const n of conn.nodes) {
    console.log(`   #${n.number} ${n.title.slice(0, 50)} (${n.updatedAt})`);
  }

  // 验证分页：用 endCursor 再拉一页
  if (conn.pageInfo.hasNextPage && conn.pageInfo.endCursor) {
    const res2 = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'issuec-adr055-check',
      },
      body: JSON.stringify({
        query: QUERY,
        variables: { owner, repo, first: 5, after: conn.pageInfo.endCursor },
      }),
    });
    const json2 = await res2.json();
    const conn2 = json2.data?.repository?.issues;
    if (json2.errors || !conn2) {
      console.log(`   ❌ 第二页失败: ${JSON.stringify(json2.errors)}`);
      return false;
    }
    const firstPageNums = new Set(conn.nodes.map((n) => n.number));
    const overlap = conn2.nodes.filter((n) => firstPageNums.has(n.number));
    console.log(`   ✅ 第二页 ${conn2.nodes.length} 条，与第一页重叠 ${overlap.length} 条`);
    return overlap.length === 0;
  }
  return true;
}

const targets = [
  ['xdAsaah', 'issuec'],
  ['KKKKhazix', 'agent-autoloop'],
];

let ok = true;
for (const [owner, repo] of targets) {
  ok = (await run(owner, repo)) && ok;
  console.log('');
}

console.log(ok ? '=== 全部通过 ===' : '=== 存在失败 ===');
process.exit(ok ? 0 : 1);
