// 回复草稿面板（ADR-020）。
//
// 关键交互约束：只有「插入到评论框」，没有「发送」按钮。
// 发送必须由用户到 GitHub 页面上亲自点击——这是产品的安全底线。
import { useState } from 'react';

import type { CommentDraft } from '@shared/types';

interface Props {
  draft: CommentDraft | null;
  loading: boolean;
  onGenerate: (refreshStyle: boolean) => void;
  onInsert: (body: string) => void;
  insertResult: string | null;
}

const CONFIDENCE_TEXT: Record<CommentDraft['styleConfidence'], string> = {
  high: '已参考仓库历史回复风格',
  low: '历史回复较少，仅作参考',
  none: '该仓库历史回复不足，使用中性语气',
};

export default function DraftPanel({ draft, loading, onGenerate, onInsert, insertResult }: Props) {
  const [edited, setEdited] = useState<string | null>(null);
  const text = edited ?? draft?.body ?? '';

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="label">回复草稿</div>
        <div className="row" style={{ gap: 6 }}>
          {/* 重新学习语气（ADR-047）：语气画像缓存 7 天，此前没有任何刷新入口，
              仓库最近换了回复风格也学不到。只在已生成过草稿时出现，避免干扰首次使用。 */}
          {draft && (
            <button
              style={{ padding: '2px 8px', fontSize: 12 }}
              disabled={loading}
              title="忽略 7 天缓存，重新采样本仓库的维护者回复来学习语气"
              onClick={() => onGenerate(true)}
            >
              重学语气
            </button>
          )}
          <button onClick={() => onGenerate(false)} disabled={loading}>
            {loading ? '生成中…' : draft ? '重新生成' : '生成草稿'}
          </button>
        </div>
      </div>

      {draft && (
        <>
          <textarea
            className="draft-input"
            value={text}
            onChange={(e) => setEdited(e.target.value)}
            rows={8}
            spellCheck={false}
          />
          <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
            {CONFIDENCE_TEXT[draft.styleConfidence]}
          </div>
          <div className="row" style={{ marginTop: 8 }}>
            <button onClick={() => onInsert(text)} disabled={!text.trim()}>
              插入到评论框
            </button>
            <span className="muted" style={{ fontSize: 11 }}>
              不会自动发送
            </span>
          </div>
          {insertResult && (
            <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
              {insertResult}
            </div>
          )}
        </>
      )}

      {!draft && !loading && (
        <div className="muted">生成一条符合该仓库语气的回复草稿。</div>
      )}
    </div>
  );
}
