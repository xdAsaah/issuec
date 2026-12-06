// 设置页：GitHub 连接 + 模型端点（M1.1 只支持 PAT 与 OpenAI 兼容端点）。
import { useState } from 'react';

import type { AuthStatus, ModelConfig, Settings } from '@shared/types';

interface Props {
  settings: Settings;
  auth: AuthStatus | null;
  onSave: (s: Settings) => Promise<void>;
  onLogin: (token: string) => Promise<void>;
}

const PROVIDER_DEFAULT_BASE: Record<ModelConfig['provider'], string> = {
  ollama: 'http://localhost:11434/v1',
  'openai-compatible': 'https://api.openai.com/v1',
};

export default function SettingsView({ settings, auth, onSave, onLogin }: Props) {
  const [token, setToken] = useState('');
  const [provider, setProvider] = useState<ModelConfig['provider']>(
    settings.model?.provider ?? 'ollama'
  );
  const [baseUrl, setBaseUrl] = useState(
    settings.model?.baseUrl ?? PROVIDER_DEFAULT_BASE[settings.model?.provider ?? 'ollama']
  );
  const [modelName, setModelName] = useState(settings.model?.model ?? '');
  const [apiKey, setApiKey] = useState(settings.model?.apiKey ?? '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const saveModel = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await onSave({
        ...settings,
        model: {
          provider,
          baseUrl,
          model: modelName.trim(),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          temperature: 0.2,
          maxTokens: 2000,
        },
      });
      setMsg('已保存');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const login = async () => {
    if (!token.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      await onLogin(token.trim());
      setToken('');
      setMsg('GitHub 已连接');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : '连接失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="card">
        <h2 className="title">写操作权限</h2>
        <label className="row" style={{ alignItems: 'flex-start', gap: 8 }}>
          <input
            type="checkbox"
            checked={settings.readOnly}
            onChange={(e) => void onSave({ ...settings, readOnly: e.target.checked })}
            style={{ marginTop: 3 }}
          />
          <span>
            <strong>只读模式</strong>
            <div className="muted" style={{ fontSize: 12 }}>
              开启时无法执行任何写操作（贴标签、指派、设里程碑）。
              默认开启，建议先用一段时间确认建议质量再关闭。
            </div>
          </span>
        </label>
      </div>

      <div className="card">
        <h2 className="title">GitHub 连接</h2>
        {auth?.connected ? (
          <div className="row">
            <span>
              已连接 <strong>{auth.login}</strong>
            </span>
            <span className="badge">PAT</span>
          </div>
        ) : (
          <>
            <div className="field">
              <label className="label" htmlFor="pat">
                fine-grained PAT（仅勾选目标仓库 Issues: Read）
              </label>
              <input
                id="pat"
                type="password"
                value={token}
                placeholder="github_pat_..."
                onChange={(e) => setToken(e.target.value)}
              />
            </div>
            <button className="primary" onClick={login} disabled={busy || !token.trim()}>
              连接
            </button>
          </>
        )}
      </div>

      <div className="card">
        <h2 className="title">模型</h2>
        <div className="field">
          <label className="label" htmlFor="provider">
            服务类型
          </label>
          <select
            id="provider"
            value={provider}
            onChange={(e) => {
              const p = e.target.value as ModelConfig['provider'];
              setProvider(p);
              setBaseUrl(PROVIDER_DEFAULT_BASE[p]);
            }}
          >
            <option value="ollama">Ollama（本地）</option>
            <option value="openai-compatible">OpenAI 兼容 API</option>
          </select>
        </div>

        <div className="field">
          <label className="label" htmlFor="baseUrl">
            端点地址
          </label>
          <input id="baseUrl" type="text" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </div>

        <div className="field">
          <label className="label" htmlFor="modelName">
            模型名（不预置，需自行填写）
          </label>
          <input
            id="modelName"
            type="text"
            value={modelName}
            placeholder={provider === 'ollama' ? '如 qwen2.5:7b' : '如 gpt-4o-mini'}
            onChange={(e) => setModelName(e.target.value)}
          />
        </div>

        {provider === 'openai-compatible' && (
          <div className="field">
            <label className="label" htmlFor="apiKey">
              API Key（仅存本地）
            </label>
            <input
              id="apiKey"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>
        )}

        <button className="primary" onClick={saveModel} disabled={busy || !modelName.trim()}>
          保存
        </button>
      </div>

      {msg && <div className="muted">{msg}</div>}
    </>
  );
}
