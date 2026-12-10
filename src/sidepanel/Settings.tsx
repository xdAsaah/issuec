// 设置页：GitHub 连接 + 模型端点（M1.1 只支持 PAT 与 OpenAI 兼容端点）。
import { useState } from 'react';

import { originPatternFromUrl } from '@shared/permissions';
import { PROVIDER_PRESETS, getProviderPreset } from '@shared/providers';
import type { AuthStatus, ModelProvider, Settings, SignalMode } from '@shared/types';
import { ensureEndpointPermission } from './permissions';

interface Props {
  settings: Settings;
  auth: AuthStatus | null;
  onSave: (s: Settings) => Promise<void>;
  onLogin: (token: string) => Promise<void>;
}

export default function SettingsView({ settings, auth, onSave, onLogin }: Props) {
  const [token, setToken] = useState('');
  const [provider, setProvider] = useState<ModelProvider>(settings.model?.provider ?? 'deepseek');
  const [baseUrl, setBaseUrl] = useState(
    settings.model?.baseUrl ?? getProviderPreset(settings.model?.provider ?? 'deepseek').baseUrl
  );
  const [modelName, setModelName] = useState(
    settings.model?.model ?? getProviderPreset(settings.model?.provider ?? 'deepseek').defaultModel
  );
  // API Key 按服务商分别暂存：切换服务商再切回来不用重填，也不会把 A 家的 key 带到 B 家
  const [apiKeys, setApiKeys] = useState<Partial<Record<ModelProvider, string>>>(
    settings.model?.apiKey ? { [settings.model.provider]: settings.model.apiKey } : {}
  );
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const preset = getProviderPreset(provider);
  const apiKey = apiKeys[provider] ?? '';
  const setApiKey = (v: string) => setApiKeys((prev) => ({ ...prev, [provider]: v }));
  // 当前服务商已保存过 Key：此时允许 Key 输入框留空（表示沿用），按钮也不因此禁用
  const savedKey =
    settings.model?.provider === provider ? settings.model.apiKey : undefined;
  const hasKey = Boolean(apiKey.trim() || savedKey);

  /** 切换服务商：端点与模型名一并换成该服务商的预设，用户只需补 API Key */
  const changeProvider = (p: ModelProvider) => {
    const next = getProviderPreset(p);
    setProvider(p);
    setBaseUrl(next.baseUrl);
    setModelName(next.defaultModel);
    setMsg(null);
  };

  const saveModel = async () => {
    setBusy(true);
    setMsg(null);

    // 权限申请必须在点击手势内先做，await 之后浏览器不再认作手势来源
    const perm = await ensureEndpointPermission(baseUrl);
    if (!perm.ok) {
      setMsg(
        perm.reason === 'invalid-url'
          ? '端点地址无效，请填写完整的 http(s) 地址'
          : '未授予该端点的访问权限，无法调用模型'
      );
      setBusy(false);
      return;
    }

    try {
      // 同一服务商且 Key 留空 = 沿用已保存的 Key（占位符承诺了「留空则不修改」）
      const key = apiKey.trim() || savedKey;
      await onSave({
        ...settings,
        model: {
          provider,
          baseUrl,
          model: modelName.trim(),
          ...(key ? { apiKey: key } : {}),
          temperature: 0.2,
          // 推理模型的思考 token 计入预算，沿用 2000 会被思考过程吃光后返回空内容（ADR-059）
          maxTokens: preset.maxTokens ?? 2000,
        },
      });
      setMsg('已保存');
      // 保存成功后清空输入框里的明文 Key：placeholder 会提示「已保存，留空则不修改」，
      // 既避免明文长期停留在组件 state 里，也不影响下次只改模型名的场景
      setApiKeys((prev) => ({ ...prev, [provider]: '' }));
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
        <h2 className="title">列表页信号灯</h2>
        <div className="field">
          <label className="label" htmlFor="signalMode">
            分析模式
          </label>
          <select
            id="signalMode"
            value={settings.signalMode}
            onChange={(e) =>
              void onSave({ ...settings, signalMode: e.target.value as SignalMode })
            }
          >
            <option value="cached-only">按需模式（默认）——已分析的直接显示，其余点「分析」</option>
            <option value="prefetch">预取模式——自动分析当前页，最多 30 条</option>
          </select>
        </div>
        <div className="muted" style={{ fontSize: 12 }}>
          预取模式会为当前页每条 issue 调用一次模型，速度取决于本地模型性能。
        </div>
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
            <ol className="help-list">
              <li>
                打开{' '}
                <a
                  href="https://github.com/settings/personal-access-tokens/new"
                  target="_blank"
                  rel="noreferrer"
                >
                  创建 fine-grained token →
                </a>
              </li>
              <li>
                <strong>Repository access</strong> 选 <code>All repositories</code>
                ——一个 token 覆盖所有仓库，配置一次即可，之后新建仓库也自动生效
              </li>
              <li>
                <strong>Repository permissions</strong> 只需改 Issues：只看建议选{' '}
                <code>Read-only</code>，要执行贴标签/指派选 <code>Read and write</code>；
                Metadata 会自动勾上只读，不用管
              </li>
              <li>
                生成后复制 <code>github_pat_...</code>，粘贴到下面
              </li>
            </ol>

            <div className="field">
              <label className="label" htmlFor="pat">
                Personal access token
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
            <div className="muted" style={{ fontSize: 11, marginTop: 8 }}>
              token 只保存在本机浏览器，不会上传到任何服务器。
            </div>
          </>
        )}
      </div>

      <div className="card">
        <h2 className="title">模型</h2>
        <div className="field">
          <label className="label" htmlFor="provider">
            服务商
          </label>
          <select
            id="provider"
            value={provider}
            onChange={(e) => changeProvider(e.target.value as ModelProvider)}
          >
            {PROVIDER_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          {preset.note && (
            <div className="muted" style={{ fontSize: 11 }}>
              {preset.note}
            </div>
          )}
        </div>

        {preset.models.length > 0 ? (
          <div className="field">
            <label className="label" htmlFor="modelName">
              模型
            </label>
            <select
              id="modelName"
              value={preset.models.includes(modelName) ? modelName : ''}
              onChange={(e) => setModelName(e.target.value)}
            >
              {preset.models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              {/* 用户填了预设之外的名字时，保留这一项，避免下拉一渲染就把值清掉 */}
              {!preset.models.includes(modelName) && modelName && (
                <option value={modelName}>{modelName}</option>
              )}
            </select>
          </div>
        ) : (
          <div className="field">
            <label className="label" htmlFor="modelName">
              模型名（需自行填写）
            </label>
            <input
              id="modelName"
              type="text"
              value={modelName}
              placeholder="如 gpt-4o-mini"
              onChange={(e) => setModelName(e.target.value)}
            />
          </div>
        )}

        {preset.requiresApiKey && (
          <div className="field">
            <label className="label" htmlFor="apiKey">
              API Key（仅存本地）
            </label>
            <input
              id="apiKey"
              type="password"
              value={apiKey}
              placeholder={savedKey ? '已保存，留空则不修改' : '粘贴你的 API Key'}
              onChange={(e) => setApiKey(e.target.value)}
            />
            {preset.consoleUrl && (
              <div className="muted" style={{ fontSize: 11 }}>
                还没有 Key？
                <a href={preset.consoleUrl} target="_blank" rel="noreferrer">
                  去 {preset.label} 申请 →
                </a>
              </div>
            )}
          </div>
        )}

        {preset.kind === 'custom' && (
          <div className="field">
            <label className="label" htmlFor="baseUrl">
              端点地址
            </label>
            <input
              id="baseUrl"
              type="text"
              value={baseUrl}
              placeholder="https://your-endpoint/v1"
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </div>
        )}

        {preset.kind !== 'custom' && (
          <details className="collapsed-section">
            <summary className="label" style={{ cursor: 'pointer' }}>
              高级（自定义端点地址）
            </summary>
            <div className="field" style={{ marginTop: 8 }}>
              <label className="label" htmlFor="baseUrl">
                端点地址
              </label>
              <input
                id="baseUrl"
                type="text"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
              <div className="muted" style={{ fontSize: 11 }}>
                {originPatternFromUrl(baseUrl)
                  ? `保存时会申请访问 ${originPatternFromUrl(baseUrl)} 的权限`
                  : '请输入完整的 http(s) 地址'}
              </div>
            </div>
          </details>
        )}

        <button
          className="primary"
          onClick={saveModel}
          disabled={busy || !modelName.trim() || (preset.requiresApiKey && !hasKey)}
        >
          保存
        </button>
      </div>

      {msg && <div className="muted">{msg}</div>}
    </>
  );
}
