import { ActionError, READ_ACTIONS, WRITE_ACTIONS, executeAction } from './actions.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function extractApiKey(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return (request.headers.get('X-API-Key') || '').trim();
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Shared HTTP API handler used by both Cloudflare Workers and local Node server.
 */
export async function handleApiRequest(request, { db, env = {}, runtime = 'cloudflare-workers' }) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const configuredKey = String(env.ADMIN_API_KEY || '').trim();
  const paperSyncKey = String(env.PAPER_SYNC_KEY || '').trim();
  const requireAuthForRead = String(env.REQUIRE_AUTH_FOR_READ || 'false').toLowerCase() === 'true';

  if (pathname === '/api/health') {
    return jsonResponse({
      ok: true,
      runtime,
      auth_required: Boolean(configuredKey),
      read_auth_required: Boolean(configuredKey) && requireAuthForRead,
      timestamp: new Date().toISOString(),
    });
  }

  const match = pathname.match(/^\/api\/actions\/([a-zA-Z0-9_-]+)$/);
  if (!match) {
    return jsonResponse({ ok: false, error: 'Not Found', code: 'NOT_FOUND' }, 404);
  }

  const actionName = match[1].toLowerCase();
  const isRead = READ_ACTIONS.has(actionName);
  const isWrite = WRITE_ACTIONS.has(actionName);

  if (!isRead && !isWrite) {
    return jsonResponse({ ok: false, error: `未知 Action：${actionName}`, code: 'UNKNOWN_ACTION' }, 404);
  }

  if (isWrite && request.method !== 'POST') {
    return jsonResponse(
      { ok: false, error: `Action ${actionName} 僅支援 POST 方法`, code: 'METHOD_NOT_ALLOWED' },
      405
    );
  }

  if (isRead && request.method !== 'GET' && request.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'Method Not Allowed', code: 'METHOD_NOT_ALLOWED' }, 405);
  }

  // Auth verification (syncpaper also accepts dedicated least-privilege PAPER_SYNC_KEY)
  const needsAuth = Boolean(configuredKey || (actionName === 'syncpaper' && paperSyncKey)) && (isWrite || requireAuthForRead);
  if (needsAuth) {
    const provided = extractApiKey(request);
    const okAdmin = Boolean(configuredKey) && Boolean(provided) && constantTimeEqual(provided, configuredKey);
    const okPaperSync =
      actionName === 'syncpaper' && Boolean(paperSyncKey) && Boolean(provided) && constantTimeEqual(provided, paperSyncKey);
    if (!okAdmin && !okPaperSync) {
      return jsonResponse(
        {
          ok: false,
          error: '未授權：請提供有效的 API Key（Authorization: Bearer <key> 或 X-API-Key）',
          code: 'UNAUTHORIZED',
        },
        401
      );
    }
  }

  let payload = {};
  if (request.method === 'POST') {
    const text = await request.text();
    if (text.trim()) {
      try {
        payload = JSON.parse(text);
      } catch {
        return jsonResponse({ ok: false, error: '請求主體不是合法的 JSON 格式', code: 'INVALID_JSON' }, 400);
      }
    }
  } else {
    for (const [k, v] of url.searchParams.entries()) {
      payload[k] = v;
    }
  }

  try {
    const result = await executeAction(actionName, payload, { db, env });
    return jsonResponse({ ok: true, action: actionName, data: result }, 200);
  } catch (err) {
    if (err instanceof ActionError) {
      return jsonResponse(
        { ok: false, action: actionName, error: err.message, code: err.code, details: err.details },
        err.status
      );
    }
    console.error(`[Management Room] Action ${actionName} error:`, err);
    return jsonResponse(
      { ok: false, action: actionName, error: '伺服器內部錯誤', code: 'INTERNAL_ERROR' },
      500
    );
  }
}
