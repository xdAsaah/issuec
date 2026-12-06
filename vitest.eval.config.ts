import { defineConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';

// 指标评测：读 spike 下的基准集，跑生产代码，输出 G2/G3 指标。
// 与单测、e2e 分离，因为它是「评测」而非「断言」——只打印结果，不设失败阈值。
export default defineConfig({
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/eval/**/*.eval.ts'],
    testTimeout: 300_000,
  },
});
