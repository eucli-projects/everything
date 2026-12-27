// everything 的 ESLint v9 Flat Config。
//
// 三条核心治理规则在此硬化为门禁：
//   1. 受控 Tauri 适配隔离：只有 src/App.tsx、src/backendClient.ts 可以导入
//      @tauri-apps/*，其余源码一律通过受控适配层调用系统能力；
//   2. 禁止新增 useEffect 与原生命令式定时器：存量历史调用按精确文件清单登记，
//      清单外的任何文件一写就报错；
//   3. 通用质量基线：@eslint/js 与 typescript-eslint 推荐集 + no-empty + no-unused-vars。
//
// 历史存量清单由 TypeScript AST 对 src/ 非测试源码精确扫描生成（2026-12-11），
// 禁止用目录通配符扩大豁免。清理某个文件后必须从清单中删除，并由
// src/ui/contracts/governanceRatchet.contract.test.ts 的全仓计数棘轮兜底。
import js from '@eslint/js'
import tseslint from 'typescript-eslint'

const SOURCE_FILES = ['src/**/*.{ts,tsx}']
const TEST_FILES = ['src/**/*.test.{ts,tsx}', 'src/testing/**']

// 受控 Tauri 适配层：唯一允许导入 @tauri-apps/* 的两个既有文件。
const CONTROLLED_TAURI_FILES = ['src/App.tsx', 'src/backendClient.ts']

const TAURI_IMPORT_MESSAGE =
  '禁止在受控适配层之外直接导入 @tauri-apps/*（见《静态代码检查》的适配隔离要求）；请通过 src/backendClient.ts 与 src/App.tsx 暴露的受控接口调用系统能力'

const USE_EFFECT_IMPORT_MESSAGE =
  '禁止从 react 导入 useEffect（见《静态代码检查》的 useEffect 门禁）；请在渲染期派生计算、用 key 重置、放到事件回调，或通过 useSyncExternalStore / 受控底层封装订阅外部状态'

const USE_EFFECT_CALL_MESSAGE =
  '禁止调用 useEffect（含 React.useEffect，见《静态代码检查》的 useEffect 门禁）；请在渲染期派生计算、用 key 重置、放到事件回调，或通过 useSyncExternalStore / 受控底层封装订阅外部状态'

const TIMER_CALL_MESSAGE =
  '禁止直接调用 setTimeout / setInterval / requestAnimationFrame / requestIdleCallback（见《静态代码检查》的定时器门禁）；请改用事件驱动、状态流转或受控底层调度封装'

// 规则 1：受控 Tauri 适配隔离。
const tauriImportRestriction = [
  'error',
  {
    patterns: [{ group: ['@tauri-apps/*'], message: TAURI_IMPORT_MESSAGE }],
  },
]

// 规则 2：禁止从 react 命名导入 useEffect。
//
// 说明：no-restricted-imports 的 importNames 会把 `import * as React from 'react'`
// 整体判为违规（规则语义如此），本仓使用 React 命名空间导入，会造成成片误报。
// 因此这里用 ImportSpecifier 选择器精确拦截 `import { useEffect } from 'react'`，
// 既保持同样的门禁强度，又不误伤命名空间导入；调用侧由下面的语法规则双保险。
const useEffectImportSyntaxRestriction = [
  'error',
  {
    selector: 'ImportDeclaration[source.value="react"] > ImportSpecifier[imported.name="useEffect"]',
    message: USE_EFFECT_IMPORT_MESSAGE,
  },
]

// 规则 3：禁止直接调用 native 定时器。
const timerSyntaxRestriction = [
  'error',
  {
    selector:
      'CallExpression[callee.name=/^(setTimeout|setInterval|requestAnimationFrame|requestIdleCallback)$/]',
    message: TIMER_CALL_MESSAGE,
  },
  {
    selector:
      'CallExpression[callee.property.name=/^(setTimeout|setInterval|requestAnimationFrame|requestIdleCallback)$/]',
    message: TIMER_CALL_MESSAGE,
  },
]

// 规则 2：禁止调用 useEffect（含 React.useEffect 命名空间写法）。
const useEffectSyntaxRestriction = [
  ...useEffectImportSyntaxRestriction,
  {
    selector: 'CallExpression[callee.name="useEffect"]',
    message: USE_EFFECT_CALL_MESSAGE,
  },
  {
    selector: 'CallExpression[callee.property.name="useEffect"]',
    message: USE_EFFECT_CALL_MESSAGE,
  },
]

// 历史待清零清单：仅登记当前确实存在对应调用的文件（AST 精确扫描）。
const USE_EFFECT_HISTORY_FILES = [
  'src/App.tsx',
  'src/components/SetupConsentDialog.tsx',
  'src/pages/ExternalAccessPanel.tsx',
]

const TIMER_HISTORY_FILES = [
  'src/App.tsx',
  'src/backendClient.ts',
  'src/components/SettingsTabs.tsx',
  'src/components/SetupConsentDialog.tsx',
]

const useEffectHistorySet = new Set(USE_EFFECT_HISTORY_FILES)
const timerHistorySet = new Set(TIMER_HISTORY_FILES)
const ONLY_USE_EFFECT_HISTORY_FILES = USE_EFFECT_HISTORY_FILES.filter((file) => !timerHistorySet.has(file))
const ONLY_TIMER_HISTORY_FILES = TIMER_HISTORY_FILES.filter((file) => !useEffectHistorySet.has(file))
const BOTH_HISTORY_FILES = USE_EFFECT_HISTORY_FILES.filter((file) => timerHistorySet.has(file))

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'dist-app/**',
      'node_modules/**',
      'src-tauri/**',
      'backend-go/**',
      '.tmp/**',
      'scripts/**',
      'vendor/**',
      '.dev-tools/**',
    ],
  },
  {
    files: SOURCE_FILES,
    ...js.configs.recommended,
  },
  ...tseslint.configs.recommended.map((config) => ({ ...config, files: SOURCE_FILES })),
  {
    files: SOURCE_FILES,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    linterOptions: {
      // 存量测试文件里的禁用注释针对的是本配置未启用的规则，
      // 不开 reportUnusedDisableDirectives 以免产生与治理无关的噪声。
      reportUnusedDisableDirectives: 'off',
    },
    rules: {
      // 严格类型与质量基线（对齐 LINT-10）：禁静默空 catch、禁悬空 Promise、硬拦截三条治理规则。
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      'no-empty': ['error', { allowEmptyCatch: false }],
    },
  },
  // 未登记在历史清单中的文件：三条治理规则全部硬拦截。
  {
    files: SOURCE_FILES,
    ignores: [...TEST_FILES, ...USE_EFFECT_HISTORY_FILES, ...TIMER_HISTORY_FILES],
    rules: {
      'no-restricted-imports': tauriImportRestriction,
      'no-restricted-syntax': [...useEffectSyntaxRestriction, ...timerSyntaxRestriction],
    },
  },
  // 只有 useEffect 历史：useEffect 放行，定时器与 Tauri 隔离继续硬拦截。
  {
    files: ONLY_USE_EFFECT_HISTORY_FILES,
    rules: {
      'no-restricted-imports': tauriImportRestriction,
      'no-restricted-syntax': timerSyntaxRestriction,
    },
  },
  // 只有定时器历史：定时器放行，useEffect 与 Tauri 隔离继续硬拦截。
  {
    files: ONLY_TIMER_HISTORY_FILES,
    rules: {
      'no-restricted-imports': tauriImportRestriction,
      'no-restricted-syntax': useEffectSyntaxRestriction,
    },
  },
  // 两类历史都有：只保留 Tauri 隔离。
  {
    files: BOTH_HISTORY_FILES,
    rules: {
      'no-restricted-imports': tauriImportRestriction,
    },
  },
  // 受控 Tauri 适配层只豁免 @tauri-apps/* 导入，其余治理规则照常。
  {
    files: CONTROLLED_TAURI_FILES,
    rules: {
      'no-restricted-imports': 'off',
    },
  },
)
