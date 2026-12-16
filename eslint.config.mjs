// ESLint flat config for the frontend modules and the MCP server. Development tooling only:
// nothing here is needed to run PeelPrint, and there is no package.json.
//
//   npm install --no-save --no-package-lock eslint@9 @eslint/js@9 globals@16
//   npx eslint peelprint/static/js mcp/src mcp/test
import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    // Third-party code is vendored unmodified and is not linted.
    ignores: ['peelprint/static/vendor/**', '**/node_modules/**'],
  },
  js.configs.recommended,
  {
    files: ['peelprint/static/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: {
      // A leading underscore marks a binding that is unused on purpose.
      'no-unused-vars': ['error', {
        args: 'after-used',
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'none',
      }],
      // The CSV and SVG code writes a byte-order mark literally in regular
      // expressions, which is deliberate.
      'no-irregular-whitespace': ['error', {
        skipStrings: true,
        skipComments: true,
        skipRegExps: true,
        skipTemplates: true,
      }],
    },
  },
  {
    files: ['tests-js/**/*.mjs', 'eslint.config.mjs', 'mcp/**/*.js', 'mcp/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },
];
