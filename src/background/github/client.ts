// GitHub GraphQL 客户端：鉴权、限流、错误映射（SPEC §6.2）。
//
// 只跑在 background（ADR-003）。token 绝不离开本模块的调用栈，
// 不写日志、不进消息应答。
import { ERROR_CODES, type ErrorCode } from '@shared/constants';
import type { IssueKey } from '@shared/types';

import { ISSUE_BUNDLE_QUERY, REPO_OPEN_ISSUES_QUERY, SEARCH_ISSUES_QUERY } from './queries';
import {
  ADD_ASSIGNEES_MUTATION,
  ADD_LABELS_MUTATION,
  REMOVE_ASSIGNEES_MUTATION,
  REMOVE_LABELS_MUTATION,
  SET_MILESTONE_MUTATION,
  USER_ID_QUERY,
} from './mutations';
import {
  classifyHttpFailure,
  classifyNetworkError,
  shouldRetryOnce,
} from './errors';
import {
  extractGraphqlError,
  parseIssueBundle,
  parseRepoOpenIssues,
  parseSearchResponse,
  type IssueBundleResponse,
  type RepoOpenIssuesPage,
  type RepoOpenIssuesResponse,
  type SearchResponse,
} from './parsers';
import type { IssueBundle, SearchHit } from './types';

const ENDPOINT = 'https://api.github.com/graphql';

/** 统一错误类型：携带契约里的错误码，便于 background 转成 ERROR 应答 */
export class GithubError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'GithubError';
  }
}

interface RequestOptions {
  token: string;
  signal?: AbortSignal;
}

async function graphql<T>(
  query: string,
  variables: Record<string, unknown>,
  { token, signal }: RequestOptions
): Promise<T> {
  const json = await graphqlWithRetry<T>(query, variables, { token, ...(signal ? { signal } : {}) });
  const gqlError = extractGraphqlError(json as unknown as IssueBundleResponse);
  if (gqlError) {
    throw new GithubError(ERROR_CODES.PARSE_FAILED, gqlError);
  }
  return json;
}

/**
 * 发请求并按错误分类处理（ADR-016 / ADR-017）。
 *
 * 次限流且等待 ≤ 2s 时静默重试一次；主限流不重试——那通常要等几十分钟，
 * 反复撞击只会让配额更糟。
 */
async function graphqlWithRetry<T>(
  query: string,
  variables: Record<string, unknown>,
  { token, signal }: RequestOptions
): Promise<T> {
  const attempt = async (): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/vnd.github+json',
        },
        body: JSON.stringify({ query, variables }),
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      // 断网 / DNS 失败 / 连接被拒：归类为网络错误而非解析失败
      const failure = classifyNetworkError(e);
      throw new GithubError(failure.code as ErrorCode, failure.message);
    }

    if (res.ok) return (await res.json()) as T;

    const failure = classifyHttpFailure({
      status: res.status,
      headers: readHeaders(res),
    });
    if (shouldRetryOnce(failure)) {
      await sleep(failure.retryAfterMs);
      throw RETRY_SENTINEL;
    }
    throw new GithubError(failure.code as ErrorCode, failure.message);
  };

  try {
    return await attempt();
  } catch (e) {
    if (e === RETRY_SENTINEL) return attempt();
    throw e;
  }
}

const RETRY_SENTINEL = Symbol('retry-once');

function readHeaders(res: Response): Record<string, string | undefined> {
  return {
    'x-ratelimit-remaining': res.headers.get('x-ratelimit-remaining') ?? undefined,
    'x-ratelimit-reset': res.headers.get('x-ratelimit-reset') ?? undefined,
    'retry-after': res.headers.get('retry-after') ?? undefined,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 拉取单条 issue 的全部上下文 */
export async function fetchIssueBundle(key: IssueKey, opts: RequestOptions): Promise<IssueBundle> {
  const raw = await graphql<IssueBundleResponse>(
    ISSUE_BUNDLE_QUERY,
    { owner: key.owner, repo: key.repo, number: key.number },
    opts
  );
  return parseIssueBundle(raw, key);
}

/** 按关键词召回重复候选（SPEC §7.1 第 2 阶段） */
export async function searchSimilarIssues(
  key: IssueKey,
  query: string,
  opts: RequestOptions
): Promise<SearchHit[]> {
  const q = `repo:${key.owner}/${key.repo} is:issue ${query}`.trim();
  const raw = await graphql<SearchResponse>(SEARCH_ISSUES_QUERY, { q, first: 20 }, opts);
  return parseSearchResponse(raw, key.number);
}

/**
 * 拉一页仓库 open issue（ADR-055 仓库概览）。
 *
 * 与 fetchIssueBundle 的区别：这里只拿编号/标题/更新时间，不带正文。
 * 概览要一次列出几十上百条，正文由后续逐条 TRIAGE_ISSUE 各自去拉。
 */
export async function fetchRepoOpenIssues(
  owner: string,
  repo: string,
  opts: RequestOptions & { after?: string | null; pageSize?: number }
): Promise<RepoOpenIssuesPage> {
  const raw = await graphql<RepoOpenIssuesResponse>(
    REPO_OPEN_ISSUES_QUERY,
    {
      owner,
      repo,
      first: opts.pageSize ?? 50,
      after: opts.after ?? null,
    },
    { token: opts.token, ...(opts.signal ? { signal: opts.signal } : {}) }
  );
  return parseRepoOpenIssues(raw);
}

/**
 * 取仓库文件内容（ADR-027 闸③）。
 *
 * 用 contents API 的 raw 媒体类型，而不是 raw.githubusercontent.com：
 * 后者不在 host_permissions 里，引入它等于为一个增强功能多要一项站点权限。
 * contents API 已经在 api.github.com 权限范围内。
 *
 * 返回 null 表示「取不到」而非抛错——文件可能已被删除、改名、
 * 是二进制文件，或路径本身就是模型写错的。这些都不应让整份报告作废。
 */
export async function fetchFileContent(
  key: IssueKey,
  path: string,
  opts: RequestOptions
): Promise<string | null> {
  const encoded = path
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url = `https://api.github.com/repos/${key.owner}/${key.repo}/contents/${encoded}`;

  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${opts.token}`,
        Accept: 'application/vnd.github.raw',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (e) {
    const failure = classifyNetworkError(e);
    throw new GithubError(failure.code as ErrorCode, failure.message);
  }

  // 401 是致命的：token 有问题，继续取其他文件只会全错
  if (res.status === 401) {
    throw new GithubError(ERROR_CODES.AUTH_REQUIRED, 'GitHub token 无效或已过期，请重新连接');
  }
  // 其余非 200（404 / 403 / 422）都视为「这个文件取不到」，不阻断流程
  if (!res.ok) return null;

  const text = await res.text();
  // 简单防二进制：出现 NUL 字节就当作不可展示
  if (text.includes('\u0000')) return null;
  // 超大文件截断，避免把几 MB 的文件塞进内存
  return text.length > 200_000 ? text.slice(0, 200_000) : text;
}

// ---------- 写操作（ADR-019） ----------

/**
 * GraphQL mutation 执行。
 *
 * 与查询的区别：mutation 的权限错误以 errors 数组返回（HTTP 200），
 * 需识别出 FORBIDDEN 而非笼统的 PARSE_FAILED，否则用户不知道是权限问题。
 */
async function mutate<T>(
  mutation: string,
  variables: Record<string, unknown>,
  opts: RequestOptions
): Promise<T> {
  const raw = await graphqlRaw<T>(mutation, variables, opts);

  const err = raw.errors?.[0];
  if (err) {
    const msg = err.message ?? '写操作失败';
    // GitHub 对无权限的 mutation 返回 FORBIDDEN 或 "Resource not accessible"
    if (/forbidden|not accessible|permission/i.test(msg) || err.type === 'FORBIDDEN') {
      throw new GithubError(ERROR_CODES.FORBIDDEN, '没有该仓库的写权限');
    }
    throw new GithubError(ERROR_CODES.PARSE_FAILED, msg);
  }
  return raw.data as T;
}

/** 底层请求：不做 GraphQL errors 检查，交由调用方决定如何处理 */
async function graphqlRaw<T>(
  query: string,
  variables: Record<string, unknown>,
  { token, signal }: RequestOptions
): Promise<{ data?: T; errors?: { message?: string; type?: string }[] }> {
  let res: Response;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github+json',
      },
      body: JSON.stringify({ query, variables }),
      ...(signal ? { signal } : {}),
    });
  } catch (e) {
    const failure = classifyNetworkError(e);
    throw new GithubError(failure.code as ErrorCode, failure.message);
  }

  if (!res.ok) {
    const failure = classifyHttpFailure({ status: res.status, headers: readHeaders(res) });
    throw new GithubError(failure.code as ErrorCode, failure.message);
  }
  return (await res.json()) as { data?: T; errors?: { message?: string; type?: string }[] };
}

export async function addLabelsToIssue(
  issueId: string,
  labelIds: string[],
  opts: RequestOptions
): Promise<void> {
  await mutate(ADD_LABELS_MUTATION, { issueId, labelIds }, opts);
}

export async function removeLabelsFromIssue(
  issueId: string,
  labelIds: string[],
  opts: RequestOptions
): Promise<void> {
  await mutate(REMOVE_LABELS_MUTATION, { issueId, labelIds }, opts);
}

export async function addAssigneesToIssue(
  issueId: string,
  assigneeIds: string[],
  opts: RequestOptions
): Promise<void> {
  await mutate(ADD_ASSIGNEES_MUTATION, { issueId, assigneeIds }, opts);
}

export async function removeAssigneesFromIssue(
  issueId: string,
  assigneeIds: string[],
  opts: RequestOptions
): Promise<void> {
  await mutate(REMOVE_ASSIGNEES_MUTATION, { issueId, assigneeIds }, opts);
}

export async function setIssueMilestone(
  issueId: string,
  milestoneId: string | null,
  opts: RequestOptions
): Promise<void> {
  await mutate(SET_MILESTONE_MUTATION, { issueId, milestoneId }, opts);
}

/** login → node id；指派需要 id 而候选只有 login */
export async function fetchUserId(login: string, opts: RequestOptions): Promise<string> {
  const raw = await graphqlRaw<{ user?: { id?: string } }>(USER_ID_QUERY, { login }, opts);
  const id = raw.data?.user?.id;
  if (!id) throw new GithubError(ERROR_CODES.PARSE_FAILED, `找不到用户 ${login}`);
  return id;
}
