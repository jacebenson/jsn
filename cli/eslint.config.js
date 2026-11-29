import js from '@eslint/js';
import globals from 'globals';
import portableEsmPaths from './eslint-rules/portable-esm-paths.js';

// Existing command modules that still print bare-command help or legacy details
// via console.log. Keep this list shrinking: new files under src/ must emit
// through app.output instead of console.log (AGENTS.md).
const LEGACY_CONSOLE_LOG_FILES = [
  'src/commands/_generic.js',
  'src/commands/_ticket.js',
  'src/commands/aliases.js',
  'src/commands/approvals.js',
  'src/commands/atf.js',
  'src/commands/auth.js',
  'src/commands/domains.js',
  'src/commands/forms.js',
  'src/commands/groupmembers.js',
  'src/commands/grouproles.js',
  'src/commands/groups.js',
  'src/commands/import.js',
  'src/commands/lists.js',
  'src/commands/logs.js',
  'src/commands/midservers.js',
  'src/commands/restmessage.js',
  'src/commands/scopes.js',
  'src/commands/scrapi.js',
  'src/commands/skill.js',
  'src/commands/snippets.js',
  'src/commands/soapmessages.js',
  'src/commands/tickets.js',
  'src/commands/updatesets.js',
  'src/commands/users.js',
];

export default [
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    plugins: { local: { rules: { 'portable-esm-paths': portableEsmPaths } } },
    rules: {
      'local/portable-esm-paths': 'error',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': 'off',
    },
  },
  {
    files: ['src/**/*.js'],
    ignores: LEGACY_CONSOLE_LOG_FILES,
    rules: {
      'no-restricted-properties': ['error', {
        object: 'console',
        property: 'log',
        message: 'Emit command data through app.output, not console.log (see AGENTS.md).',
      }],
    },
  },
  {
    files: ['test/**/*.js'],
    rules: {
      'no-restricted-properties': ['error',
        { object: 'describe', property: 'only', message: 'Remove .only so test coverage is not silently narrowed.' },
        { object: 'it', property: 'only', message: 'Remove .only so test coverage is not silently narrowed.' },
        { object: 'test', property: 'only', message: 'Remove .only so test coverage is not silently narrowed.' },
      ],
    },
  },
];
