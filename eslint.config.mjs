import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';
import { boundaryConfigs } from './tools/eslint/boundaries.mjs';

export default defineConfig(
  { ignores: ['**/dist/**', '**/coverage/**', '**/.turbo/**'] },
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  { files: ['**/*.{js,jsx,mjs,cjs}'], extends: [tseslint.configs.disableTypeChecked] },
  boundaryConfigs,
  {
    // The audit table is written only through AuditService, which checks the entry first.
    files: ['apps/server/src/**/*.ts'],
    ignores: ['apps/server/src/db/**', 'apps/server/src/modules/audit/**', '**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/audit-repository', '**/audit-repository.js'],
              message: 'Write audit rows through AuditService.record, which validates the entry.',
            },
            {
              group: [
                '**/db/schema',
                '**/db/schema/**',
                '**/schema/audit',
                '**/schema/audit.js',
                '**/schema/index',
                '**/schema/index.js',
              ],
              message:
                'The audit table definition is for the data layer and the audit module only.',
            },
          ],
        },
      ],
    },
  },
);
