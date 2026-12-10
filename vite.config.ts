import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { crx } from '@crxjs/vite-plugin';
import { fileURLToPath, URL } from 'node:url';
import manifest from './src/manifest';

export default defineConfig({
  plugins: [react(), crx({ manifest })],
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      output: {
        // 固定产物文件名，不加内容哈希（ADR-048）。
        //
        // 原因：CRXJS 把 content script 拆成一个 loader 文件 + 一个动态 import 的 chunk，
        // loader 里硬编码了 chunk 文件名（如 assets/index.ts-DWzTZMdi.js）。
        // 每次重新构建哈希都会变，而**已经打开且没刷新的 GitHub 页面里，
        // 旧 loader 还在**——它去 import 一个已经被删掉的文件，Chrome 就报
        //   Failed to load the script unexpectedly
        // 文件名固定后，旧 loader 仍能找到目标文件，重载扩展不再刷这条错。
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name].[ext]',
      },
    },
  },
});
