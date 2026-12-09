import type { Config } from 'drizzle-kit';

export default {
  schema: './src/main/localDb/schema.ts',
  out: './drizzle',
  dialect: 'sqlite',
} satisfies Config;
