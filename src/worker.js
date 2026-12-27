import { createD1Adapter } from './db/d1-adapter.js';
import { handleApiRequest } from './core/http.js';
import { handlePaperRequest } from './core/paper.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      if (!env.DB) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'D1 資料庫尚未綁定（env.DB 未設定）。請檢查 wrangler.toml 中的 [[d1_databases]] 設定。',
            code: 'DB_NOT_BOUND',
          }),
          { status: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
        );
      }
      const db = createD1Adapter(env.DB);
      const paperRes = await handlePaperRequest(request, { db, env });
      if (paperRes) return paperRes;
      return handleApiRequest(request, { db, env, runtime: 'cloudflare-workers' });
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Management Room Worker is running. Static assets not bound.', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },
};
