import { Hono } from 'hono';
import { Env, UserSession, TunnelRecord, TunnelTrafficLog } from '../types';
import { requireAuth } from '../auth';

export const exposeRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

let tunnelsSchemaEnsured = false;

export async function ensureTunnelsSchema(db: D1Database) {
  if (tunnelsSchemaEnsured) return;
  try {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS tunnels (
          slug TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          name TEXT,
          local_target TEXT,
          access_mode TEXT NOT NULL DEFAULT 'public',
          access_password TEXT,
          status TEXT NOT NULL DEFAULT 'offline',
          request_count INTEGER NOT NULL DEFAULT 0,
          last_connected_at INTEGER,
          last_active_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`
      )
      .run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_tunnels_user ON tunnels (user_id)').run();
  } catch {}
  tunnelsSchemaEnsured = true;
}

const SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/;
const RESERVED_SLUGS = new Set(['www', 'api', 'admin', 'auth', 'net', 'book', 'blog', 'webhook', 'mail', 'static']);

export function normalizeSlug(raw: string): string {
  return raw.trim().toLowerCase().replace(/^t-/, '');
}

export function validateSlug(slug: string): { valid: boolean; error?: string } {
  if (!slug) return { valid: false, error: '隧道标识不能为空' };
  if (slug.length > 30) return { valid: false, error: '隧道标识长度不能超过 30 个字符' };
  if (slug.includes('--')) {
    return { valid: false, error: '隧道标识不能包含双连字符 (--) ，该符号保留用于通配域名分隔' };
  }
  if (!SLUG_REGEX.test(slug)) {
    return { valid: false, error: '隧道标识仅支持小写字母、数字和单连字符 (-)，且不能以连字符开头或结尾' };
  }
  if (RESERVED_SLUGS.has(slug)) {
    return { valid: false, error: `"${slug}" 为系统保留名称，请换一个标识` };
  }
  return { valid: true };
}

function isWildcardTarget(target: string): boolean {
  return /^https?:\/\/\*\./i.test(target.trim());
}

function generateRandomSlug(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

function buildPublicUrl(slug: string, reqUrl: string, env: Env, isLocalDev = false): string {
  const url = new URL(reqUrl);
  const rootDomain = env.ROOT_DOMAIN || 'b1uegrey.xyz';
  const prefix = env.TUNNEL_PREFIX || 't-';

  if (isLocalDev) {
    return `http://127.0.0.1:8787/_t/${slug}`;
  }
  return `https://${prefix}${slug}.${rootDomain}`;
}

function getTunnelStub(env: Env, slug: string): DurableObjectStub {
  const id = env.TUNNEL_HUB.idFromName(slug);
  return env.TUNNEL_HUB.get(id);
}

// -----------------------------------------------------------------
// 1. 内网 CLI 建立反向 WebSocket 隧道连接
// GET /api/expose/connect?slug=demo&target=http://127.0.0.1:3000&mode=public
// -----------------------------------------------------------------
exposeRouter.get('/expose/connect', requireAuth, async (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.json({ error: 'Expected Upgrade: websocket' }, 426);
  }

  await ensureTunnelsSchema(c.env.DB);
  const user = c.get('user');

  const rawSlug = c.req.query('slug');
  const slug = rawSlug ? normalizeSlug(rawSlug) : generateRandomSlug();
  const check = validateSlug(slug);
  if (!check.valid) {
    return c.json({ error: check.error }, 400);
  }

  const localTarget = (c.req.query('target') || 'http://127.0.0.1:3000').trim();
  const modeParam = c.req.query('mode');
  const passwordParam = c.req.query('password');
  const nameParam = c.req.query('name');

  const existing = await c.env.DB.prepare('SELECT * FROM tunnels WHERE slug = ?')
    .bind(slug)
    .first<TunnelRecord>();

  if (existing && existing.user_id !== user.id && user.role !== 'admin') {
    return c.json({ error: `子域标识 "${slug}" 已被其他用户占用，请更换 -n 名称` }, 403);
  }

  const now = Date.now();
  const validModes = new Set(['public', 'password', 'sso']);
  const defaultMode = isWildcardTarget(localTarget) ? 'sso' : 'public';
  const finalMode = (modeParam && validModes.has(modeParam)
    ? modeParam
    : existing?.access_mode || defaultMode) as 'public' | 'password' | 'sso';
  const finalPassword =
    passwordParam !== undefined ? passwordParam : (existing?.access_password ?? null);
  const finalName = nameParam?.trim() || existing?.name || slug;

  if (existing) {
    await c.env.DB.prepare(
      `UPDATE tunnels
       SET local_target = ?, access_mode = ?, access_password = ?, name = ?,
           status = 'online', last_connected_at = ?, last_active_at = ?, updated_at = ?
       WHERE slug = ?`
    )
      .bind(localTarget, finalMode, finalPassword, finalName, now, now, now, slug)
      .run();
  } else {
    await c.env.DB.prepare(
      `INSERT INTO tunnels (slug, user_id, name, local_target, access_mode, access_password, status, request_count, last_connected_at, last_active_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'online', 0, ?, ?, ?, ?)`
    )
      .bind(slug, user.id, finalName, localTarget, finalMode, finalPassword, now, now, now, now)
      .run();
  }

  const stub = getTunnelStub(c.env, slug);
  const doUrl = new URL('http://tunnel.internal/connect');
  doUrl.searchParams.set('slug', slug);
  doUrl.searchParams.set('ownerId', existing?.user_id || user.id);
  doUrl.searchParams.set('localTarget', localTarget);
  doUrl.searchParams.set('accessMode', finalMode);
  doUrl.searchParams.set('name', finalName);
  if (finalPassword !== null) {
    doUrl.searchParams.set('accessPassword', finalPassword);
  }

  // 将原始 WebSocket 升级请求透传给 Durable Object
  const upgradeReq = new Request(doUrl.toString(), {
    method: 'GET',
    headers: c.req.raw.headers,
  });

  return stub.fetch(upgradeReq);
});

// -----------------------------------------------------------------
// 2. 获取当前用户的全部穿透隧道列表（含实时在线状态）
// GET /api/tunnels
// -----------------------------------------------------------------
exposeRouter.get('/tunnels', requireAuth, async (c) => {
  await ensureTunnelsSchema(c.env.DB);
  const user = c.get('user');

  const query =
    user.role === 'admin'
      ? c.env.DB.prepare('SELECT * FROM tunnels ORDER BY updated_at DESC LIMIT 100')
      : c.env.DB.prepare('SELECT * FROM tunnels WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100').bind(user.id);

  const { results } = await query.all<TunnelRecord>();
  const rows = results || [];

  // 并行从各 TunnelHub DO 查询精准在线状态与实时请求数
  const enriched = await Promise.all(
    rows.map(async (row) => {
      let liveOnline = false;
      let liveCount = row.request_count || 0;
      let liveWsCount = 0;
      let liveConnectedAt = row.last_connected_at || null;
      let liveLocalTarget = row.local_target || '';

      try {
        const stub = getTunnelStub(c.env, row.slug);
        const res = await stub.fetch('http://tunnel.internal/status');
        if (res.ok) {
          const data: any = await res.json();
          liveOnline = Boolean(data.online);
          liveCount = typeof data.requestCount === 'number' ? data.requestCount : liveCount;
          liveWsCount = typeof data.activeWsCount === 'number' ? data.activeWsCount : 0;
          if (data.connectedAt) liveConnectedAt = data.connectedAt;
          if (data.localTarget) liveLocalTarget = data.localTarget;
        }
      } catch {}

      return {
        ...row,
        local_target: liveLocalTarget || row.local_target,
        status: liveOnline ? 'online' : 'offline',
        request_count: liveCount,
        active_ws_count: liveWsCount,
        last_connected_at: liveConnectedAt,
        has_password: Boolean(row.access_password),
        access_password: row.access_password || '',
        public_url: buildPublicUrl(row.slug, c.req.url, c.env, !c.req.header('cf-ray')),
      };
    })
  );

  // 在线隧道排在最前面
  enriched.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'online' ? -1 : 1;
    return (b.updated_at || 0) - (a.updated_at || 0);
  });

  return c.json({
    tunnels: enriched,
    meta: {
      appDomain: c.env.APP_DOMAIN || 'net.b1uegrey.xyz',
      rootDomain: c.env.ROOT_DOMAIN || 'b1uegrey.xyz',
      tunnelPrefix: c.env.TUNNEL_PREFIX || 't-',
    },
  });
});

// -----------------------------------------------------------------
// 3. 预创建 / 预留隧道配置
// POST /api/tunnels
// -----------------------------------------------------------------
exposeRouter.post('/tunnels', requireAuth, async (c) => {
  await ensureTunnelsSchema(c.env.DB);
  const user = c.get('user');

  const body = (await c.req.json().catch(() => ({}))) as {
    slug?: string;
    name?: string;
    local_target?: string;
    access_mode?: 'public' | 'password' | 'sso';
    access_password?: string;
  };

  const slug = body.slug ? normalizeSlug(body.slug) : generateRandomSlug();
  const check = validateSlug(slug);
  if (!check.valid) {
    return c.json({ error: check.error }, 400);
  }

  const existing = await c.env.DB.prepare('SELECT * FROM tunnels WHERE slug = ?')
    .bind(slug)
    .first<TunnelRecord>();

  if (existing) {
    if (existing.user_id !== user.id && user.role !== 'admin') {
      return c.json({ error: `隧道标识 "${slug}" 已被其他用户占用` }, 409);
    }
    return c.json({ error: `隧道 "${slug}" 已存在，可直接编辑或使用 CLI 连接` }, 409);
  }

  const localTarget = (body.local_target || 'http://127.0.0.1:3000').trim();
  const defaultMode = isWildcardTarget(localTarget) ? 'sso' : 'public';
  const accessMode = body.access_mode && ['public', 'password', 'sso'].includes(body.access_mode)
    ? body.access_mode
    : defaultMode;
  const accessPassword = body.access_password?.trim() || null;
  if (accessMode === 'password' && !accessPassword) {
    return c.json({ error: '口令保护模式必须设置访问密码' }, 400);
  }

  const now = Date.now();
  const name = (body.name || slug).trim();

  await c.env.DB.prepare(
    `INSERT INTO tunnels (slug, user_id, name, local_target, access_mode, access_password, status, request_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'offline', 0, ?, ?)`
  )
    .bind(slug, user.id, name, localTarget, accessMode, accessPassword, now, now)
    .run();

  // 同步配置到 DO
  try {
    const stub = getTunnelStub(c.env, slug);
    await stub.fetch('http://tunnel.internal/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        ownerId: user.id,
        name,
        localTarget,
        accessMode,
        accessPassword,
      }),
    });
  } catch {}

  const created = await c.env.DB.prepare('SELECT * FROM tunnels WHERE slug = ?')
    .bind(slug)
    .first<TunnelRecord>();

  return c.json(
    {
      tunnel: {
        ...created,
        public_url: buildPublicUrl(slug, c.req.url, c.env, !c.req.header('cf-ray')),
      },
    },
    201
  );
});

// -----------------------------------------------------------------
// 4. 更新隧道权限、密码、备注或目标地址（实时热生效）
// PATCH /api/tunnels/:slug
// -----------------------------------------------------------------
exposeRouter.patch('/tunnels/:slug', requireAuth, async (c) => {
  await ensureTunnelsSchema(c.env.DB);
  const user = c.get('user');
  const slug = normalizeSlug(c.req.param('slug') || '');

  const existing = await c.env.DB.prepare('SELECT * FROM tunnels WHERE slug = ?')
    .bind(slug)
    .first<TunnelRecord>();

  if (!existing) {
    return c.json({ error: '隧道不存在' }, 404);
  }
  if (existing.user_id !== user.id && user.role !== 'admin') {
    return c.json({ error: '无权修改该隧道配置' }, 403);
  }

  const body = (await c.req.json().catch(() => ({}))) as {
    name?: string;
    local_target?: string;
    access_mode?: 'public' | 'password' | 'sso';
    access_password?: string | null;
  };

  const name = body.name !== undefined ? body.name.trim() || slug : existing.name || slug;
  const localTarget = body.local_target !== undefined ? body.local_target.trim() : existing.local_target || '';
  const accessMode =
    body.access_mode && ['public', 'password', 'sso'].includes(body.access_mode)
      ? body.access_mode
      : existing.access_mode;
  const accessPassword =
    body.access_password !== undefined ? (body.access_password?.trim() || null) : existing.access_password ?? null;

  if (accessMode === 'password' && !accessPassword) {
    return c.json({ error: '切换到口令保护模式前请设置访问密码' }, 400);
  }

  const now = Date.now();
  await c.env.DB.prepare(
    `UPDATE tunnels
     SET name = ?, local_target = ?, access_mode = ?, access_password = ?, updated_at = ?
     WHERE slug = ?`
  )
    .bind(name, localTarget, accessMode, accessPassword, now, slug)
    .run();

  // 立即热同步到 Durable Object
  try {
    const stub = getTunnelStub(c.env, slug);
    await stub.fetch('http://tunnel.internal/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        ownerId: existing.user_id,
        name,
        localTarget,
        accessMode,
        accessPassword,
      }),
    });
  } catch {}

  return c.json({
    success: true,
    tunnel: {
      ...existing,
      name,
      local_target: localTarget,
      access_mode: accessMode,
      access_password: accessPassword || '',
      updated_at: now,
      public_url: buildPublicUrl(slug, c.req.url, c.env, !c.req.header('cf-ray')),
    },
  });
});

// -----------------------------------------------------------------
// 5. 获取单条隧道的实时状态与流量日志 (类似 ngrok Inspector)
// GET /api/tunnels/:slug/logs
// -----------------------------------------------------------------
exposeRouter.get('/tunnels/:slug/logs', requireAuth, async (c) => {
  await ensureTunnelsSchema(c.env.DB);
  const user = c.get('user');
  const slug = normalizeSlug(c.req.param('slug') || '');

  const existing = await c.env.DB.prepare('SELECT * FROM tunnels WHERE slug = ?')
    .bind(slug)
    .first<TunnelRecord>();

  if (!existing) {
    return c.json({ error: '隧道不存在' }, 404);
  }
  if (existing.user_id !== user.id && user.role !== 'admin') {
    return c.json({ error: '无权查看该隧道日志' }, 403);
  }

  const stub = getTunnelStub(c.env, slug);
  const res = await stub.fetch('http://tunnel.internal/status');
  const data = (await res.json().catch(() => ({}))) as {
    online?: boolean;
    localTarget?: string;
    connectedAt?: number | null;
    requestCount?: number;
    activeWsCount?: number;
    recentLogs?: TunnelTrafficLog[];
  };

  return c.json({
    slug,
    online: Boolean(data.online),
    localTarget: data.localTarget || existing.local_target || '',
    connectedAt: data.connectedAt || existing.last_connected_at || null,
    requestCount: data.requestCount || 0,
    activeWsCount: data.activeWsCount || 0,
    logs: data.recentLogs || [],
    publicUrl: buildPublicUrl(slug, c.req.url, c.env, !c.req.header('cf-ray')),
  });
});

// -----------------------------------------------------------------
// 6. 清空单条隧道的近期流量日志
// DELETE /api/tunnels/:slug/logs
// -----------------------------------------------------------------
exposeRouter.delete('/tunnels/:slug/logs', requireAuth, async (c) => {
  await ensureTunnelsSchema(c.env.DB);
  const user = c.get('user');
  const slug = normalizeSlug(c.req.param('slug') || '');

  const existing = await c.env.DB.prepare('SELECT * FROM tunnels WHERE slug = ?')
    .bind(slug)
    .first<TunnelRecord>();

  if (!existing) return c.json({ error: '隧道不存在' }, 404);
  if (existing.user_id !== user.id && user.role !== 'admin') {
    return c.json({ error: '无权操作该隧道' }, 403);
  }

  const stub = getTunnelStub(c.env, slug);
  await stub.fetch('http://tunnel.internal/logs', { method: 'DELETE' });
  return c.json({ success: true });
});

// -----------------------------------------------------------------
// 7. 强制断开在线隧道
// POST /api/tunnels/:slug/disconnect
// -----------------------------------------------------------------
exposeRouter.post('/tunnels/:slug/disconnect', requireAuth, async (c) => {
  await ensureTunnelsSchema(c.env.DB);
  const user = c.get('user');
  const slug = normalizeSlug(c.req.param('slug') || '');

  const existing = await c.env.DB.prepare('SELECT * FROM tunnels WHERE slug = ?')
    .bind(slug)
    .first<TunnelRecord>();

  if (!existing) return c.json({ error: '隧道不存在' }, 404);
  if (existing.user_id !== user.id && user.role !== 'admin') {
    return c.json({ error: '无权断开该隧道' }, 403);
  }

  const stub = getTunnelStub(c.env, slug);
  await stub.fetch('http://tunnel.internal/disconnect', { method: 'POST' });
  await c.env.DB.prepare('UPDATE tunnels SET status = ?, updated_at = ? WHERE slug = ?')
    .bind('offline', Date.now(), slug)
    .run();

  return c.json({ success: true });
});

// -----------------------------------------------------------------
// 8. 删除隧道记录（先断开再删）
// DELETE /api/tunnels/:slug
// -----------------------------------------------------------------
exposeRouter.delete('/tunnels/:slug', requireAuth, async (c) => {
  await ensureTunnelsSchema(c.env.DB);
  const user = c.get('user');
  const slug = normalizeSlug(c.req.param('slug') || '');

  const existing = await c.env.DB.prepare('SELECT * FROM tunnels WHERE slug = ?')
    .bind(slug)
    .first<TunnelRecord>();

  if (!existing) return c.json({ error: '隧道不存在' }, 404);
  if (existing.user_id !== user.id && user.role !== 'admin') {
    return c.json({ error: '无权删除该隧道' }, 403);
  }

  try {
    const stub = getTunnelStub(c.env, slug);
    await stub.fetch('http://tunnel.internal/disconnect', { method: 'POST' });
    await stub.fetch('http://tunnel.internal/logs', { method: 'DELETE' });
  } catch {}

  await c.env.DB.prepare('DELETE FROM tunnels WHERE slug = ?').bind(slug).run();
  return c.json({ success: true });
});
