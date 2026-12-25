/**
 * ai-agent-engine 增量静态门禁专用配置（ESLint 8, type-aware）
 *
 * 独立于日常 lint，仅启用 4 条高信噪比防事故规则，配合 scripts/check-static-gate.mjs
 * 实现“存量基线不折腾、新增违规零容忍、旧债只减不增”。
 */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    project: './tsconfig.gate.json',
    tsconfigRootDir: __dirname,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint'],
  ignorePatterns: [
    'dist/',
    'dist-bundle/',
    'node_modules/',
    'sdk-package/',
    'sdk/',
    'tests/',
    'src/**/__tests__/**',
    'src/**/*.test.ts',
    'src/**/*.spec.ts',
  ],
  rules: {
    '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true, ignoreIIFE: true }],
    '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
    '@typescript-eslint/await-thenable': 'error',
    'no-empty': ['error', { allowEmptyCatch: false }],
  },
}
