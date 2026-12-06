// 侧边栏根组件：三态（未连接 / 未配置 / 有结果）。
import { useEffect, useState } from 'react';

import { useStore } from './store';
import TriageCardView from './components/TriageCard';
import ConfirmDialog from './components/ConfirmDialog';
import DraftPanel from './components/DraftPanel';
import SettingsView from './Settings';

type Tab = 'triage' | 'settings';

const STAGE_TEXT: Record<string, string> = {
  fetching: '正在拉取 issue…',
  evidence: '正在收集证据…',
  model: '正在调用模型判定…',
};

export default function App() {
  const {
    phase,
    stage,
    card,
    error,
    currentIssue,
    settings,
    auth,
    pendingAction,
    actionBusy,
    undoToast,
    actionMessage,
    draft,
    draftLoading,
    insertResult,
    init,
    runTriage,
    saveSettings,
    loginPat,
    requestAction,
    cancelAction,
    confirmAction,
    undoLast,
    dismissToast,
    generateDraft,
    insertDraft,
  } = useStore();
  const [tab, setTab] = useState<Tab>('triage');

  useEffect(() => {
    void init();
  }, [init]);

  // 未连接或未配置模型时自动切到设置页，避免用户看到无从下手的报错
  useEffect(() => {
    if (!auth?.connected || !settings?.model) setTab('settings');
  }, [auth?.connected, settings?.model]);

  return (
    <div className="app">
      <div className="tabs">
        <button className={tab === 'triage' ? 'active' : ''} onClick={() => setTab('triage')}>
          分诊
        </button>
        <button className={tab === 'settings' ? 'active' : ''} onClick={() => setTab('settings')}>
          设置
        </button>
      </div>

      {tab === 'settings' && settings && (
        <SettingsView settings={settings} auth={auth} onSave={saveSettings} onLogin={loginPat} />
      )}

      {tab === 'triage' && (
        <>
          {!currentIssue && (
            <div className="card card-muted">
              <div className="muted">请在 GitHub 打开一条 issue，侧边栏会自动识别。</div>
            </div>
          )}

          {currentIssue && (
            <div className="card card-muted">
              <div className="label">当前 issue</div>
              <div className="title" style={{ margin: 0 }}>
                {currentIssue.key.owner}/{currentIssue.key.repo}#{currentIssue.key.number}
              </div>
            </div>
          )}

          {phase === 'loading' && (
            <div className="card">
              <div className="muted">{STAGE_TEXT[stage ?? 'fetching']}</div>
            </div>
          )}

          {phase === 'error' && error && (
            <div className="card">
              <div className="error">{error.message}</div>
              <div className="row" style={{ marginTop: 8 }}>
                {error.retryable && (
                  <button onClick={() => void runTriage()}>重试</button>
                )}
                {!error.retryable && (
                  <button className="primary" onClick={() => setTab('settings')}>
                    去设置
                  </button>
                )}
              </div>
            </div>
          )}

          {phase === 'ready' && card && (
            <>
              <TriageCardView
                card={card}
                stage={stage}
                readOnly={settings?.readOnly ?? true}
                onExecute={requestAction}
              />
              {currentIssue && (
                <DraftPanel
                  draft={draft}
                  loading={draftLoading}
                  onGenerate={generateDraft}
                  onInsert={insertDraft}
                  insertResult={insertResult}
                />
              )}
            </>
          )}

          {actionMessage && (
            <div className="card card-muted">
              <div className="muted" style={{ fontSize: 12 }}>
                {actionMessage}
              </div>
            </div>
          )}
        </>
      )}

      {pendingAction && currentIssue && (
        <ConfirmDialog
          issueKey={currentIssue.key}
          action={pendingAction}
          onConfirm={confirmAction}
          onCancel={cancelAction}
          busy={actionBusy}
        />
      )}

      {undoToast && (
        <div className="toast">
          <span>{undoToast.label}</span>
          <span className="row" style={{ gap: 8 }}>
            <button style={{ padding: '2px 8px' }} onClick={undoLast}>
              撤销
            </button>
            <button style={{ padding: '2px 8px' }} onClick={dismissToast}>
              关闭
            </button>
          </span>
        </div>
      )}
    </div>
  );
}
