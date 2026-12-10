// GitHub GraphQL 查询文档（SPEC §6.2）。
//
// 一次请求拉全分诊所需上下文：issue 主体、评论、关联 PR、CODEOWNERS、issue 模板目录。
// 只声明需要的字段——这是选 GraphQL 的核心收益（见 SPEC §6.2 说明）。
export const ISSUE_BUNDLE_QUERY = /* GraphQL */ `
  query IssueBundle($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      nameWithOwner
      issue(number: $number) {
        id
        number
        title
        body
        state
        createdAt
        author {
          login
        }
        labels(first: 50) {
          nodes {
            name
          }
        }
        assignees(first: 10) {
          nodes {
            login
          }
        }
        milestone {
          title
        }
        comments(first: 50) {
          nodes {
            author {
              login
            }
            body
            createdAt
          }
        }
        timelineItems(first: 30, itemTypes: [CROSS_REFERENCED_EVENT]) {
          nodes {
            ... on CrossReferencedEvent {
              source {
                ... on PullRequest {
                  number
                  title
                  state
                  author {
                    login
                  }
                }
              }
            }
          }
        }
      }
      codeowners: object(expression: "HEAD:.github/CODEOWNERS") {
        ... on Blob {
          text
        }
      }
      rootCodeowners: object(expression: "HEAD:CODEOWNERS") {
        ... on Blob {
          text
        }
      }
      docsCodeowners: object(expression: "HEAD:docs/CODEOWNERS") {
        ... on Blob {
          text
        }
      }
      templates: object(expression: "HEAD:.github/ISSUE_TEMPLATE") {
        ... on Tree {
          entries {
            name
            type
          }
        }
      }
      labels(first: 100) {
        nodes {
          id
          name
        }
      }
      milestones(first: 20, states: [OPEN], orderBy: { field: DUE_DATE, direction: ASC }) {
        nodes {
          id
          title
        }
      }
    }
  }
`;

/** 重复候选召回（SPEC §7.1 第 2 阶段） */
export const SEARCH_ISSUES_QUERY = /* GraphQL */ `
  query SearchIssues($q: String!, $first: Int!) {
    search(query: $q, type: ISSUE, first: $first) {
      nodes {
        ... on Issue {
          number
          title
          body
          state
        }
      }
    }
  }
`;

/**
 * 仓库 open issue 列表（ADR-055 仓库概览）。
 *
 * 只取概览需要的轻量字段：编号、标题、更新时间。
 * 不在这里拉正文/评论——每条 issue 的完整上下文由后续 TRIAGE_ISSUE 各自拉，
 * 否则 100 条的正文一次塞进来会撑爆上下文与内存。
 *
 * 按 UPDATED_AT 降序：最近有动静的通常更值得先看。
 */
export const REPO_OPEN_ISSUES_QUERY = /* GraphQL */ `
  query RepoOpenIssues($owner: String!, $repo: String!, $first: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      issues(
        first: $first
        after: $after
        states: [OPEN]
        orderBy: { field: UPDATED_AT, direction: DESC }
      ) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          number
          title
          updatedAt
        }
      }
    }
  }
`;
