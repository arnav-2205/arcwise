/** Per-user data: settings, finding feedback, sealed provider keys, usage imports. Every method is scoped by userId inside the SQL. */
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../client';
import { analyses, findingFeedback, providerKeys, repositories, usageImports, userSettings } from '../schema';
import type { FeedbackState, ProviderName } from '../types';
import { pgErrorCode, type Clock } from '../util';

export interface SettingsRecord {
  currency: 'INR' | 'USD';
  fxRate: number;
  fxAsOf: string;
  defaultDelta: number;
}
export const DEFAULT_SETTINGS: SettingsRecord = { currency: 'INR', fxRate: 83.5, fxAsOf: '2025-10-01', defaultDelta: 2 };

export interface UsageImportRecord {
  id: string;
  name: string;
  format: string;
  rows: number;
  importedAt: Date;
}

export interface UserDataRepository {
  getSettings(userId: string): Promise<SettingsRecord>;
  saveSettings(userId: string, settings: SettingsRecord): Promise<SettingsRecord>;

  /** Sets (or with null clears) the triage of a finding fingerprint. Returns false when the repository is not the user's. */
  setFeedback(userId: string, repositoryId: string, fingerprint: string, status: FeedbackState | null): Promise<boolean>;
  listFeedback(userId: string, repositoryId: string): Promise<Record<string, FeedbackState>>;

  /** Stores the sealed (already encrypted) blob and the last 4 characters for display; the plaintext key never reaches this layer. */
  saveProviderKey(userId: string, provider: ProviderName, sealed: unknown, last4: string): Promise<void>;
  getSealedKey(userId: string, provider: ProviderName): Promise<unknown | null>;
  providerKeyStatus(userId: string): Promise<Record<ProviderName, { last4: string } | null>>;
  deleteProviderKey(userId: string, provider: ProviderName): Promise<boolean>;

  /** Returns null when the analysis is not the user's. */
  addUsageImport(
    userId: string,
    analysisId: string,
    input: { name: string; format: string; rows: number },
  ): Promise<UsageImportRecord | null>;
  listUsageImports(userId: string, analysisId: string): Promise<UsageImportRecord[]>;
}

export function createUserDataRepository(db: Db, clock: Clock = () => new Date()): UserDataRepository {
  return {
    async getSettings(userId) {
      const [row] = await db.select().from(userSettings).where(eq(userSettings.userId, userId)).limit(1);
      if (!row) return { ...DEFAULT_SETTINGS };
      return { currency: row.currency === 'USD' ? 'USD' : 'INR', fxRate: row.fxRate, fxAsOf: row.fxAsOf, defaultDelta: row.defaultDelta };
    },

    async saveSettings(userId, s) {
      const values = { currency: s.currency, fxRate: s.fxRate, fxAsOf: s.fxAsOf, defaultDelta: s.defaultDelta };
      await db
        .insert(userSettings)
        .values({ userId, ...values })
        .onConflictDoUpdate({ target: userSettings.userId, set: values });
      return { ...s };
    },

    async setFeedback(userId, repositoryId, fingerprint, status) {
      // Ownership of the repository is part of the statement: INSERT ... SELECT ... FROM repositories WHERE id AND user_id.
      if (status === null) {
        const rows = await db
          .delete(findingFeedback)
          .where(
            and(
              eq(findingFeedback.userId, userId),
              eq(findingFeedback.repositoryId, repositoryId),
              eq(findingFeedback.fingerprint, fingerprint),
            ),
          )
          .returning({ f: findingFeedback.fingerprint });
        return rows.length > 0 || (await ownsRepository(db, userId, repositoryId));
      }
      const now = clock();
      try {
        // The repository id is resolved by a subquery that carries the ownership filter: another user's repository yields
        // NULL, which violates NOT NULL (23502) and is reported as "not yours" without confirming the row exists.
        const owned = sql`(SELECT ${repositories.id} FROM ${repositories} WHERE ${repositories.id} = ${repositoryId} AND ${repositories.userId} = ${userId})`;
        await db
          .insert(findingFeedback)
          .values({ userId, repositoryId: owned as unknown as string, fingerprint, status, updatedAt: now })
          .onConflictDoUpdate({
            target: [findingFeedback.userId, findingFeedback.repositoryId, findingFeedback.fingerprint],
            set: { status, updatedAt: now },
          });
        return true;
      } catch (err) {
        if (pgErrorCode(err) === '23502') return false;
        throw err;
      }
    },

    async listFeedback(userId, repositoryId) {
      const rows = await db
        .select({ fingerprint: findingFeedback.fingerprint, status: findingFeedback.status })
        .from(findingFeedback)
        .where(and(eq(findingFeedback.userId, userId), eq(findingFeedback.repositoryId, repositoryId)));
      return Object.fromEntries(rows.map(r => [r.fingerprint, r.status]));
    },

    async saveProviderKey(userId, provider, sealed, last4) {
      await db
        .insert(providerKeys)
        .values({ userId, provider, sealed, last4, createdAt: clock() })
        .onConflictDoUpdate({ target: [providerKeys.userId, providerKeys.provider], set: { sealed, last4, createdAt: clock() } });
    },

    async getSealedKey(userId, provider) {
      const [row] = await db
        .select({ sealed: providerKeys.sealed })
        .from(providerKeys)
        .where(and(eq(providerKeys.userId, userId), eq(providerKeys.provider, provider)))
        .limit(1);
      return row ? row.sealed : null;
    },

    async providerKeyStatus(userId) {
      const rows = await db
        .select({ provider: providerKeys.provider, last4: providerKeys.last4 })
        .from(providerKeys)
        .where(eq(providerKeys.userId, userId));
      const out: Record<ProviderName, { last4: string } | null> = { openai: null, anthropic: null };
      for (const r of rows) out[r.provider] = { last4: r.last4 };
      return out;
    },

    async deleteProviderKey(userId, provider) {
      const rows = await db
        .delete(providerKeys)
        .where(and(eq(providerKeys.userId, userId), eq(providerKeys.provider, provider)))
        .returning({ id: providerKeys.id });
      return rows.length > 0;
    },

    async addUsageImport(userId, analysisId, input) {
      const now = clock();
      const owned = sql`(SELECT ${analyses.id} FROM ${analyses} WHERE ${analyses.id} = ${analysisId} AND ${analyses.userId} = ${userId})`;
      try {
        const rows = await db
          .insert(usageImports)
          .values({ analysisId: owned as unknown as string, name: input.name, format: input.format, rows: input.rows, importedAt: now })
          .returning({
            id: usageImports.id,
            name: usageImports.name,
            format: usageImports.format,
            rows: usageImports.rows,
            importedAt: usageImports.importedAt,
          });
        return rows[0] ?? null;
      } catch (err) {
        if (pgErrorCode(err) === '23502') return null;
        throw err;
      }
    },

    async listUsageImports(userId, analysisId) {
      return db
        .select({
          id: usageImports.id,
          name: usageImports.name,
          format: usageImports.format,
          rows: usageImports.rows,
          importedAt: usageImports.importedAt,
        })
        .from(usageImports)
        .innerJoin(analyses, eq(analyses.id, usageImports.analysisId))
        .where(and(eq(analyses.id, analysisId), eq(analyses.userId, userId)))
        .orderBy(asc(usageImports.importedAt), asc(usageImports.id));
    },
  };
}

async function ownsRepository(db: Db, userId: string, repositoryId: string): Promise<boolean> {
  const rows = await db
    .select({ id: repositories.id })
    .from(repositories)
    .where(and(eq(repositories.id, repositoryId), eq(repositories.userId, userId)))
    .limit(1);
  return rows.length > 0;
}
