import type { Config } from 'drizzle-kit';

// For migration generation/checking use pnpm db:generate / db:check.
// The drizzle-kit CLI generate command persists snapshots and is not supported.
export default {
  schema: './src/main/localDb/schema.ts',
  out: './drizzle',
  dialect: 'sqlite',
} satisfies Config;
