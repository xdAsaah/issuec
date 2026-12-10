import { defineManifest } from '@crxjs/vite-plugin';

// MV3 清单。权限最小化：模型端点走 optional_host_permissions，安装时不索要全站权限。
export default defineManifest({
  manifest_version: 3,
  name: 'Issue Triage Copilot',
  version: '0.1.0',
  description: '把 GitHub issue 压缩成一张可一键执行的分诊决策卡',
  minimum_chrome_version: '114',

  // tabs：读当前标签页 URL 作为 content script 未注入时的兜底识别（ADR-022）。
  // 已在 host_permissions 声明 github.com，因此该权限不会带来额外站点访问。
  //
  // declarativeNetRequest：移除发往模型端点的 Origin 头（ADR-060）。
  // Ollama 默认 OLLAMA_ORIGINS 不含 chrome-extension://，会直接 403。
  permissions: ['storage', 'sidePanel', 'activeTab', 'scripting', 'tabs', 'declarativeNetRequest'],

  host_permissions: ['https://github.com/*', 'https://api.github.com/*'],

  // 模型端点按需申请（ADR-021）：安装时不索要任何非 GitHub 权限。
  // http://*/* 覆盖局域网自建 Ollama（如 192.168.x.x:11434），
  // 只有用户保存该端点时才会弹出授权。
  optional_host_permissions: ['http://localhost/*', 'http://*/*', 'https://*/*'],

  background: {
    service_worker: 'src/background/index.ts',
    type: 'module',
  },

  content_scripts: [
    {
      matches: ['https://github.com/*/*/issues*'],
      js: ['src/content/index.ts'],
      run_at: 'document_idle',
    },
  ],

  side_panel: {
    default_path: 'src/sidepanel/index.html',
  },

  action: {
    default_title: '打开分诊侧边栏',
  },
});
