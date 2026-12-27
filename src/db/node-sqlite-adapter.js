import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Node.js built-in SQLite adapter (Node 22+ --experimental-sqlite)
 * Mirrors the exact async API of createD1Adapter so all SQL and Actions
 * run identically in local development, automated tests, and Cloudflare D1.
 */
export function createNodeSqliteAdapter(dbPath = ':memory:', migrationsDir = null) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA foreign_keys = ON;');

  if (migrationsDir && fs.existsSync(migrationsDir)) {
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      sqlite.exec(sql);
    }
  }

  return {
    raw: sqlite,

    async all(sql, params = []) {
      const stmt = sqlite.prepare(sql);
      const rows = stmt.all(...params);
      return rows.map((row) => ({ ...row }));
    },

    async first(sql, params = []) {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(...params);
      return row ? { ...row } : null;
    },

    async run(sql, params = []) {
      const stmt = sqlite.prepare(sql);
      const res = stmt.run(...params);
      return {
        changes: Number(res.changes ?? 0),
        lastRowId: res.lastInsertRowid != null ? Number(res.lastInsertRowid) : null,
      };
    },

    async exec(sql) {
      sqlite.exec(sql);
    },

    close() {
      sqlite.close();
    },
  };
}
