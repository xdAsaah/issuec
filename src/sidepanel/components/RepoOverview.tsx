// 仓库概览（ADR-055）。
//
// 解决的真实需求：列表页只能看到「当前这一页」，用户想知道
// 「这个仓库现在有哪些 open issue、哪几条最要紧」时无从下手。
//
// 设计取舍：
// 1. **扫描编排放在侧边栏，不放后台**。每条 issue 复用单条 TRIAGE_ISSUE
//    （4–20s，远低于 MV3 单消息上限），中止就是停循环，SW 被终止也不会
//    丢掉整个扫描——已出的结果都在缓存里。
// 2. **逐条回填，不做整批等待**。100 条要跑一小时，必须让用户随时看到进展、
//    随时中止，而不是等一个永远不会先返回的 Promise。
// 3. **按严重度排序**。概览的价值是「先看要紧的」，按编号或时间排都达不到这个目的。
import { usableSeverityReason } from '@shared/taskcard';
import type { RepoIssueSummary, TriageCard } from '@shared/types';

const SEVERITY_LABEL: Record<'critical' | 'high' | 'medium' | 'low', string> = {
  critical: '严重',
  high: '高',
  medium: '中',
  low: '低',
};

const SEVERITY_RANK: Record<'critical' | 'high' | 'medium' | 'low', number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const TYPE_LABEL: Record<TriageCard['type']['value'], string> = {
  bug: 'Bug',
  feature: '功能建议',
  question: '提问',
  docs: '文档',
  security: '安全',
  other: '其他',
};

interface Props {
  scope: { owner: string; repo: string } | null;
  issues: RepoIssueSummary[];
  cards: Record<number, TriageCard>;
  scanning: boolean;
  progress: { done: number; total: number };
  failed: number;
  error: string | null;
  onLoad: () => void;
  onStart: () => void;
  onStop: () => void;
}

export default function RepoOverview({
  scope,
  issues,
  cards,
  scanning,
  progress,
  failed,
  error,
  onLoad,
  onStart,
  onStop,
}: Props) {
  if (!scope) {
    // 区分「还在识别」与「确实不是仓库页」：
    // 前者不该报错，否则用户刚切到 tab 就看到一句误导性的提示。
    return (
      <div className="card card-muted">
        <div className="muted">
          {error ?? '正在识别当前仓库…'}
        </div>
      </div>
    );
  }

  const analyzed = Object.keys(cards).length;
  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  // 已分析的按严重度排序置顶，未分析的按 GitHub 返回顺序跟在后面。
  // 用 map 去重：同一条 issue 可能既在 cards 里又在列表里。
  const sorted = [...issues].sort((a, b) => {
    const ca = cards[a.number];
    const cb = cards[b.number];
    if (ca?.verdict && cb?.verdict) {
      return SEVERITY_RANK[ca.verdict.severity] - SEVERITY_RANK[cb.verdict.severity];
    }
    if (ca?.verdict) return -1;
    if (cb?.verdict) return 1;
    return 0;
  });

  return (
    <>
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="label">仓库概览</div>
            <div className="title" style={{ margin: 0, fontSize: 13 }}>
              {scope.owner}/{scope.repo}
            </div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button onClick={onLoad} disabled={scanning}>
              {issues.length ? '刷新列表' : '加载 open issue'}
            </button>
            {issues.length > 0 && !scanning && (
              <button className="primary" onClick={onStart}>
                {analyzed ? '继续分析' : '开始分析'}
              </button>
            )}
            {scanning && <button onClick={onStop}>中止</button>}
          </div>
        </div>

        {issues.length > 0 && (
          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
            共 {issues.length} 条 open issue · 已分析 {analyzed} 条
            {failed > 0 && ` · ${failed} 条失败`}
          </div>
        )}

        {scanning && (
          <div style={{ marginTop: 8 }}>
            <div className="skeleton">
              <div className="skeleton-line" style={{ width: `${Math.max(pct, 3)}%` }} />
            </div>
            <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
              {progress.done}/{progress.total}（{pct}%）· 可随时中止，已完成的结果保留
            </div>
          </div>
        )}

        {error && (
          <div className="error" style={{ marginTop: 8, fontSize: 12 }}>
            {error}
          </div>
        )}
      </div>

      {sorted.length > 0 && (
        <div className="card">
          {sorted.map((item) => (
            <RepoRow key={item.number} item={item} card={cards[item.number]} scope={scope} />
          ))}
        </div>
      )}

      {!issues.length && !error && (
        <div className="card card-muted">
          <div className="muted">
            点「加载 open issue」拉取本仓库全部未关闭 issue，再点「开始分析」逐条判定。
          </div>
          <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
            只分析 open；默认上限 100 条。本地模型单条约 4–20 秒，请按需中止。
          </div>
        </div>
      )}
    </>
  );
}

function RepoRow({
  item,
  card,
  scope,
}: {
  item: RepoIssueSummary;
  card: TriageCard | undefined;
  scope: { owner: string; repo: string };
}) {
  const verdict = card?.verdict;
  // 空泛理由降级为不展示（ADR-051 / ADR-053），而不是把套话铺满列表
  const reason = verdict ? usableSeverityReason(verdict.severityReason) : null;
  const oneLiner = card?.verdict?.oneLiner || card?.report?.summary || '';

  return (
    <div className="repo-row">
      <div className="row" style={{ gap: 6, alignItems: 'center' }}>
        <a
          href={`https://github.com/${scope.owner}/${scope.repo}/issues/${item.number}`}
          target="_blank"
          rel="noreferrer"
          className="repo-row-title"
        >
          #{item.number} {item.title}
        </a>
      </div>
      <div className="row" style={{ gap: 6, marginTop: 2, flexWrap: 'wrap' }}>
        {verdict ? (
          <>
            <span className={`badge badge-severity-${verdict.severity}`}>
              {SEVERITY_LABEL[verdict.severity]}
            </span>
            <span className="badge">{TYPE_LABEL[card.type.value]}</span>
            {card?.isSpam && <span className="badge badge-low">疑似推广</span>}
          </>
        ) : card ? (
          // 卡片存在但 verdict 为 null（ADR-057 / ADR-060）：说明**已经分析过了**，
          // 只是模型调用失败或被降级。旧版这里一律显示「未分析」，
          // 用户看到「已分析 10 条」却每行「未分析」，完全无法判断到底跑没跑。
          <>
            <span className="badge">{TYPE_LABEL[card.type.value]}</span>
            <span
              className="badge badge-low"
              title={card.modelError || '模型未返回可用结论，可点「重新分析」重试'}
            >
              判定不完整
            </span>
          </>
        ) : (
          <span className="muted" style={{ fontSize: 11 }}>
            未分析
          </span>
        )}
      </div>
      {/* 失败原因（ADR-060）：一行足够，别让用户只看到「判定不完整」却不知为何 */}
      {!verdict && card?.modelError && (
        <div className="error" style={{ fontSize: 11, marginTop: 2 }}>
          {card.modelError}
        </div>
      )}
      {reason && (
        <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>
          {reason}
        </div>
      )}
      {oneLiner && (
        <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>
          {oneLiner}
        </div>
      )}
    </div>
  );
}
