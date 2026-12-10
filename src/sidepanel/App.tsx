// 侧边栏根组件：三态（未连接 / 未配置 / 有结果）。
import { useEffect, useState } from 'react';

import { useStore } from './store';
import TriageCardView from './components/TriageCard';
import ConfirmDialog from './components/ConfirmDialog';
import DraftPanel from './components/DraftPanel';
import RepoOverview from './components/RepoOverview';
import SettingsView from './Settings';

type Tab = 'triage' | 'repo' | 'settings';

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
    elapsedMs,
    error,
    currentIssue,
    settings,
    auth,
    pendingAction,
    batchQueue,
    batchDone,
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
    requestHighConfidenceActions,
    cancelAction,
    confirmAction,
    undoLast,
    dismissToast,
    generateDraft,
    insertDraft,
    refreshIssue,
    dismissSuggestion,
    repoScope,
    repoIssues,
    repoCards,
    scanning,
    scanProgress,
    scanFailed,
    repoError,
    loadRepoIssues,
    startScan,
    stopScan,
  } = useStore();
  const [tab, setTab] = useState<Tab>('triage');

  useEffect(() => {
    void init();
  }, [init]);

  // 保留滚动位置（T3.10）：侧边栏关闭再打开时回到上次浏览位置，
  // 而不是每次重置到顶部。用 sessionStorage——只跨本次浏览器会话有效。
  const [scrollRestored, setScrollRestored] = useState(false);
  useEffect(() => {
    const onScroll = (): void => {
      sessionStorage.setItem('issuec:scrollY', String(window.scrollY));
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // 卡片渲染完成后才恢复：内容未渲染时页面高度不足，滚动会被截断
  useEffect(() => {
    if (scrollRestored) return;
    if (phase !== 'ready' && phase !== 'error') return;
    const saved = Number(sessionStorage.getItem('issuec:scrollY') ?? '0');
    if (saved > 0) requestAnimationFrame(() => window.scrollTo(0, saved));
    setScrollRestored(true);
  }, [phase, scrollRestored]);

  // 侧边栏常驻时用户可能切换标签页 / 切换 issue，SPA 不会通知侧边栏。
  // 监听标签页激活与页面 URL 变化，主动重新识别（ADR-022）。
  useEffect(() => {
    const onActivated = () => void refreshIssue();
    const onUpdated = (
      _tabId: number,
      info: chrome.tabs.TabChangeInfo
    ) => {
      // 只关心 URL 变化，避免页面内部其它更新导致重复分诊
      if (info.url) void refreshIssue();
    };

    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, [refreshIssue]);

  // 进入仓库概览 tab 时自动识别当前仓库并加载列表（ADR-055）。
  //
  // 原实现只在点「加载 open issue」时才解析仓库，导致刚切到 tab 时 repoScope
  // 还是 null，界面把「还没加载」误报成「当前页面不属于任何 GitHub 仓库」。
  useEffect(() => {
    if (tab !== 'repo') return;
    void loadRepoIssues();
  }, [tab, loadRepoIssues]);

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
        <button className={tab === 'repo' ? 'active' : ''} onClick={() => setTab('repo')}>
          仓库概览
        </button>
        <button className={tab === 'settings' ? 'active' : ''} onClick={() => setTab('settings')}>
          设置
        </button>
      </div>

      {tab === 'settings' && settings && (
        <SettingsView settings={settings} auth={auth} onSave={saveSettings} onLogin={loginPat} />
      )}

      {tab === 'repo' && (
        <RepoOverview
          scope={repoScope}
          issues={repoIssues}
          cards={repoCards}
          scanning={scanning}
          progress={scanProgress}
          failed={scanFailed}
          error={repoError}
          onLoad={() => void loadRepoIssues(true)}
          onStart={() => void startScan()}
          onStop={stopScan}
        />
      )}

      {tab === 'triage' && (
        <>
          {!currentIssue && (
            <div className="card card-muted">
              <div className="muted">请在 GitHub 打开一条 issue，侧边栏会自动识别。</div>
              <button
                style={{ marginTop: 8 }}
                onClick={() => void refreshIssue()}
              >
                重新识别当前页面
              </button>
            </div>
          )}

          {currentIssue && (
            <div className="card card-muted">
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <div className="label">当前 issue</div>
                  <div className="title" style={{ margin: 0 }}>
                    {currentIssue.key.owner}/{currentIssue.key.repo}#{currentIssue.key.number}
                  </div>
                </div>
                {/* 重新分析（ADR-047）：必须能强制跳过缓存。
                    此前界面上唯一的按钮是「重新识别当前页面」，它只重读 URL，
                    命中缓存后直接返回旧卡片——用户看到耗时 0.0s，
                    以为重新分析了，实际一个模型请求都没发。
                    issue 内容被编辑过、换了模型、或单纯不认同结论时都需要这个入口。 */}
                <button
                  style={{ padding: '4px 10px', fontSize: 12 }}
                  disabled={phase === 'loading'}
                  title="忽略缓存，重新拉取 issue 并调用模型分析"
                  onClick={() => void runTriage(true)}
                >
                  {phase === 'loading' ? '分析中…' : '重新分析'}
                </button>
              </div>
            </div>
          )}

          {phase === 'loading' && (
            <div className="card">
              <div className="muted">{STAGE_TEXT[stage ?? 'fetching']}</div>
              <div className="skeleton">
                <div className="skeleton-line" style={{ width: '55%' }} />
                <div className="skeleton-line" style={{ width: '85%' }} />
                <div className="skeleton-line" style={{ width: '70%' }} />
              </div>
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
                onDismiss={dismissSuggestion}
                onExecuteAll={requestHighConfidenceActions}
                elapsedMs={elapsedMs}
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
          remaining={batchQueue.length}
          done={batchDone}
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
