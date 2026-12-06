import { defineConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';

// 端到端验证：打真实 GitHub API 与真实模型端点。
// 与默认测试分离，避免 CI 依赖网络与本地 Ollama。
export default defineConfig({
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.e2e.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
