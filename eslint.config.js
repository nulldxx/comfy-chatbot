import { readFileSync } from 'node:fs';
import js from '@eslint/js';
import globals from 'globals';

// templates/index.html hands server defaults to the modules as DEFAULT_* globals.
// Read the names from the template, so a new one needs no change here.
const template = readFileSync(new URL('./templates/index.html', import.meta.url), 'utf8');
const templateGlobals = Object.fromEntries(
  [...template.matchAll(/^var (DEFAULT_\w+)/gm)].map(([, name]) => [name, 'readonly']),
);

export default [
  { ignores: ['static/js/vendor/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2024, sourceType: 'module' },
    rules: {
      // `catch (_) {}` is the idiom here for best-effort calls.
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', { caughtErrors: 'none', argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['static/js/**/*.js'],
    languageOptions: { globals: { ...globals.browser, ...templateGlobals } },
  },
  {
    // Requests and job streams go through api.js (ADR/api-client.md).
    files: ['static/js/**/*.js'],
    ignores: ['static/js/api.js'],
    rules: {
      'no-restricted-globals': ['error',
        { name: 'fetch', message: 'Use api() / apiFetch() from api.js.' },
        { name: 'EventSource', message: 'Use streamJob() from api.js.' },
      ],
    },
  },
  {
    files: ['tests/js/**/*.js'],
    languageOptions: { globals: { ...globals.node, ...globals.jest } },
  },
  {
    files: ['eslint.config.js'],
    languageOptions: { globals: globals.node },
  },
];
