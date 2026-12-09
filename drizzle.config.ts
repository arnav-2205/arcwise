import { defineConfig } from 'drizzle-kit';

// Generation only (`npm run db:generate`): reads the schema, writes SQL migrations to ./drizzle. No connection is needed.
export default defineConfig({
  dialect: 'postgresql',
  schema: './server/db/schema.ts',
  out: './drizzle',
});
