import type { Pool } from 'pg';

export interface LinkRecord {
  code: string;
  url: string;
  clicks: number;
  createdAt: string;
}

export class CodeConflictError extends Error {
  constructor(code: string) {
    super(`Short code already exists: ${code}`);
    this.name = 'CodeConflictError';
  }
}

export interface LinkStore {
  createLink(code: string, url: string): Promise<LinkRecord>;
  incrementAndGetUrl(code: string): Promise<string | null>;
  getStats(code: string): Promise<LinkRecord | null>;
  ping(): Promise<void>;
  close?(): Promise<void>;
}

// Fixed lock key so concurrent app replicas serialize initial schema creation.
const SCHEMA_LOCK_ID = 84729104;

interface LinkRow {
  code: string;
  url: string;
  clicks: string;
  created_at: Date;
}

function toLinkRecord(row: LinkRow): LinkRecord {
  return {
    code: row.code,
    url: row.url,
    clicks: Number(row.clicks),
    createdAt: row.created_at.toISOString(),
  };
}

export class PgLinkStore implements LinkStore {
  constructor(private readonly pool: Pool) {}

  async init(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK_ID]);
      await client.query(`
        CREATE TABLE IF NOT EXISTS links (
          id BIGSERIAL PRIMARY KEY,
          code VARCHAR(16) NOT NULL UNIQUE,
          url TEXT NOT NULL,
          clicks BIGINT NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback error so the original failure is preserved.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async createLink(code: string, url: string): Promise<LinkRecord> {
    try {
      const result = await this.pool.query<LinkRow>(
        `INSERT INTO links (code, url)
         VALUES ($1, $2)
         RETURNING code, url, clicks, created_at`,
        [code, url],
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error('Insert failed to return link row');
      }
      return toLinkRecord(row);
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === '23505') {
        throw new CodeConflictError(code);
      }
      throw err;
    }
  }

  async incrementAndGetUrl(code: string): Promise<string | null> {
    const result = await this.pool.query<{ url: string }>(
      `UPDATE links
       SET clicks = clicks + 1
       WHERE code = $1
       RETURNING url`,
      [code],
    );
    return result.rows[0]?.url ?? null;
  }

  async getStats(code: string): Promise<LinkRecord | null> {
    const result = await this.pool.query<LinkRow>(
      `SELECT code, url, clicks, created_at
       FROM links
       WHERE code = $1`,
      [code],
    );
    const row = result.rows[0];
    return row ? toLinkRecord(row) : null;
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
