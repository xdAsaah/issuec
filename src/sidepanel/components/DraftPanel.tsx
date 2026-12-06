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
      <div className="row">
        <div className="label">回复草稿</div>
        <button onClick={() => onGenerate(false)} disabled={loading}>
          {loading ? '生成中…' : draft ? '重新生成' : '生成草稿'}
        </button>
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
