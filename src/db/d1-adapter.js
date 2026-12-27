/**
 * Cloudflare D1 database adapter matching the uniform async DB interface.
 * @param {import('@cloudflare/workers-types').D1Database} d1
 */
export function createD1Adapter(d1) {
  return {
    async all(sql, params = []) {
      const stmt = d1.prepare(sql);
      const bound = params.length > 0 ? stmt.bind(...params) : stmt;
      const result = await bound.all();
      return result.results ?? [];
    },

    async first(sql, params = []) {
      const stmt = d1.prepare(sql);
      const bound = params.length > 0 ? stmt.bind(...params) : stmt;
      const row = await bound.first();
      return row ?? null;
    },

    async run(sql, params = []) {
      const stmt = d1.prepare(sql);
      const bound = params.length > 0 ? stmt.bind(...params) : stmt;
      const result = await bound.run();
      return {
        changes: result.meta?.changes ?? 0,
        lastRowId: result.meta?.last_row_id ?? null,
      };
    },

    async exec(sql) {
      await d1.exec(sql);
    },
  };
}
