import { defineManifest } from '@crxjs/vite-plugin';

// MV3 清单。权限最小化：模型端点走 optional_host_permissions，安装时不索要全站权限。
export default defineManifest({
  manifest_version: 3,
  name: 'Issue Triage Copilot',
  version: '0.1.0',
  description: '把 GitHub issue 压缩成一张可一键执行的分诊决策卡',
  minimum_chrome_version: '114',

  permissions: ['storage', 'sidePanel', 'activeTab', 'scripting'],

  host_permissions: ['https://github.com/*', 'https://api.github.com/*'],

  optional_host_permissions: ['http://localhost/*', 'https://*/*'],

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
