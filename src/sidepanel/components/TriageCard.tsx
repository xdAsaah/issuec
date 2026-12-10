// 决策卡：六区块（SPEC §6.1 FR-01）。
//
// 展示原则：无证据的动作不展示（与 sanitizeTriageCard 形成双重保障）；
// 低置信建议降级为「仅供参考」，弱化视觉权重。
import { HIGH_CONFIDENCE, LOW_CONFIDENCE } from '@shared/constants';
import { isLocalProvider } from '@shared/providers';
import { buildTaskPrompt, isTaskCardUseful, isTitleRestatement, usableSeverityReason } from '@shared/taskcard';
import type { TriageCard } from '@shared/types';
import { useState } from 'react';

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

const SEVERITY_LABEL: Record<'critical' | 'high' | 'medium' | 'low', string> = {
  critical: '严重',
  high: '高',
  medium: '中',
  low: '低',
};

const SEVERITY_CLASS: Record<'critical' | 'high' | 'medium' | 'low', string> = {
  critical: 'badge-severity-critical',
  high: 'badge-severity-high',
  medium: 'badge-severity-medium',
  low: 'badge-severity-low',
};

/**
 * 严重度理由空泛时的降级说明（ADR-051）。
 *
 * 与 content/signals.ts 的 SEVERITY_FALLBACK 保持一致——两处都面向用户，
 * 措辞不一致会让人以为列表页和详情页在说两件事。
 */
const SEVERITY_FALLBACK: Record<'critical' | 'high' | 'medium' | 'low', string> = {
  critical: '数据丢失 / 安全 / 崩溃级别，建议优先处理',
  high: '核心功能受影响，建议尽快处理',
  medium: '局部功能异常，有绕过办法',
  low: '体验或文档层面，不急',
};

/**
 * 报告区（ADR-027）。
 *
 * 三层可信度必须视觉可分，否则用户会把推断当事实：
 * - 摘要/根因/下一步 → 标「推断」
 * - 位置 → 标「已核实」，并展示取回的真实代码
 */
function ReportView({
  report,
  typeValue,
  typeRationale,
  issueTitle,
}: {
  report: NonNullable<TriageCard['report']>;
  typeValue: TriageCard['type']['value'];
  typeRationale: string;
  issueTitle: string;
}) {
  // 摘要与标题重复时不再显示（ADR-043）：上面已经有标题，重复等于噪音
  const showSummary = report.summary && !isTitleRestatement(report.summary, issueTitle);
  return (
    <>
      <div className="card report-card">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span className="label">分诊报告</span>
          <span className={`badge ${SEVERITY_CLASS[report.severity]}`}>
            严重度 {SEVERITY_LABEL[report.severity]}
          </span>
        </div>

        {showSummary && (
          <div style={{ marginTop: 8 }}>
            <div className="report-summary">{report.summary}</div>
          </div>
        )}
        {/* 类型理由：此前只存在数据里，UI 从不展示（ADR-030）。
            用户想知道「为什么判成 bug」，这是模型已经写好的答案，不展示等于白算。 */}
        {typeRationale && (
          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
            判为「{TYPE_LABEL[typeValue]}」的理由：{typeRationale}
          </div>
        )}

        <div style={{ marginTop: 10 }}>
          <div className="report-field-title">
            根因推断 <span className="inferred-tag">模型推断</span>
          </div>
          <div className="report-body">{report.rootCause}</div>
        </div>

        {/* 空泛理由降级为按档位的默认说明（ADR-051）：提示词连改两轮仍复现
            「影响用户体验」，改在展示层确定性兜底。不直接隐藏是因为部分理由
            虽套话但含「不严重」这个判断，直接抹掉会丢信息。 */}
        <div style={{ marginTop: 6 }}>
          <div className="muted" style={{ fontSize: 12 }}>
            严重度依据：
            {usableSeverityReason(report.severityReason) ?? SEVERITY_FALLBACK[report.severity]}
          </div>
        </div>
      </div>

      {report.locations.length > 0 && (
        <div className="card">
          <div className="label">
            涉及位置（{report.locations.length}）
            <span className="verified-tag">已在原文核实</span>
          </div>
          {report.locations.map((loc) => (
            <div key={`${loc.path}:${loc.line ?? ''}`} className="location-item">
              <div className="location-path">
                {loc.path}
                {loc.line !== null && <span className="location-line">:{loc.line}</span>}
              </div>
              {loc.code && <pre className="location-code">{loc.code}</pre>}
            </div>
          ))}
        </div>
      )}

      {report.nextSteps.length > 0 && (
        <div className="card">
          <div className="label">
            建议下一步 <span className="inferred-tag">模型推断</span>
          </div>
          <ol className="report-steps">
            {report.nextSteps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        </div>
      )}
    </>
  );
}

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

/**
 * 「复制任务卡」按钮（ADR-031）。
 *
 * 减负的最后一公里：使用者不必自己组织上下文，
 * 点一下就把「问题 + 位置 + 要求 + 验收标准」复制到剪贴板，
 * 直接粘进 Claude Code / Cursor / Copilot 即可开工。
 */
function CopyTaskButton({ card, body }: { card: TriageCard; body?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');

  const handle = async () => {
    const text = buildTaskPrompt({ card, ...(body ? { body } : {}) });
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
      setTimeout(() => setState('idle'), 2000);
    } catch {
      setState('failed');
      setTimeout(() => setState('idle'), 2000);
    }
  };

  return (
    <div style={{ marginTop: 8 }}>
      <button className="primary" onClick={() => void handle()} style={{ width: '100%' }}>
        {state === 'copied'
          ? '✓ 已复制，粘贴给智能体即可'
          : state === 'failed'
            ? '复制失败，请检查剪贴板权限'
            : '复制任务卡'}
      </button>
      <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
        生成一段可直接交给智能体的任务描述（含位置与验收标准）
      </div>
    </div>
  );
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

  /** 信息完整度区块。报告视图与旧视图共用同一份渲染逻辑 */
  const renderQuality = () => (
    <>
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
    </>
  );

  /** 建议动作区块。报告视图折叠区与旧视图共用 */
  const renderActions = () => (
    <>
      {card.actions.length === 0 ? (
        <div className="muted">
          {card.isSpam
            ? '已判为推广/垃圾，不给出动作建议'
            : card.type.value === 'other'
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
    </>
  );

  return (
    <>
      <div className="card">
        <h2 className="title">{card.issueTitle}</h2>
        <div className="label">类型判定</div>
        <div className="row">
          <span className="badge">{TYPE_LABEL[card.type.value]}</span>
          <span className="row" style={{ gap: 6 }}>
            {/* 已关闭 / 进行中标记（ADR-037 / ADR-038）：不标的话用户会以为还要自己处理 */}
            {card.issueState === 'closed' && <span className="badge badge-low">已关闭</span>}
            {card.issueState !== 'closed' && card.inProgress && (
              <span className="badge badge-low" title={card.inProgressReason}>
                进行中
              </span>
            )}
            {card.verdict && (
              <span className={`badge ${SEVERITY_CLASS[card.verdict.severity]}`}>
                严重度 {SEVERITY_LABEL[card.verdict.severity]}
              </span>
            )}
            <span className="muted">置信度 {Math.round(card.type.confidence * 100)}%</span>
          </span>
        </div>
        {/* 模型调用失败（ADR-060）：必须显式告知原因。
            此前静默降级，用户看到「判定不完整」但不知道是 403、连不上、还是输出不合规，
            以为插件坏了。现在把真实原因摆出来，并给出可操作的下一步。 */}
        {card.modelError && (
          <div className="error" style={{ marginTop: 8, fontSize: 12 }}>
            模型调用失败：{card.modelError}
            <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
              在「设置」里检查模型端点后点「重新分析」重试。
            </div>
          </div>
        )}
        {/* 已关闭 / 进行中说明（ADR-037 / ADR-038）：
            明确告诉用户不用动手，而不是让他自己从标题判断 */}
        {card.issueState === 'closed' && (
          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
            这条 issue 已关闭，以下是历史分析记录，不需要再处理。
          </div>
        )}
        {card.issueState !== 'closed' && card.inProgress && (
          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
            {card.inProgressReason || '已有人在处理'}，不必重复劳动。
          </div>
        )}
        {/* 一句话结论（ADR-034）：放在最上方，用户不必滚到报告区才知道「是什么事」 */}
        {card.verdict?.oneLiner && (
          <div className="report-summary" style={{ marginTop: 8 }}>
            {card.verdict.oneLiner}
          </div>
        )}
        {/* 空泛理由降级为默认说明（ADR-051） */}
        {card.verdict && (
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            严重度依据：
            {usableSeverityReason(card.verdict.severityReason) ??
              SEVERITY_FALLBACK[card.verdict.severity]}
          </div>
        )}
        {card.isSpam && (
          <div style={{ marginTop: 6 }}>
            <span className="badge badge-low">疑似推广 / 垃圾</span>
            {card.spamReason && (
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                {card.spamReason}
              </div>
            )}
            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              已跳过重复检测与动作建议
            </div>
          </div>
        )}
        {lowConfidence && !card.isSpam && (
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

      {card.report && (
        <ReportView
          report={card.report}
          typeValue={card.type.value}
          typeRationale={card.type.rationale}
          issueTitle={card.issueTitle}
        />
      )}

      {/* 复制任务卡：放在报告之后，用户读完「是什么问题」立刻就能「拿去开工」。
          已关闭 / 进行中的不给（ADR-037 / ADR-038）：让用户去修一个已修好、
          或别人正在修的问题，只会造成重复劳动。
          没有可用内容时也不给（ADR-045）：否则生成的卡里全是悬空的「上述位置」。 */}
      {isTaskCardUseful(card) ? (
        <CopyTaskButton card={card} />
      ) : (
        !card.isSpam && card.issueState !== 'closed' && !card.inProgress && (
          <div className="muted" style={{ fontSize: 11, marginTop: 8 }}>
            这条 issue 没有可交代的根因或代码位置，暂不生成任务卡。
          </div>
        )
      )}

      {card.report ? (
        <details className="card collapsed-section">
          <summary className="label">详细信息（重复 / 动作 / 证据）</summary>
          <div style={{ marginTop: 8 }}>
            {card.duplicates.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                <div className="label">可能重复（{card.duplicates.length}）</div>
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
              </div>
            )}
            {card.owners.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                <div className="label">建议负责人</div>
                {card.owners.map((o) => (
                  <div key={o.login} className="row" style={{ marginBottom: 4 }}>
                    <span>@{o.login}</span>
                    {o.module && <span className="muted">{o.module}</span>}
                  </div>
                ))}
              </div>
            )}
            <div style={{ marginBottom: 12 }}>
              <div className="label">建议动作</div>
              {renderActions()}
            </div>
            <div>
              <div className="label">证据（{card.evidence.length}）</div>
              <div className="evidence">
                {card.evidence.map((e) => (
                  <a
                    key={e.id}
                    href={e.url}
                    target="_blank"
                    rel="noreferrer"
                    title={e.snippet ?? e.label}
                  >
                    {e.label}
                  </a>
                ))}
              </div>
            </div>
          </div>
        </details>
      ) : (
        <>
          <Section title="信息完整度">{renderQuality()}</Section>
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
          <Section title="建议动作">{renderActions()}</Section>
          <Section title={`证据（${card.evidence.length}）`}>
            <div className="evidence">
              {card.evidence.map((e) => (
                <a
                  key={e.id}
                  href={e.url}
                  target="_blank"
                  rel="noreferrer"
                  title={e.snippet ?? e.label}
                >
                  {e.label}
                </a>
              ))}
            </div>
          </Section>
        </>
      )}

      <div className="muted" style={{ fontSize: 11 }}>
        由 {card.model.name} 生成 · {new Date(card.generatedAt).toLocaleTimeString()}
        {/* 耗时极短说明命中了缓存（ADR-047）：此前只显示 0.0s，用户会以为
            「刚刚重新分析了，结论还是这样」——实际上一个模型请求都没发。
            明确标出「缓存」比显示一个误导性的 0.0s 更有用。 */}
        {typeof elapsedMs === 'number' &&
          (elapsedMs < 500 ? ' · 缓存结果' : ` · ${(elapsedMs / 1000).toFixed(1)}s`)}
      </div>
      <div className="privacy-note">
        {isLocalProvider(card.model.provider)
          ? '本地模型运行，issue 内容不会离开本机'
          : '通过你配置的 API 端点调用，不经过任何第三方服务器'}
      </div>
    </>
  );
}
