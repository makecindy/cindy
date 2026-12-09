import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'src/upstream/**', 'src/__tests__/upstream/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
