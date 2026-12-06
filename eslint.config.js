import js from '@eslint/js';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';

/**
 * 依赖方向约束（ADR-011）：
 *   shared ← background ← (content | sidepanel)
 * 违反即 CI 失败。
 *
 * 注意：约束只作用于 src，不作用于 tests。
 * 测试天然需要跨层导入来验证各层行为，限制测试反而会逼迫把测试写进 src。
 */
export default [
  js.configs.recommended,
  {
    files: ['src/**/*.ts', 'src/**/*.tsx', 'tests/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaVersion: 2022, sourceType: 'module', ecmaFeatures: { jsx: true } },
      globals: {
        chrome: 'readonly',
        console: 'readonly',
        document: 'readonly',
        window: 'readonly',
        location: 'readonly',
        setTimeout: 'readonly',
        setInterval: 'readonly',
        clearTimeout: 'readonly',
        fetch: 'readonly',
      },
    },
    plugins: { '@typescript-eslint': tsPlugin },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      // TS 已负责未定义变量检查，no-undef 在 TS 中会产生误报
      'no-undef': 'off',
    },
  },
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // 禁止跨进程目录互相引用，但允许引用 shared 与同目录内的相对路径
              group: ['**/background/**', '**/content/**', '**/sidepanel/**'],
              message: '跨进程目录禁止直接 import，只能通过 src/shared 通信（ADR-011）',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/background/**', '**/content/**', '**/sidepanel/**'],
              message: 'shared 不得依赖任何上层目录（ADR-011）',
            },
          ],
        },
      ],
    },
  },
];
