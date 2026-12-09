// Flat config (ESLint 9). Type-aware rules use the same per-runtime projects as
// `npm run typecheck`. They are listed explicitly because the first one that includes a
// file wins: src/ is in both `app` and `test`, and the worker / service worker / worklet
// entry points are excluded from `app` so they fall through to their own project. (The
// project service resolves through the solution tsconfig.json and can pick a project with
// the wrong `lib`, which made the DOM-only `ctx.setSinkId` cast look unnecessary.)
// ESLint 10 is blocked on eslint-plugin-react / -jsx-a11y peer ranges (^9).
import js from '@eslint/js';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      'dist/**',
      'dist-embed/**',
      'public/**',
      'src/sdl/build/**',
      'emsdk/**',
      '.build/**',
      'server/**',
      'playwright-report/**',
      'test-results/**',
    ],
  },
  {
    // Unused `// eslint-disable` comments are bugs waiting to hide a real finding.
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },

  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  react.configs.flat.recommended,
  jsxA11y.flatConfigs.recommended,

  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    languageOptions: {
      parserOptions: {
        project: [
          './tsconfig.app.json',
          './tsconfig.worker.json',
          './tsconfig.sw.json',
          './tsconfig.worklet.json',
          './tsconfig.test.json',
          './tsconfig.node.json',
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { 'react-hooks': reactHooks },
    settings: { react: { version: 'detect' } },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // Async methods that satisfy a Promise-returning interface (backends, file handles,
      // workbox plugins) legitimately have no `await`.
      '@typescript-eslint/require-await': 'off',
      // Store actions and engine commands are destructured from closures / bound objects
      // (`const { play, pause } = useActions()`); declared as method signatures they all
      // read as unbound. Class methods that need `this` are called through the instance.
      '@typescript-eslint/unbound-method': 'off',
      // Judged by a heuristic that disagrees with tsc where the cast adds optional
      // members (`AudioContext as SinkAudioContext`); removing those casts breaks the build.
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      'jsx-a11y/label-has-associated-control': ['error', { assert: 'either', depth: 3 }],
    },
  },

  // Tests build fakes and probe untyped host APIs, and the tests project turns
  // noUncheckedIndexedAccess off (so `!` on an index read is not an error there).
  {
    files: ['tests/**/*.{ts,tsx,mjs}'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      'no-console': 'off',
    },
  },
  { files: ['scripts/**/*.mjs'], rules: { 'no-console': 'off' } },

  // Page code runs in a browser; tests and tool configs in Node.
  { files: ['src/**/*.{ts,tsx}'], languageOptions: { globals: globals.browser } },
  { files: ['tests/**/*.{ts,tsx,mjs}', '*.{ts,mjs}', 'scripts/**/*.mjs'], languageOptions: { globals: globals.node } },
  { files: ['*.js'], languageOptions: { globals: globals.node, sourceType: 'commonjs' }, rules: { '@typescript-eslint/no-require-imports': 'off' } },
  // scripts/verify-convert.mjs drives a page: its evaluate() callbacks use `document`.
  { files: ['scripts/verify-convert.mjs'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
  {
    files: ['src/audio/worklets/*.js'],
    languageOptions: {
      globals: {
        ...globals.es2021,
        AudioWorkletProcessor: 'readonly',
        registerProcessor: 'readonly',
        currentTime: 'readonly',
        currentFrame: 'readonly',
        WebAssembly: 'readonly',
      },
    },
  },

  // Plain JS (configs, scripts, the two worklet processors) has no project: no type-aware rules.
  { files: ['**/*.{js,mjs,cjs}'], ...tseslint.configs.disableTypeChecked },
);
