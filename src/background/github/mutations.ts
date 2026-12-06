// GitHub 写操作（ADR-019）。
//
// 所有 mutation 都走 GraphQL，且必须传 node id 而非名字。
// 关键约束：每个写操作都配一个反向操作，用于撤销。

export const ADD_LABELS_MUTATION = /* GraphQL */ `
  mutation AddLabels($issueId: ID!, $labelIds: [ID!]!) {
    addLabelsToLabelable(input: { labelableId: $issueId, labelIds: $labelIds }) {
      clientMutationId
    }
  }
`;

export const REMOVE_LABELS_MUTATION = /* GraphQL */ `
  mutation RemoveLabels($issueId: ID!, $labelIds: [ID!]!) {
    removeLabelsFromLabelable(input: { labelableId: $issueId, labelIds: $labelIds }) {
      clientMutationId
    }
  }
`;

export const ADD_ASSIGNEES_MUTATION = /* GraphQL */ `
  mutation AddAssignees($issueId: ID!, $assigneeIds: [ID!]!) {
    addAssigneesToAssignable(input: { assignableId: $issueId, assigneeIds: $assigneeIds }) {
      clientMutationId
    }
  }
`;

export const REMOVE_ASSIGNEES_MUTATION = /* GraphQL */ `
  mutation RemoveAssignees($issueId: ID!, $assigneeIds: [ID!]!) {
    removeAssigneesFromAssignable(input: { assignableId: $issueId, assigneeIds: $assigneeIds }) {
      clientMutationId
    }
  }
`;

export const SET_MILESTONE_MUTATION = /* GraphQL */ `
  mutation SetMilestone($issueId: ID!, $milestoneId: ID) {
    updateIssue(input: { id: $issueId, milestoneId: $milestoneId }) {
      clientMutationId
    }
  }
`;

/** 用户名 → node id。指派需要用户 node id，而候选里只有 login */
export const USER_ID_QUERY = /* GraphQL */ `
  query UserId($login: String!) {
    user(login: $login) {
      id
    }
  }
`;
