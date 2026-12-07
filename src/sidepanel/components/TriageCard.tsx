// 决策卡：六区块（SPEC §6.1 FR-01）。
//
// 展示原则：无证据的动作不展示（与 sanitizeTriageCard 形成双重保障）；
// 低置信建议降级为「仅供参考」，弱化视觉权重。
import { HIGH_CONFIDENCE, LOW_CONFIDENCE } from '@shared/constants';
import type { TriageCard } from '@shared/types';

const TYPE_LABEL: Record<TriageCard['type']['value'], string> = {
  bug: 'Bug',
  feature: '功能建议',
  question: '提问',
  docs: '文档',
  security: '安全',
  other: '其他',
};

const STAGE_LABEL: Record<string, string> = {
  fetching: '拉取 issue',
  evidence: '收集证据',
  model: '模型判定',
};

const ACTION_LABEL: Record<string, string> = {
  label: '标签',
  assignee: '指派',
  milestone: '里程碑',
};

interface Props {
  card: TriageCard;
  stage: string | null;
  /** 只读模式下隐藏所有执行入口（ADR-019 护栏 1） */
  readOnly: boolean;
  onExecute: (action: TriageCard['actions'][number]) => void;
  /** 否决一条建议，用于后续降权（T3.4） */
  onDismiss: (kind: TriageCard['actions'][number]['kind'], value: string) => void;
  /** 批量执行全部高置信动作（T3.5） */
  onExecuteAll: () => void;
  /** 本次分诊耗时，用于展示「本地模型 · 4.2s」（T3.8） */
  elapsedMs?: number | null;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card">
      <div className="label">{title}</div>
      {children}
    </div>
  );
}

export default function TriageCardView({
  card,
  stage,
  readOnly,
  onExecute,
  onDismiss,
  onExecuteAll,
  elapsedMs,
}: Props) {
  const lowConfidence = card.type.confidence < LOW_CONFIDENCE;
  /** 证据 id → snippet，供建议旁内联展示来源（T3.6） */
  const snippetById = new Map(card.evidence.map((e) => [e.id, e.snippet ?? e.label]));
  /** 高置信动作数，决定是否显示「全部执行」入口（T3.5） */
  const highConfidenceCount = card.actions.filter(
    (a) => a.confidence >= HIGH_CONFIDENCE
  ).length;

  return (
    <>
      <div className="card">
        <h2 className="title">{card.issueTitle}</h2>
        <div className="label">类型判定</div>
        <div className="row">
          <span className="badge">{TYPE_LABEL[card.type.value]}</span>
          <span className="muted">置信度 {Math.round(card.type.confidence * 100)}%</span>
        </div>
        {lowConfidence && (
          <div style={{ marginTop: 6 }}>
            <span className="badge badge-low">低置信 · 仅供参考</span>
          </div>
        )}
        {stage && (
          <div className="steps" style={{ marginTop: 8 }}>
            {(['fetching', 'evidence', 'model'] as const).map((s) => (
              <span key={s} className={s === stage ? 'active' : ''}>
                {STAGE_LABEL[s]}
                {s !== 'model' ? ' ›' : ''}
              </span>
            ))}
          </div>
        )}
      </div>

      <Section title="信息完整度">
        <div className="row">
          <span className="muted">0–100</span>
          <span className="score">{card.quality.score}</span>
        </div>
        {card.quality.gaps.length === 0 ? (
          <div className="muted">未发现明显缺失</div>
        ) : (
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {card.quality.gaps.map((g) => (
              <li key={g.field} className={g.severity === 'blocking' ? 'error' : 'muted'}>
                {g.field}
                {g.severity === 'blocking' ? '（阻塞）' : ''}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {card.duplicates.length > 0 && (
        <Section title={`可能重复（${card.duplicates.length}）`}>
          {card.duplicates.map((d) => (
            <div key={d.number} style={{ marginBottom: 8 }}>
              <a
                href={`https://github.com/${card.key.owner}/${card.key.repo}/issues/${d.number}`}
                target="_blank"
                rel="noreferrer"
                style={{ color: 'inherit', fontWeight: 500 }}
              >
                #{d.number} {d.title}
              </a>
              <div className="muted" style={{ fontSize: 12 }}>
                {Math.round(d.similarity * 100)}% · {d.reason}
              </div>
            </div>
          ))}
        </Section>
      )}

      {card.owners.length > 0 && (
        <Section title="建议负责人">
          {card.owners.map((o) => (
            <div key={o.login} className="row" style={{ marginBottom: 4 }}>
              <span>@{o.login}</span>
              {o.module && <span className="muted">{o.module}</span>}
            </div>
          ))}
        </Section>
      )}

      <Section title="建议动作">
        {card.actions.length === 0 ? (
          <div className="muted">
            {card.type.value === 'other'
              ? '类型无法归类，不给出动作建议'
              : '无足够证据的动作建议'}
          </div>
        ) : (
          card.actions.map((a) => {
            // 低置信动作不给执行入口（T3.2）：
            // 允许执行等于把「不确定」当成「可执行」，一旦用户点了就产生真实副作用。
            const isLow = a.confidence < LOW_CONFIDENCE;
            const snippet = a.evidenceIds.map((id) => snippetById.get(id)).find(Boolean);
            return (
              <div key={`${a.kind}-${a.value}`} style={{ marginBottom: 8 }}>
                <div className="row">
                  <span>
                    <span className="muted">{ACTION_LABEL[a.kind]} </span>
                    {a.value}
                  </span>
                  <span className="row" style={{ gap: 6 }}>
                    <span className={isLow ? 'badge badge-low' : 'muted'}>
                      {isLow ? '仅供参考' : `${Math.round(a.confidence * 100)}%`}
                    </span>
                    {!readOnly && !isLow && (
                      <button style={{ padding: '2px 8px' }} onClick={() => onExecute(a)}>
                        执行
                      </button>
                    )}
                    <button
                      className="btn-dismiss"
                      title="我不认同这条建议"
                      onClick={() => onDismiss(a.kind, a.value)}
                    >
                      否决
                    </button>
                  </span>
                </div>
                {snippet && (
                  <div className="action-snippet" title={snippet}>
                    {snippet.length > 90 ? `${snippet.slice(0, 90)}…` : snippet}
                  </div>
                )}
              </div>
            );
          })
        )}
        {readOnly && card.actions.length > 0 && (
          <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
            当前为只读模式，关闭后可执行
          </div>
        )}
        {!readOnly && highConfidenceCount >= 2 && (
          <div className="row" style={{ marginTop: 8 }}>
            <button className="primary" style={{ padding: '2px 10px' }} onClick={onExecuteAll}>
              全部执行（{highConfidenceCount} 项高置信）
            </button>
            <span className="muted" style={{ fontSize: 11 }}>
              仍会逐条确认
            </span>
          </div>
        )}
      </Section>

      <Section title={`证据（${card.evidence.length}）`}>
        <div className="evidence">
          {card.evidence.map((e) => (
            <a key={e.id} href={e.url} target="_blank" rel="noreferrer" title={e.snippet ?? e.label}>
              {e.label}
            </a>
          ))}
        </div>
      </Section>

      <div className="muted" style={{ fontSize: 11 }}>
        由 {card.model.name} 生成 · {new Date(card.generatedAt).toLocaleTimeString()}
        {typeof elapsedMs === 'number' && elapsedMs > 0 && ` · ${(elapsedMs / 1000).toFixed(1)}s`}
      </div>
      <div className="privacy-note">
        {card.model.provider === 'ollama'
          ? '本地模型运行，issue 内容不会离开本机'
          : '通过你配置的 API 端点调用，不经过任何第三方服务器'}
      </div>
    </>
  );
}
