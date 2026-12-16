import { DurableObject } from 'cloudflare:workers';
import { verify } from 'hono/jwt';
import { Env, TunnelTrafficLog } from '../types';
import { DEFAULT_JWT_SECRET } from '../auth';

const FRAME_REQ_CHUNK = 1;
const FRAME_RES_CHUNK = 2;
const FRAME_WS_C2S_BIN = 3;
const FRAME_WS_S2C_BIN = 4;
const MAX_WS_CHUNK_SIZE = 256 * 1024; // 256KB per WebSocket binary frame (CF limit is 1MB)
const HEADER_TIMEOUT_MS = 30_000;
const WS_OPEN_TIMEOUT_MS = 15_000;
const MAX_RECENT_LOGS = 50;

const HEARTBEAT_PING = '__edgenet_ping__';
const HEARTBEAT_PONG = '__edgenet_pong__';

const HOP_BY_HOP_REQ_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-ew-via',
  'cdn-loop',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-tunnel-host',
  'x-tunnel-wildcard-sub',
  'accept-encoding',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-accept',
  'sec-websocket-protocol',
]);

const HOP_BY_HOP_RES_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

interface TunnelConfig {
  slug: string;
  ownerId: string;
  name?: string;
  localTarget: string;
  accessMode: 'public' | 'password' | 'sso';
  accessPassword?: string | null;
  connectedAt?: number;
}

interface AgentAttachment {
  role: 'agent';
  slug: string;
  ownerId: string;
  localTarget: string;
  connectedAt: number;
}

interface VisitorAttachment {
  role: 'visitor';
  wsId: string;
  slug: string;
  path: string;
  openedAt: number;
}

type SocketAttachment = AgentAttachment | VisitorAttachment;

interface PendingRequest {
  id: string;
  method: string;
  path: string;
  slug: string;
  publicOrigin: string;
  localTarget: string;
  wildcardSuffix?: string | null;
  ip: string;
  userAgent: string;
  reqHeaders: Record<string, string>;
  reqBytes: number;
  resBytes: number;
  startedAt: number;
  headersSent: boolean;
  status: number;
  contentType: string;
  resHeaders: Record<string, string>;
  resolveResponse: (res: Response) => void;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  timeoutId: ReturnType<typeof setTimeout>;
  closed: boolean;
}

interface PendingWsOpen {
  id: string;
  slug: string;
  path: string;
  ip: string;
  userAgent: string;
  reqHeaders: Record<string, string>;
  startedAt: number;
  resolveResponse: (res: Response) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

function generateReqId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function sanitizeWsCloseCode(code?: number): number {
  if (typeof code === 'number' && (code === 1000 || (code >= 3000 && code <= 4999))) {
    return code;
  }
  return 1000;
}

function encodeBinaryFrame(frameType: number, reqId: string, payload: Uint8Array): Uint8Array {
  const idBytes = new TextEncoder().encode(reqId);
  const frame = new Uint8Array(2 + idBytes.length + payload.byteLength);
  frame[0] = frameType;
  frame[1] = idBytes.length;
  frame.set(idBytes, 2);
  frame.set(payload, 2 + idBytes.length);
  return frame;
}

function sendBinaryChunks(ws: WebSocket, frameType: number, reqId: string, data: Uint8Array): void {
  if (data.byteLength <= MAX_WS_CHUNK_SIZE) {
    ws.send(encodeBinaryFrame(frameType, reqId, data));
    return;
  }
  for (let offset = 0; offset < data.byteLength; offset += MAX_WS_CHUNK_SIZE) {
    const slice = data.subarray(offset, Math.min(offset + MAX_WS_CHUNK_SIZE, data.byteLength));
    ws.send(encodeBinaryFrame(frameType, reqId, slice));
  }
}

function stripSensitiveCookies(cookieHeader: string): string {
  const filtered = cookieHeader
    .split(';')
    .map((p) => p.trim())
    .filter((part) => {
      if (!part) return false;
      const eq = part.indexOf('=');
      const name = (eq === -1 ? part : part.slice(0, eq)).trim();
      return name !== 'auth_token' && name !== '__edgenet_tauth';
    });
  return filtered.join('; ');
}

function extractCookieValue(cookieHeader: string, targetName: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name === targetName) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

function sanitizeSetCookie(value: string): string {
  // 统一剥离源站下发的所有 Domain=... 属性：
  // 1) 防止被穿透应用向主站根域 (.b1uegrey.xyz) 写 Cookie 污染 SSO
  // 2) 当反代机器 B 的内网域名 (如 gitlab.ap.immotors.com) 时，防止浏览器因域名不匹配拒收 Cookie 导致登录态丢失
  return value.replace(/;\s*domain\s*=\s*[^;]+/gi, '');
}

function parseWildcardTemplate(target: string): { protocol: string; suffix: string; port: string; basePath: string } | null {
  const m = target.trim().match(/^(https?:)\/\/\*(\.[a-z0-9][a-z0-9.-]*[a-z0-9])(:\d{1,5})?(\/.*)?$/i);
  if (!m) return null;
  return {
    protocol: m[1].toLowerCase(),
    suffix: m[2].toLowerCase(), // e.g. ".ap.immotors.com"
    port: m[3] || '',
    basePath: m[4] || '',
  };
}

function rewriteLocationHeader(
  location: string,
  resolvedTarget: string,
  publicOrigin: string,
  opts?: { slug?: string; wildcardSuffix?: string | null; rootDomain?: string; tunnelPrefix?: string }
): string {
  try {
    if (!location || !/^https?:\/\//i.test(location)) return location;
    const locUrl = new URL(location);
    const targetUrl = new URL(resolvedTarget);
    const pubUrl = new URL(publicOrigin);

    // 1. 同目标主机名跨 http/https 重定向 (含 localhost / 127.0.0.1 兼容)
    const locHost = locUrl.hostname.toLowerCase();
    const targetHost = targetUrl.hostname.toLowerCase();
    const samePort = (locUrl.port || '') === (targetUrl.port || '') || !locUrl.port;
    const isSameSingleTarget =
      (locHost === targetHost && samePort) ||
      ((targetHost === '127.0.0.1' || targetHost === 'localhost') &&
        (locHost === '127.0.0.1' || locHost === 'localhost') &&
        (locUrl.port || '') === (targetUrl.port || ''));

    if (isSameSingleTarget) {
      return `${publicOrigin}${locUrl.pathname}${locUrl.search}${locUrl.hash}`;
    }

    // 2. 通配域名跨子域重定向 (例如 gitlab.ap.immotors.com -> 302 https://sso.ap.immotors.com/login -> https://t-im--sso.b1uegrey.xyz/login)
    if (opts?.wildcardSuffix && opts.slug && locHost.endsWith(opts.wildcardSuffix)) {
      const otherSub = locHost.slice(0, -opts.wildcardSuffix.length);
      if (otherSub && /^[a-z0-9]([a-z0-9.-]{0,61}[a-z0-9])?$/.test(otherSub)) {
        const encodedSub = otherSub.replace(/\./g, '--');
        const prefix = opts.tunnelPrefix || 't-';
        const rootDomain = opts.rootDomain || 'b1uegrey.xyz';
        const portPart = pubUrl.port ? `:${pubUrl.port}` : '';
        return `${pubUrl.protocol}//${prefix}${opts.slug}--${encodedSub}.${rootDomain}${portPart}${locUrl.pathname}${locUrl.search}${locUrl.hash}`;
      }
    }
  } catch {}
  return location;
}

async function computePasswordToken(slug: string, password: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const data = enc.encode(`edgenet:tunnel:${slug}:${password}:${secret}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderStatusPage(opts: {
  code: number;
  title: string;
  subtitle: string;
  detail?: string;
  command?: string;
  appDomain: string;
}): Response {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${opts.code} · ${escapeHtml(opts.title)} - EdgeNet</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#020617;color:#e2e8f0;font-family:system-ui,-apple-system,sans-serif;padding:24px;}
    .card{max-width:520px;width:100%;background:#0f172a;border:1px solid #1e293b;border-radius:16px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,.45);}
    .badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-family:ui-monospace,monospace;padding:4px 10px;border-radius:999px;background:rgba(99,102,241,.15);color:#818cf8;border:1px solid rgba(99,102,241,.3);margin-bottom:16px;}
    h1{margin:0 0 8px;font-size:20px;color:#f8fafc;}
    p{margin:0 0 16px;font-size:14px;line-height:1.6;color:#94a3b8;}
    pre{margin:0 0 16px;padding:12px 14px;background:#020617;border:1px solid #1e293b;border-radius:10px;color:#34d399;font-size:12px;overflow-x:auto;font-family:ui-monospace,monospace;}
    .footer{display:flex;justify-content:space-between;align-items:center;padding-top:14px;border-top:1px solid #1e293b;font-size:12px;color:#64748b;}
    a{color:#818cf8;text-decoration:none;}
    a:hover{text-decoration:underline;}
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">⚡ EdgeNet Tunnel · HTTP ${opts.code}</div>
    <h1>${escapeHtml(opts.title)}</h1>
    <p>${escapeHtml(opts.subtitle)}</p>
    ${opts.detail ? `<p style="font-family:ui-monospace,monospace;font-size:12px;color:#fca5a5;">${escapeHtml(opts.detail)}</p>` : ''}
    ${opts.command ? `<pre>${escapeHtml(opts.command)}</pre>` : ''}
    <div class="footer">
      <span>Powered by EdgeNet</span>
      <a href="https://${escapeHtml(opts.appDomain)}">前往 EdgeNet 控制台 →</a>
    </div>
  </div>
</body>
</html>`;
  return new Response(html, {
    status: opts.code,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function renderPasswordGatePage(slug: string, redirectPath: string, errorMsg?: string): Response {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>访问受限 · t-${escapeHtml(slug)} - EdgeNet</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#020617;color:#e2e8f0;font-family:system-ui,-apple-system,sans-serif;padding:24px;}
    .card{max-width:400px;width:100%;background:#0f172a;border:1px solid #1e293b;border-radius:16px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,.45);}
    .badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-family:ui-monospace,monospace;padding:4px 10px;border-radius:999px;background:rgba(16,185,129,.12);color:#34d399;border:1px solid rgba(16,185,129,.3);margin-bottom:14px;}
    h1{margin:0 0 8px;font-size:18px;color:#f8fafc;}
    p{margin:0 0 18px;font-size:13px;color:#94a3b8;line-height:1.5;}
    input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #334155;background:#020617;color:#f8fafc;font-size:14px;outline:none;margin-bottom:12px;}
    input:focus{border-color:#6366f1;}
    button{width:100%;padding:10px 14px;border-radius:10px;border:none;background:#4f46e5;color:#fff;font-weight:600;font-size:14px;cursor:pointer;}
    button:hover{background:#4338ca;}
    .err{margin-bottom:12px;padding:8px 10px;border-radius:8px;background:rgba(244,63,94,.12);border:1px solid rgba(244,63,94,.3);color:#fda4af;font-size:12px;}
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">🔒 EdgeNet 受保护隧道</div>
    <h1>请输入访问口令</h1>
    <p>内网服务 <code style="color:#a5b4fc;">t-${escapeHtml(slug)}</code> 已开启口令保护，验证通过后即可访问。</p>
    ${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ''}
    <form method="POST" action="/__edgenet_unlock">
      <input type="hidden" name="redirect" value="${escapeHtml(redirectPath)}" />
      <input type="password" name="password" placeholder="输入隧道访问密码" autofocus required />
      <button type="submit">验证并进入</button>
    </form>
  </div>
</body>
</html>`;
  return new Response(html, {
    status: 401,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export class TunnelHub extends DurableObject<Env> {
  private pending = new Map<string, PendingRequest>();
  private pendingWsOpens = new Map<string, PendingWsOpen>();
  private recentLogs: TunnelTrafficLog[] | null = null;
  private cachedConfig: TunnelConfig | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // WebSocket Hibernation 自动心跳应答：使用专用心跳字面量，避免拦截被穿透应用自身的 "ping" 消息
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT_PING, HEARTBEAT_PONG));
  }

  private async getConfig(): Promise<TunnelConfig | null> {
    if (this.cachedConfig) return this.cachedConfig;
    const stored = await this.ctx.storage.get<TunnelConfig>('config');
    if (stored) {
      this.cachedConfig = stored;
      return stored;
    }
    return null;
  }

  private async setConfig(cfg: TunnelConfig): Promise<void> {
    this.cachedConfig = cfg;
    await this.ctx.storage.put('config', cfg);
  }

  private async getLogs(): Promise<TunnelTrafficLog[]> {
    if (this.recentLogs) return this.recentLogs;
    const stored = await this.ctx.storage.get<TunnelTrafficLog[]>('logs');
    this.recentLogs = stored || [];
    return this.recentLogs;
  }

  private async appendLog(entry: TunnelTrafficLog): Promise<void> {
    const logs = await this.getLogs();
    logs.unshift(entry);
    if (logs.length > MAX_RECENT_LOGS) {
      logs.length = MAX_RECENT_LOGS;
    }
    this.recentLogs = logs;
    await this.ctx.storage.put('logs', logs);
    const total = (await this.ctx.storage.get<number>('requestCount')) || 0;
    await this.ctx.storage.put('requestCount', total + 1);
  }

  private getActiveAgent(): WebSocket | null {
    const agents = this.ctx.getWebSockets('agent');
    if (agents.length === 0) return null;
    return agents[agents.length - 1];
  }

  private getVisitorSocket(wsId: string): WebSocket | null {
    const list = this.ctx.getWebSockets(`vid:${wsId}`);
    return list.length > 0 ? list[0] : null;
  }

  private closeAllVisitors(reason: string): void {
    for (const vws of this.ctx.getWebSockets('visitor')) {
      try {
        vws.close(1001, reason);
      } catch {}
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // ---------------------------------------------------------
    // 1. 内部控制面请求 (tunnel.internal)
    // ---------------------------------------------------------
    if (url.hostname === 'tunnel.internal') {
      // 1a. 内网 CLI 建立 WebSocket 长连接
      if (url.pathname === '/connect') {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
          return new Response('Expected Upgrade: websocket', { status: 426 });
        }

        const slug = url.searchParams.get('slug') || '';
        const ownerId = url.searchParams.get('ownerId') || '';
        const localTarget = url.searchParams.get('localTarget') || 'http://127.0.0.1:3000';
        const accessMode = (url.searchParams.get('accessMode') as TunnelConfig['accessMode']) || 'public';
        const accessPassword = url.searchParams.get('accessPassword');
        const name = url.searchParams.get('name') || slug;

        // 关闭同名的旧连接以及旧连接承载的所有访客 WS
        for (const oldWs of this.ctx.getWebSockets('agent')) {
          try {
            oldWs.close(4001, 'Replaced by a newer CLI connection');
          } catch {}
        }
        this.closeAllVisitors('Tunnel agent reconnected');
        this.failAllPending('隧道已重新连接，请刷新重试');

        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        const now = Date.now();

        this.ctx.acceptWebSocket(server, ['agent']);
        const attachment: AgentAttachment = {
          role: 'agent',
          slug,
          ownerId,
          localTarget,
          connectedAt: now,
        };
        server.serializeAttachment(attachment);

        const existing = await this.getConfig();
        await this.setConfig({
          slug,
          ownerId,
          name: name || existing?.name || slug,
          localTarget,
          accessMode: accessMode || existing?.accessMode || 'public',
          accessPassword: accessPassword !== null ? accessPassword : (existing?.accessPassword ?? null),
          connectedAt: now,
        });

        return new Response(null, { status: 101, webSocket: client });
      }

      // 1b. 更新隧道配置 (权限模式 / 密码 / 名称)
      if (url.pathname === '/config' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as Partial<TunnelConfig>;
        const existing = await this.getConfig();
        const merged: TunnelConfig = {
          slug: body.slug || existing?.slug || '',
          ownerId: body.ownerId || existing?.ownerId || '',
          name: body.name ?? existing?.name,
          localTarget: body.localTarget || existing?.localTarget || 'http://127.0.0.1:3000',
          accessMode: body.accessMode || existing?.accessMode || 'public',
          accessPassword: body.accessPassword !== undefined ? body.accessPassword : (existing?.accessPassword ?? null),
          connectedAt: existing?.connectedAt,
        };
        await this.setConfig(merged);
        return Response.json({ ok: true, config: merged });
      }

      // 1c. 查询实时状态与近期访问日志
      if (url.pathname === '/status' && request.method === 'GET') {
        const agent = this.getActiveAgent();
        const config = await this.getConfig();
        const attachment = agent ? (agent.deserializeAttachment() as AgentAttachment | null) : null;
        const logs = await this.getLogs();
        const requestCount = (await this.ctx.storage.get<number>('requestCount')) || 0;
        const activeWsCount = this.ctx.getWebSockets('visitor').length;

        return Response.json({
          online: !!agent,
          slug: attachment?.slug || config?.slug || '',
          localTarget: attachment?.localTarget || config?.localTarget || '',
          connectedAt: attachment?.connectedAt || config?.connectedAt || null,
          accessMode: config?.accessMode || 'public',
          requestCount,
          activeWsCount,
          recentLogs: logs,
        });
      }

      // 1d. 主动踢掉在线隧道
      if (url.pathname === '/disconnect' && request.method === 'POST') {
        const agents = this.ctx.getWebSockets('agent');
        for (const ws of agents) {
          try {
            ws.close(4002, 'Disconnected by user from EdgeNet Console');
          } catch {}
        }
        this.closeAllVisitors('Disconnected by user from EdgeNet Console');
        this.failAllPending('隧道已从控制台断开');
        return Response.json({ ok: true, disconnected: agents.length });
      }

      // 1e. 清空近期日志
      if (url.pathname === '/logs' && request.method === 'DELETE') {
        this.recentLogs = [];
        await this.ctx.storage.put('logs', []);
        return Response.json({ ok: true });
      }

      return new Response('Not Found', { status: 404 });
    }

    // ---------------------------------------------------------
    // 2. 公网访客访问穿透 Web 服务 (HTTP + WebSocket 全双工透传)
    // ---------------------------------------------------------
    return this.handlePublicRequest(request);
  }

  private async handlePublicRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const appDomain = this.env.APP_DOMAIN || 'net.b1uegrey.xyz';
    const tunnelPrefix = this.env.TUNNEL_PREFIX || 't-';

    // 从 Host 头优先提取 slug (本地开发若由 wrangler dev 重写 Host，则优先读取 X-Tunnel-Host)
    const isLocalDev = !request.headers.get('cf-ray');
    const overrideHost = isLocalDev ? (request.headers.get('x-tunnel-host') || '').trim().toLowerCase() : '';
    const rawHostWithPort = (overrideHost || request.headers.get('host') || url.host).toLowerCase();
    const rawHost = rawHostWithPort.split(':')[0];
    const publicOrigin = `${url.protocol}//${rawHostWithPort}`;
    const firstLabel = rawHost.split('.')[0] || '';
    const slugFromHost = firstLabel.startsWith(tunnelPrefix) ? firstLabel.slice(tunnelPrefix.length) : firstLabel;

    const agent = this.getActiveAgent();
    const config = await this.getConfig();
    const slug = config?.slug || slugFromHost;
    const isWsUpgrade = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';

    if (!agent) {
      const acceptsHtml = !isWsUpgrade && (request.headers.get('Accept') || '').includes('text/html');
      if (acceptsHtml) {
        return new Response(
          '<!doctype html><html><head><meta charset="utf-8"><title>404 Not Found</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#020617;color:#94a3b8;font-family:system-ui,sans-serif;"><div style="text-align:center;"><h1 style="margin:0;font-size:48px;color:#e2e8f0;font-weight:700;">404</h1><p style="margin:8px 0 0;font-size:14px;">Not Found</p></div></body></html>',
          {
            status: 404,
            headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
          }
        );
      }
      return new Response('404 Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    const attachment = (agent.deserializeAttachment() as AgentAttachment | null) || {
      role: 'agent' as const,
      slug,
      ownerId: config?.ownerId || '',
      localTarget: config?.localTarget || 'http://127.0.0.1:3000',
      connectedAt: Date.now(),
    };

    // 通配目标校验 (例如 https://*.ap.immotors.com <-> https://t-im--gitlab.b1uegrey.xyz)
    const wildcardTemplate = parseWildcardTemplate(attachment.localTarget);
    const wildcardSub = (request.headers.get('x-tunnel-wildcard-sub') || '').trim().toLowerCase();
    const isValidWildcardSub =
      Boolean(wildcardSub) &&
      /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(wildcardSub);

    if (wildcardTemplate && !isValidWildcardSub) {
      return new Response('404 Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (!wildcardTemplate && wildcardSub) {
      return new Response('404 Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    const resolvedTarget = wildcardTemplate
      ? `${wildcardTemplate.protocol}//${wildcardSub}${wildcardTemplate.suffix}${wildcardTemplate.port}${wildcardTemplate.basePath}`
      : attachment.localTarget;
    let resolvedTargetOrigin = '';
    try {
      resolvedTargetOrigin = new URL(resolvedTarget).origin;
    } catch {}

    const accessMode = config?.accessMode || 'public';
    const jwtSecret = this.env.JWT_SECRET || DEFAULT_JWT_SECRET;

    // 处理口令解锁表单提交
    if (!isWsUpgrade && accessMode === 'password' && url.pathname === '/__edgenet_unlock' && request.method === 'POST') {
      const formData = await request.formData().catch(() => null);
      const inputPwd = String(formData?.get('password') || '');
      const redirectTo = String(formData?.get('redirect') || '/');
      const safeRedirect = redirectTo.startsWith('/') && !redirectTo.startsWith('//') ? redirectTo : '/';

      if (config?.accessPassword && inputPwd === config.accessPassword) {
        const expected = await computePasswordToken(slug, config.accessPassword, jwtSecret);
        const isHttps = url.protocol === 'https:';
        const cookieFlags = `Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${isHttps ? '; Secure' : ''}`;
        return new Response(null, {
          status: 302,
          headers: {
            Location: safeRedirect,
            'Set-Cookie': `__edgenet_tauth=${expected}; ${cookieFlags}`,
          },
        });
      }
      return renderPasswordGatePage(slug, safeRedirect, '访问口令不正确，请重新输入');
    }

    // 权限校验：SSO 模式 (仅所有者或管理员可访问)
    if (accessMode === 'sso') {
      const cookieHeader = request.headers.get('Cookie') || '';
      const authHeader = request.headers.get('Authorization') || '';
      const token =
        (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null) ||
        url.searchParams.get('sso_token') ||
        extractCookieValue(cookieHeader, 'auth_token');

      let authorized = false;
      if (token) {
        try {
          const payload: any = await verify(token, jwtSecret, 'HS256');
          if (
            payload &&
            payload.sub &&
            payload.status !== 'disabled' &&
            (payload.sub === (config?.ownerId || attachment.ownerId) || payload.role === 'admin')
          ) {
            authorized = true;
          }
        } catch {}
      }

      if (!authorized) {
        const acceptsHtml = !isWsUpgrade && (request.headers.get('Accept') || '').includes('text/html');
        if (acceptsHtml) {
          const authUrl = this.env.AUTH_URL || 'https://auth.b1uegrey.xyz';
          return Response.redirect(`${authUrl}/?redirect=${encodeURIComponent(request.url)}`, 302);
        }
        return Response.json({ error: 'Unauthorized: SSO owner access required' }, { status: 401 });
      }
    }

    // 权限校验：Password 模式
    if (accessMode === 'password' && config?.accessPassword) {
      const cookieHeader = request.headers.get('Cookie') || '';
      const expected = await computePasswordToken(slug, config.accessPassword, jwtSecret);
      const cookieToken = extractCookieValue(cookieHeader, '__edgenet_tauth');
      let unlocked = cookieToken === expected;

      // 同时支持 HTTP Basic Auth (方便 curl / API 调试工具访问)
      if (!unlocked) {
        const authHeader = request.headers.get('Authorization') || '';
        if (authHeader.startsWith('Basic ')) {
          try {
            const decoded = atob(authHeader.slice(6).trim());
            const sep = decoded.indexOf(':');
            const pwd = sep === -1 ? decoded : decoded.slice(sep + 1);
            if (pwd === config.accessPassword) unlocked = true;
          } catch {}
        }
      }

      if (!unlocked) {
        const acceptsHtml = !isWsUpgrade && (request.headers.get('Accept') || '').includes('text/html');
        if (acceptsHtml) {
          return renderPasswordGatePage(slug, url.pathname + url.search);
        }
        return new Response('Password required', {
          status: 401,
          headers: { 'WWW-Authenticate': `Basic realm="EdgeNet Tunnel t-${slug}"` },
        });
      }
    }

    // ---------------------------------------------------------
    // 3. 构造转发请求头（严格剥离 auth_token 防止泄露主站 SSO 凭证）
    // ---------------------------------------------------------
    const forwardHeaders: [string, string][] = [];
    const reqHeadersObj: Record<string, string> = {};
    const clientIp = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || '127.0.0.1';
    const userAgent = request.headers.get('user-agent') || '';

    request.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_REQ_HEADERS.has(lower)) return;
      if (lower === 'cookie') {
        const cleaned = stripSensitiveCookies(value);
        if (cleaned) {
          forwardHeaders.push([key, cleaned]);
          reqHeadersObj[key] = cleaned;
        }
        return;
      }
      // 自动改写 Origin 与 Referer 为目标内网站点源，避免机器 B 的 CSRF / CORS 校验拒绝
      if (resolvedTargetOrigin && (lower === 'origin' || lower === 'referer')) {
        try {
          const hUrl = new URL(value);
          const hHost = hUrl.hostname.toLowerCase();
          if (
            hUrl.host.toLowerCase() === rawHostWithPort ||
            hHost === rawHost ||
            (isLocalDev && hHost === url.hostname.toLowerCase())
          ) {
            const rewritten =
              lower === 'origin'
                ? resolvedTargetOrigin
                : `${resolvedTargetOrigin}${hUrl.pathname}${hUrl.search}${hUrl.hash}`;
            forwardHeaders.push([key, rewritten]);
            reqHeadersObj[key] = rewritten;
            return;
          }
        } catch {}
      }
      forwardHeaders.push([key, value]);
      reqHeadersObj[key] = value;
    });

    forwardHeaders.push(['x-forwarded-host', rawHostWithPort]);
    forwardHeaders.push(['x-forwarded-proto', url.protocol.replace(':', '')]);
    forwardHeaders.push(['x-forwarded-for', clientIp]);
    // 故意不透传 Accept-Encoding，让内网源站优先返回明文，统一交由 Cloudflare 边缘按访客能力压缩

    const pathWithQuery = url.pathname + url.search;
    const displayLogPath = wildcardSub ? `[${wildcardSub}] ${pathWithQuery}` : pathWithQuery;

    // ---------------------------------------------------------
    // 3b. WebSocket 全双工透传分支 (Vite HMR / 实时聊天 / STT 等)
    // ---------------------------------------------------------
    if (isWsUpgrade) {
      return this.handlePublicWebSocketUpgrade({
        request,
        agent,
        slug,
        pathWithQuery,
        displayLogPath,
        wildcardSub: wildcardSub || undefined,
        forwardHeaders,
        reqHeadersObj,
        clientIp,
        userAgent,
      });
    }

    // ---------------------------------------------------------
    // 4. 标准 HTTP 双向分片流式反代分支
    // ---------------------------------------------------------
    const reqId = generateReqId();
    const method = request.method.toUpperCase();
    const hasBody = !['GET', 'HEAD'].includes(method) && request.body !== null;

    let resolveResponse!: (res: Response) => void;
    const responsePromise = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });

    const timeoutId = setTimeout(() => {
      const entry = this.pending.get(reqId);
      if (!entry || entry.headersSent) return;
      entry.closed = true;
      this.pending.delete(reqId);
      try {
        agent.send(JSON.stringify({ t: 'req_abort', id: reqId }));
      } catch {}

      this.ctx.waitUntil(
        this.appendLog({
          id: reqId,
          method,
          path: pathWithQuery,
          status: 504,
          durationMs: Date.now() - entry.startedAt,
          reqBytes: entry.reqBytes,
          resBytes: 0,
          ip: clientIp,
          userAgent,
          contentType: '',
          reqHeaders: reqHeadersObj,
          error: 'Local service response timeout (30s)',
          timestamp: entry.startedAt,
        })
      );

      entry.resolveResponse(
        renderStatusPage({
          code: 504,
          title: '内网服务响应超时',
          subtitle: `隧道 t-${slug} 在线，但本地目标 ${attachment.localTarget} 在 30 秒内未返回响应头。`,
          appDomain,
        })
      );
    }, HEADER_TIMEOUT_MS);

    const pendingEntry: PendingRequest = {
      id: reqId,
      method,
      path: displayLogPath,
      slug,
      publicOrigin,
      localTarget: resolvedTarget,
      wildcardSuffix: wildcardTemplate?.suffix || null,
      ip: clientIp,
      userAgent,
      reqHeaders: reqHeadersObj,
      reqBytes: 0,
      resBytes: 0,
      startedAt: Date.now(),
      headersSent: false,
      status: 0,
      contentType: '',
      resHeaders: {},
      resolveResponse,
      timeoutId,
      closed: false,
    };

    this.pending.set(reqId, pendingEntry);

    try {
      agent.send(
        JSON.stringify({
          t: 'req_start',
          id: reqId,
          method,
          path: pathWithQuery,
          ...(wildcardSub ? { sub: wildcardSub } : {}),
          headers: forwardHeaders,
          hasBody,
        })
      );
    } catch (err: any) {
      clearTimeout(timeoutId);
      this.pending.delete(reqId);
      return renderStatusPage({
        code: 502,
        title: '无法发送请求到内网客户端',
        subtitle: 'WebSocket 隧道连接已中断，请检查内网终端状态。',
        detail: err?.message,
        appDomain,
      });
    }

    // 异步流式推送请求体（不阻塞响应头接收）
    const pumpBody = async () => {
      try {
        if (hasBody && request.body) {
          const reader = request.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (pendingEntry.closed) {
              try { await reader.cancel(); } catch {}
              break;
            }
            if (value && value.byteLength > 0) {
              pendingEntry.reqBytes += value.byteLength;
              sendBinaryChunks(agent, FRAME_REQ_CHUNK, reqId, value);
            }
          }
        }
        if (!pendingEntry.closed) {
          agent.send(JSON.stringify({ t: 'req_end', id: reqId }));
        }
      } catch {
        if (!pendingEntry.closed) {
          try {
            agent.send(JSON.stringify({ t: 'req_abort', id: reqId }));
          } catch {}
        }
      }
    };

    this.ctx.waitUntil(pumpBody());

    return await responsePromise;
  }

  private async handlePublicWebSocketUpgrade(params: {
    request: Request;
    agent: WebSocket;
    slug: string;
    pathWithQuery: string;
    displayLogPath: string;
    wildcardSub?: string;
    forwardHeaders: [string, string][];
    reqHeadersObj: Record<string, string>;
    clientIp: string;
    userAgent: string;
  }): Promise<Response> {
    const { request, agent, slug, pathWithQuery, displayLogPath, wildcardSub, forwardHeaders, reqHeadersObj, clientIp, userAgent } = params;
    const wsId = generateReqId();
    const rawProtocols = request.headers.get('Sec-WebSocket-Protocol') || '';
    const protocols = rawProtocols
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);

    let resolveResponse!: (res: Response) => void;
    const responsePromise = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });

    const startedAt = Date.now();
    const timeoutId = setTimeout(() => {
      const pendingWs = this.pendingWsOpens.get(wsId);
      if (!pendingWs) return;
      this.pendingWsOpens.delete(wsId);
      try {
        agent.send(JSON.stringify({ t: 'ws_close', id: wsId, code: 1000, reason: 'Handshake timeout' }));
      } catch {}

      this.ctx.waitUntil(
        this.appendLog({
          id: wsId,
          method: 'WS',
          path: pathWithQuery,
          status: 504,
          durationMs: Date.now() - startedAt,
          reqBytes: 0,
          resBytes: 0,
          ip: clientIp,
          userAgent,
          contentType: 'websocket',
          reqHeaders: reqHeadersObj,
          error: 'Local WebSocket upstream handshake timeout (15s)',
          timestamp: startedAt,
        })
      );

      pendingWs.resolveResponse(Response.json({ error: 'Local WebSocket handshake timeout' }, { status: 504 }));
    }, WS_OPEN_TIMEOUT_MS);

    this.pendingWsOpens.set(wsId, {
      id: wsId,
      slug,
      path: displayLogPath,
      ip: clientIp,
      userAgent,
      reqHeaders: reqHeadersObj,
      startedAt,
      resolveResponse,
      timeoutId,
    });

    try {
      agent.send(
        JSON.stringify({
          t: 'ws_open',
          id: wsId,
          path: pathWithQuery,
          ...(wildcardSub ? { sub: wildcardSub } : {}),
          headers: forwardHeaders,
          protocols,
        })
      );
    } catch (err: any) {
      clearTimeout(timeoutId);
      this.pendingWsOpens.delete(wsId);
      return Response.json({ error: `Failed to reach tunnel agent: ${err?.message || 'unknown'}` }, { status: 502 });
    }

    return await responsePromise;
  }

  private async handleVisitorWsMessage(
    ws: WebSocket,
    att: VisitorAttachment,
    message: string | ArrayBuffer
  ): Promise<void> {
    const agent = this.getActiveAgent();
    if (!agent) {
      try {
        ws.close(1001, 'Tunnel agent offline');
      } catch {}
      return;
    }

    try {
      if (typeof message === 'string') {
        agent.send(JSON.stringify({ t: 'ws_c2s_txt', id: att.wsId, data: message }));
      } else if (message instanceof ArrayBuffer) {
        const bytes = new Uint8Array(message);
        agent.send(encodeBinaryFrame(FRAME_WS_C2S_BIN, att.wsId, bytes));
      }
    } catch {
      try {
        ws.close(1011, 'Relay to tunnel agent failed');
      } catch {}
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // 区分访客 WebSocket 与 内网 Agent WebSocket
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (att?.role === 'visitor') {
      await this.handleVisitorWsMessage(ws, att, message);
      return;
    }

    // 1. Agent 发来的二进制分片帧：[frameType, idLen, ...idBytes, ...payload]
    if (message instanceof ArrayBuffer) {
      const view = new Uint8Array(message);
      if (view.byteLength < 3) return;
      const frameType = view[0];
      const idLen = view[1];
      if (view.byteLength < 2 + idLen) return;

      const reqId = new TextDecoder().decode(view.subarray(2, 2 + idLen));
      const payload = view.slice(2 + idLen);

      // 1a. 上游 WebSocket 二进制消息 -> 透传给对应访客 WebSocket
      if (frameType === FRAME_WS_S2C_BIN) {
        const visitorWs = this.getVisitorSocket(reqId);
        if (visitorWs) {
          try {
            visitorWs.send(payload);
          } catch {
            try {
              ws.send(JSON.stringify({ t: 'ws_close', id: reqId, code: 1011, reason: 'Visitor send failed' }));
            } catch {}
          }
        }
        return;
      }

      // 1b. HTTP 响应体二进制分片 -> 推入 ReadableStream
      if (frameType === FRAME_RES_CHUNK) {
        const entry = this.pending.get(reqId);
        if (!entry || entry.closed) return;

        entry.resBytes += payload.byteLength;
        if (entry.controller) {
          try {
            entry.controller.enqueue(payload);
          } catch {
            entry.closed = true;
            this.pending.delete(reqId);
            try {
              ws.send(JSON.stringify({ t: 'req_abort', id: reqId }));
            } catch {}
          }
        }
      }
      return;
    }

    // 2. Agent 发来的 JSON 控制帧
    if (typeof message !== 'string') return;
    if (message === HEARTBEAT_PING || message === 'ping') {
      try {
        ws.send(message === HEARTBEAT_PING ? HEARTBEAT_PONG : 'pong');
      } catch {}
      return;
    }

    let msg: any;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }

    const reqId = msg.id as string;
    if (!reqId) return;

    // 2a. WebSocket 透传控制帧
    if (msg.t === 'ws_opened') {
      const pendingWs = this.pendingWsOpens.get(reqId);
      if (!pendingWs) return;
      clearTimeout(pendingWs.timeoutId);
      this.pendingWsOpens.delete(reqId);

      const pair = new WebSocketPair();
      const [clientWs, serverWs] = Object.values(pair);

      // 使用 Hibernation API 接收访客 WebSocket，并绑定 vid:<wsId> 标签便于休眠唤醒后精准定位
      this.ctx.acceptWebSocket(serverWs, ['visitor', `vid:${reqId}`]);
      const visitorAtt: VisitorAttachment = {
        role: 'visitor',
        wsId: reqId,
        slug: pendingWs.slug,
        path: pendingWs.path,
        openedAt: Date.now(),
      };
      serverWs.serializeAttachment(visitorAtt);

      const chosenProtocol = typeof msg.protocol === 'string' && msg.protocol ? msg.protocol : '';
      const resHeaders = new Headers();
      if (chosenProtocol) {
        resHeaders.set('Sec-WebSocket-Protocol', chosenProtocol);
      }

      this.ctx.waitUntil(
        this.appendLog({
          id: reqId,
          method: 'WS',
          path: pendingWs.path,
          status: 101,
          durationMs: Date.now() - pendingWs.startedAt,
          reqBytes: 0,
          resBytes: 0,
          ip: pendingWs.ip,
          userAgent: pendingWs.userAgent,
          contentType: chosenProtocol ? `websocket (${chosenProtocol})` : 'websocket',
          reqHeaders: pendingWs.reqHeaders,
          resHeaders: chosenProtocol ? { 'Sec-WebSocket-Protocol': chosenProtocol } : { Upgrade: 'websocket' },
          timestamp: pendingWs.startedAt,
        })
      );

      pendingWs.resolveResponse(
        new Response(null, {
          status: 101,
          webSocket: clientWs,
          headers: resHeaders,
        })
      );
      return;
    }

    if (msg.t === 'ws_open_err') {
      const pendingWs = this.pendingWsOpens.get(reqId);
      if (!pendingWs) return;
      clearTimeout(pendingWs.timeoutId);
      this.pendingWsOpens.delete(reqId);
      const errMsg = String(msg.message || 'Local WebSocket upgrade failed');

      this.ctx.waitUntil(
        this.appendLog({
          id: reqId,
          method: 'WS',
          path: pendingWs.path,
          status: 502,
          durationMs: Date.now() - pendingWs.startedAt,
          reqBytes: 0,
          resBytes: 0,
          ip: pendingWs.ip,
          userAgent: pendingWs.userAgent,
          contentType: 'websocket',
          reqHeaders: pendingWs.reqHeaders,
          error: errMsg,
          timestamp: pendingWs.startedAt,
        })
      );

      pendingWs.resolveResponse(Response.json({ error: errMsg }, { status: 502 }));
      return;
    }

    if (msg.t === 'ws_s2c_txt') {
      const visitorWs = this.getVisitorSocket(reqId);
      if (visitorWs && typeof msg.data === 'string') {
        try {
          visitorWs.send(msg.data);
        } catch {
          try {
            ws.send(JSON.stringify({ t: 'ws_close', id: reqId, code: 1011, reason: 'Visitor send failed' }));
          } catch {}
        }
      }
      return;
    }

    if (msg.t === 'ws_close') {
      const visitorWs = this.getVisitorSocket(reqId);
      if (visitorWs) {
        try {
          visitorWs.close(sanitizeWsCloseCode(msg.code), String(msg.reason || '').slice(0, 100));
        } catch {}
      }
      return;
    }

    // 2b. HTTP 响应控制帧
    const entry = this.pending.get(reqId);
    if (!entry) return;

    const rootDomain = this.env.ROOT_DOMAIN || 'b1uegrey.xyz';
    const appDomain = this.env.APP_DOMAIN || 'net.b1uegrey.xyz';

    if (msg.t === 'res_start') {
      if (entry.headersSent) return;
      clearTimeout(entry.timeoutId);
      entry.headersSent = true;

      const status = typeof msg.status === 'number' ? msg.status : 200;
      const statusText = typeof msg.statusText === 'string' ? msg.statusText : '';
      entry.status = status;

      const resHeaders = new Headers();
      const resHeadersRecord: Record<string, string> = {};
      const incomingHeaders: [string, string][] = Array.isArray(msg.headers) ? msg.headers : [];

      // 先检测源站是否返回了 gzip/deflate 压缩流（跨 Durable Object 边界时 CF 会剥离 Content-Encoding 导致乱码，必须在 DO 内先解压）
      let sourceEncoding = '';
      for (const [rawKey, rawVal] of incomingHeaders) {
        if (rawKey && rawKey.toLowerCase() === 'content-encoding') {
          sourceEncoding = String(rawVal || '').trim().toLowerCase();
          break;
        }
      }
      const decompressAlgo: 'gzip' | 'deflate' | null =
        sourceEncoding === 'gzip' || sourceEncoding === 'x-gzip'
          ? 'gzip'
          : sourceEncoding === 'deflate'
            ? 'deflate'
            : null;

      for (const [rawKey, rawVal] of incomingHeaders) {
        if (!rawKey) continue;
        const lower = rawKey.toLowerCase();
        if (HOP_BY_HOP_RES_HEADERS.has(lower)) continue;
        if (decompressAlgo && (lower === 'content-encoding' || lower === 'content-length')) continue;

        let finalVal = String(rawVal ?? '');
        if (lower === 'set-cookie') {
          finalVal = sanitizeSetCookie(finalVal);
        } else if (lower === 'location') {
          finalVal = rewriteLocationHeader(finalVal, entry.localTarget, entry.publicOrigin, {
            slug: entry.slug,
            wildcardSuffix: entry.wildcardSuffix,
            rootDomain,
            tunnelPrefix: this.env.TUNNEL_PREFIX || 't-',
          });
        } else if (lower === 'content-type') {
          entry.contentType = finalVal;
        }

        try {
          resHeaders.append(rawKey, finalVal);
          resHeadersRecord[rawKey] = resHeadersRecord[rawKey]
            ? `${resHeadersRecord[rawKey]}, ${finalVal}`
            : finalVal;
        } catch {}
      }

      resHeaders.set('X-Powered-By-Tunnel', 'EdgeNet');
      entry.resHeaders = resHeadersRecord;

      const isNullBody = NULL_BODY_STATUSES.has(status) || entry.method === 'HEAD';
      if (isNullBody) {
        entry.resolveResponse(new Response(null, { status, statusText, headers: resHeaders }));
      } else {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            entry.controller = controller;
          },
          cancel: () => {
            entry.closed = true;
            this.pending.delete(reqId);
            try {
              ws.send(JSON.stringify({ t: 'req_abort', id: reqId }));
            } catch {}
          },
        });
        const finalStream = decompressAlgo
          ? stream.pipeThrough(new DecompressionStream(decompressAlgo) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>)
          : stream;
        entry.resolveResponse(new Response(finalStream, { status, statusText, headers: resHeaders }));
      }
      return;
    }

    if (msg.t === 'res_end') {
      clearTimeout(entry.timeoutId);
      entry.closed = true;
      this.pending.delete(reqId);
      if (entry.controller) {
        try {
          entry.controller.close();
        } catch {}
      }

      this.ctx.waitUntil(
        this.appendLog({
          id: reqId,
          method: entry.method,
          path: entry.path,
          status: entry.status || 200,
          durationMs: Date.now() - entry.startedAt,
          reqBytes: entry.reqBytes,
          resBytes: entry.resBytes,
          ip: entry.ip,
          userAgent: entry.userAgent,
          contentType: entry.contentType,
          reqHeaders: entry.reqHeaders,
          resHeaders: entry.resHeaders,
          timestamp: entry.startedAt,
        })
      );
      return;
    }

    if (msg.t === 'res_err') {
      clearTimeout(entry.timeoutId);
      entry.closed = true;
      this.pending.delete(reqId);
      const errMsg = String(msg.message || 'Local target connection failed');

      if (!entry.headersSent) {
        entry.headersSent = true;
        entry.resolveResponse(
          renderStatusPage({
            code: 502,
            title: '内网本地服务无法连接',
            subtitle: `隧道在线，但访问本地服务 ${entry.localTarget} 时发生错误，请确认内网服务已启动。`,
            detail: errMsg,
            appDomain,
          })
        );
      } else if (entry.controller) {
        try {
          entry.controller.error(new Error(errMsg));
        } catch {}
      }

      this.ctx.waitUntil(
        this.appendLog({
          id: reqId,
          method: entry.method,
          path: entry.path,
          status: 502,
          durationMs: Date.now() - entry.startedAt,
          reqBytes: entry.reqBytes,
          resBytes: entry.resBytes,
          ip: entry.ip,
          userAgent: entry.userAgent,
          contentType: '',
          reqHeaders: entry.reqHeaders,
          error: errMsg,
          timestamp: entry.startedAt,
        })
      );
    }
  }

  async webSocketClose(ws: WebSocket, code?: number, reason?: string): Promise<void> {
    const att = ws.deserializeAttachment() as SocketAttachment | null;

    // 访客端主动关闭 WebSocket -> 通知内网 CLI 关闭对应上游 WS
    if (att?.role === 'visitor') {
      const agent = this.getActiveAgent();
      if (agent) {
        try {
          agent.send(
            JSON.stringify({
              t: 'ws_close',
              id: att.wsId,
              code: sanitizeWsCloseCode(code),
              reason: reason || '',
            })
          );
        } catch {}
      }
      return;
    }

    // 内网 Agent 断开
    const remainingAgents = this.ctx.getWebSockets('agent').filter((a) => a !== ws);
    if (remainingAgents.length === 0) {
      this.closeAllVisitors('Tunnel agent disconnected');
      this.failAllPending('内网客户端已断开连接');
      const config = await this.getConfig();
      const slug = (att?.role === 'agent' ? att.slug : null) || config?.slug;
      if (slug && this.env.DB) {
        this.ctx.waitUntil(
          this.env.DB.prepare('UPDATE tunnels SET status = ?, updated_at = ? WHERE slug = ?')
            .bind('offline', Date.now(), slug)
            .run()
            .catch(() => {})
        );
      }
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011, 'WebSocket error');
  }

  private failAllPending(reason: string): void {
    const appDomain = this.env.APP_DOMAIN || 'net.b1uegrey.xyz';
    for (const [reqId, entry] of this.pending.entries()) {
      clearTimeout(entry.timeoutId);
      entry.closed = true;
      if (!entry.headersSent) {
        entry.headersSent = true;
        entry.resolveResponse(
          renderStatusPage({
            code: 502,
            title: '隧道连接中断',
            subtitle: reason,
            appDomain,
          })
        );
      } else if (entry.controller) {
        try {
          entry.controller.error(new Error(reason));
        } catch {}
      }
      this.pending.delete(reqId);
    }

    for (const [wsId, pendingWs] of this.pendingWsOpens.entries()) {
      clearTimeout(pendingWs.timeoutId);
      pendingWs.resolveResponse(Response.json({ error: reason }, { status: 502 }));
      this.pendingWsOpens.delete(wsId);
    }
  }
}
