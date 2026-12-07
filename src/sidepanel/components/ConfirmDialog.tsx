// 写操作确认弹窗（ADR-019 护栏）。
//
// 设计原则：必须让用户清楚看到「将对哪个 issue 做什么」，
// 而不是一个模糊的「确定吗？」。写操作的确认要具体到可核对。
import type { IssueKey, SuggestedAction } from '@shared/types';

const ACTION_LABEL: Record<SuggestedAction['kind'], string> = {
  label: '添加标签',
  assignee: '指派给',
  milestone: '设置里程碑',
};

interface Props {
  issueKey: IssueKey;
  action: SuggestedAction;
  onConfirm: () => void;
  onCancel: () => void;
  busy: boolean;
  /** 批量执行时剩余待确认数量（T3.5）；0 表示单条执行 */
  remaining?: number;
  /** 本批已完成数量 */
  done?: number;
}

export default function ConfirmDialog({
  issueKey,
  action,
  onConfirm,
  onCancel,
  busy,
  remaining = 0,
  done = 0,
}: Props) {
  const isBatch = remaining > 0 || done > 0;

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="确认写操作">
      <div className="dialog">
        <h2 className="title">{isBatch ? `批量执行 · 第 ${done + 1} 项` : '确认操作'}</h2>

        <div className="dialog-body">
          <div>
            <span className="muted">仓库 </span>
            {issueKey.owner}/{issueKey.repo}
          </div>
          <div>
            <span className="muted">Issue </span>#{issueKey.number}
          </div>
          <div style={{ marginTop: 8 }}>
            <span className="muted">{ACTION_LABEL[action.kind]} </span>
            <strong>{action.value}</strong>
          </div>
        </div>

        {isBatch && (
          <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
            本批还剩 {remaining} 项待确认，取消将终止剩余操作。
          </div>
        )}

        <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
          执行后 5 分钟内可撤销。
        </div>

        <div className="dialog-actions">
          <button onClick={onCancel} disabled={busy}>
            {isBatch ? '中止批量' : '取消'}
          </button>
          <button className="primary" onClick={onConfirm} disabled={busy}>
            {busy ? '执行中…' : isBatch ? '确认并继续' : '确认执行'}
          </button>
        </div>
      </div>
    </div>
  );
}
