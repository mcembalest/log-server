import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
      // Every view's remembered state goes through useView (src/lib/view.ts), not localStorage directly.
      'no-restricted-properties': [
        'error',
        { object: 'localStorage', message: 'Keep view state with useView / getView / setView (src/lib/view.ts).' },
        { object: 'window', property: 'localStorage', message: 'Keep view state with useView / getView / setView (src/lib/view.ts).' },
      ],
    },
  },
)
