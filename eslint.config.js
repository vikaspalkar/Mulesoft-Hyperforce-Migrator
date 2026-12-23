'use strict';
// Minimal ESLint flat config. Errors fail scripts/verify.sh; warnings are reported only.
// Rules that fired on code that predates the harness are set to "warn" (listed below) so the harness
// doesn't force application changes. Tighten them when that code is next touched.
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/**', 'data/**', 'docs/**', 'dist/**'] }, // dist/: build output
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: { ...globals.node } },
    rules: {
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
    },
  },
  {
    files: ['public/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser } },
  },
  // Pre-existing findings, kept as warnings (2026-11-09):
  //  - no-useless-assignment: lib/adapters.js (tree, list), lib/exchange.js (j, twice)
  //  - no-unused-vars: public/app.js recommendationsSection (left over from the overview redesign)
  { files: ['lib/adapters.js', 'lib/exchange.js'], rules: { 'no-useless-assignment': 'warn' } },
  { files: ['public/app.js'], rules: { 'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }] } },
];
