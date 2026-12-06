// GraphQL 响应解析：纯函数，可单测。
//
// 刻意把「网络」与「解析」分开：解析器只吃 JSON，不碰 fetch，
// 这样用真实快照就能测，不需要 mock 网络栈。
import {
  IssueBundleSchema,
  SearchHitSchema,
  type IssueBundle,
  type LinkedPr,
  type SearchHit,
} from './types';
import type { IssueKey } from '@shared/types';

interface GqlComment {
  author?: { login?: string } | null;
  body?: string;
  createdAt?: string;
}

interface GqlPr {
  number?: number;
  title?: string;
  state?: string;
  author?: { login?: string } | null;
}

interface GqlTimelineItem {
  source?: GqlPr | null;
}

interface GqlBlob {
  text?: string;
}

interface GqlTreeEntry {
  name?: string;
  type?: string;
}

export interface IssueBundleResponse {
  data?: {
    repository?: {
      nameWithOwner?: string;
      issue?: {
        id?: string;
        title?: string;
        body?: string;
        state?: string;
        author?: { login?: string } | null;
        labels?: { nodes?: { name?: string }[] };
        assignees?: { nodes?: { login?: string }[] };
        milestone?: { title?: string } | null;
        comments?: { nodes?: GqlComment[] };
        timelineItems?: { nodes?: GqlTimelineItem[] };
      } | null;
      codeowners?: GqlBlob | null;
      rootCodeowners?: GqlBlob | null;
      docsCodeowners?: GqlBlob | null;
      templates?: { entries?: GqlTreeEntry[] } | null;
      labels?: { nodes?: { id?: string; name?: string }[] } | null;
      milestones?: { nodes?: { id?: string; title?: string }[] } | null;
    } | null;
  };
  errors?: { message?: string }[];
}

/** GitHub GraphQL 的错误以 200 状态 + errors 数组返回，必须显式检查 */
export function extractGraphqlError(res: IssueBundleResponse): string | null {
  const first = res.errors?.[0]?.message;
  return first ? first : null;
}

export function parseIssueBundle(res: IssueBundleResponse, key: IssueKey): IssueBundle {
  const repo = res.data?.repository;
  if (!repo) throw new Error('repository not found');
  const issue = repo.issue;
  if (!issue) throw new Error(`issue #${key.number} not found`);

  const linkedPrs: LinkedPr[] = [];
  for (const item of issue.timelineItems?.nodes ?? []) {
    const src = item?.source;
    if (src && typeof src.number === 'number' && typeof src.title === 'string') {
      linkedPrs.push({
        number: src.number,
        title: src.title,
        state: src.state ?? 'UNKNOWN',
        author: src.author?.login ?? null,
      });
    }
  }

  const codeowners =
    repo.codeowners?.text ?? repo.rootCodeowners?.text ?? repo.docsCodeowners?.text ?? null;

  const templateFiles = (repo.templates?.entries ?? [])
    .filter((e) => typeof e.name === 'string')
    .map((e) => e.name as string);

  const repoLabels = (repo.labels?.nodes ?? [])
    .map((l) => l.name ?? '')
    .filter(Boolean);
  const labelIds: Record<string, string> = {};
  for (const l of repo.labels?.nodes ?? []) {
    if (l.name && l.id) labelIds[l.name] = l.id;
  }

  const openMilestones = (repo.milestones?.nodes ?? [])
    .map((m) => m.title ?? '')
    .filter(Boolean);
  const milestoneIds: Record<string, string> = {};
  for (const m of repo.milestones?.nodes ?? []) {
    if (m.title && m.id) milestoneIds[m.title] = m.id;
  }

  return IssueBundleSchema.parse({
    key,
    nodeId: issue.id ?? '',
    title: issue.title ?? '',
    body: issue.body ?? '',
    state: issue.state ?? 'UNKNOWN',
    author: issue.author?.login ?? null,
    labels: (issue.labels?.nodes ?? []).map((l) => l.name ?? '').filter(Boolean),
    assignees: (issue.assignees?.nodes ?? []).map((a) => a.login ?? '').filter(Boolean),
    milestone: issue.milestone?.title ?? null,
    comments: (issue.comments?.nodes ?? []).map((c) => ({
      author: c.author?.login ?? null,
      body: c.body ?? '',
      createdAt: c.createdAt ?? '',
    })),
    linkedPrs,
    codeowners,
    templateFiles,
    repoLabels,
    labelIds,
    openMilestones,
    milestoneIds,
  });
}

export interface SearchResponse {
  data?: {
    search?: {
      nodes?: {
        number?: number;
        title?: string;
        body?: string;
        state?: string;
      }[];
    };
  };
  errors?: { message?: string }[];
}

export function parseSearchResponse(res: SearchResponse, excludeNumber: number): SearchHit[] {
  return (res.data?.search?.nodes ?? [])
    .filter((n): n is { number: number; title: string; body?: string; state?: string } =>
      typeof n.number === 'number' && typeof n.title === 'string'
    )
    .filter((n) => n.number !== excludeNumber)
    .map((n) =>
      SearchHitSchema.parse({
        number: n.number,
        title: n.title,
        body: n.body ?? '',
        state: n.state ?? 'UNKNOWN',
      })
    );
}
