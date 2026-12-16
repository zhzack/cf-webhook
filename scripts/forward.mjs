#!/usr/bin/env node

/**
 * EdgeNet CLI - 内网 Web 穿透 / 出站代理 / Webhook 转发一体化客户端
 *
 * 零外部依赖，仅需 Node.js 18+ 原生运行。
 * 三大模式：
 *   1. 内网 Web 服务公网穿透 (Expose):
 *      node scripts/forward.mjs expose 3000 [-n demo] [--mode public|password|sso] [--password xxx] [-k <token>]
 *
 *   2. 出站正向 HTTP/HTTPS 代理 (Proxy):
 *      node scripts/forward.mjs proxy [-p 8787] [-k <token>]
 *
 *   3. 入站 Webhook 事件转发 (Webhook Forward):
 *      node scripts/forward.mjs -b <binId> -t <localUrl> [--proxy 8787] [-k <token>]
 */

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
};

const FRAME_REQ_CHUNK = 1;
const FRAME_RES_CHUNK = 2;
const FRAME_WS_C2S_BIN = 3;
const FRAME_WS_S2C_BIN = 4;
const MAX_WS_CHUNK_SIZE = 256 * 1024;
const HEARTBEAT_PING = '__edgenet_ping__';
const HEARTBEAT_PONG = '__edgenet_pong__';

function sanitizeWsCloseCode(code) {
  if (typeof code === 'number' && (code === 1000 || (code >= 3000 && code <= 4999))) {
    return code;
  }
  return 1000;
}

// 解析命令行参数
const args = process.argv.slice(2);
function getArg(shortName, longName, defaultValue = '') {
  for (let i = 0; i < args.length; i++) {
    if ((shortName && args[i] === `-${shortName}`) || (longName && args[i] === `--${longName}`)) {
      const next = args[i + 1];
      if (next && !next.startsWith('-')) return next;
      return defaultValue;
    }
    if (longName && args[i].startsWith(`--${longName}=`)) {
      return args[i].slice(longName.length + 3) || defaultValue;
    }
  }
  return defaultValue;
}

const subcommand = args[0] || '';
const isExposeSubcommand = subcommand === 'expose' || subcommand === 'http' || subcommand === 'tunnel';
const isProxySubcommand = subcommand === 'proxy';
const hasHelp = args.includes('-h') || args.includes('--help') || args.length === 0;

if (hasHelp) {
  console.log(`
${ANSI.bold}${ANSI.cyan}⚡ EdgeNet CLI - 内网 Web 穿透 · 出站代理 · Webhook 转发${ANSI.reset}

${ANSI.bold}用法:${ANSI.reset}
  node cli.mjs expose <port|url> [选项]            一键将内网 Web 服务暴露到公网 HTTPS
  node cli.mjs proxy [选项]                        启动本地 HTTP/HTTPS 出站正向代理
  node cli.mjs -b <binId> -t <targetUrl> [选项]    启动入站 Webhook 实时转发

${ANSI.bold}内网穿透 (expose) 选项:${ANSI.reset}
  <port|url>               本地端口、内网网站或通配域名 (例如: 3000, http://192.168.1.10:8080, https://*.ap.immotors.com)
  -n, --name <slug>        自定义公网子域标识 (例如: demo → https://t-demo.b1uegrey.xyz; 通配时为 https://t-im--<子域>.b1uegrey.xyz)
  --mode <mode>            访问权限: public (单站点默认) | password (口令保护) | sso (仅自己登录访问，通配域名默认)
  --password <pwd>         当 --mode password 时的访问密码
  --allow <list>           通配模式下的子域白名单，逗号分隔 (例如: --allow gitlab,wiki,jira)
  --connect <host:port>    可选：强制将 TCP 连接指向指定 IP/端口同时保留原始 Host 头 (类似 curl --resolve)
  -k, --token <token>      EdgeNet SSO 访问令牌 (必填，可在控制台一键复制)
  -s, --server <url>       EdgeNet 服务端地址 (默认: https://net.b1uegrey.xyz)

${ANSI.bold}代理与 Webhook 转发选项:${ANSI.reset}
  -p, --port <port>        本地出站代理端口 (默认: 8787)
  -b, --bin <id>           Webhook 频道 ID (入站转发必填)
  -t, --target <url>       内网 Webhook 接收地址 (入站转发必填)
  --proxy [port]           入站转发的同时开启出站 HTTP 代理 (默认: 8787)
  --keep-path              Webhook 转发时保留子路径
  -h, --help               显示此帮助信息

${ANSI.bold}常用示例:${ANSI.reset}
  # 1. 一行暴露本地 3000 端口 Web 服务 (公开展示)
  curl -sL https://net.b1uegrey.xyz/cli.mjs | node - expose 3000 -n demo -k <token>

  # 2. 暴露局域网服务并启用访问口令保护
  curl -sL https://net.b1uegrey.xyz/cli.mjs | node - expose http://192.168.1.50:8080 -n nas --mode password --password 123456 -k <token>

  # 3. 本地启动出站正向代理 (免翻直连 Telegram / OpenAI)
  curl -sL https://net.b1uegrey.xyz/cli.mjs | node - proxy -p 8787 -k <token>

  # 4. 飞书 Webhook 转发到本地 3000 端口
  curl -sL https://net.b1uegrey.xyz/cli.mjs | node - -b feishu -t http://localhost:3000/api/webhook -k <token>
`);
  process.exit(0);
}

const token = getArg('k', 'token', process.env.EDGENET_TOKEN || process.env.WEBHOOK_TOKEN || '');
const serverUrl = (
  getArg('s', 'server', process.env.EDGENET_SERVER || process.env.WEBHOOK_SERVER || 'https://net.b1uegrey.xyz')
).replace(/\/+$/, '');
const keepPath = args.includes('--keep-path');

let isRunning = true;
process.on('SIGINT', () => {
  console.log(`\n${ANSI.yellow}正在安全关闭 EdgeNet 客户端...${ANSI.reset}`);
  isRunning = false;
  process.exit(0);
});

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

function encodeBinaryFrame(frameType, reqId, payloadBuf) {
  const idBuf = Buffer.from(reqId, 'ascii');
  const header = Buffer.allocUnsafe(2 + idBuf.length);
  header[0] = frameType;
  header[1] = idBuf.length;
  idBuf.copy(header, 2);
  return Buffer.concat([header, payloadBuf]);
}

function sendBinaryChunks(ws, frameType, reqId, chunkBuf) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (chunkBuf.length <= MAX_WS_CHUNK_SIZE) {
    ws.send(encodeBinaryFrame(frameType, reqId, chunkBuf));
    return;
  }
  for (let offset = 0; offset < chunkBuf.length; offset += MAX_WS_CHUNK_SIZE) {
    const slice = chunkBuf.subarray(offset, Math.min(offset + MAX_WS_CHUNK_SIZE, chunkBuf.length));
    ws.send(encodeBinaryFrame(frameType, reqId, slice));
  }
}

function parseWildcardTemplate(target) {
  const m = String(target || '')
    .trim()
    .match(/^(https?:)\/\/\*(\.[a-z0-9][a-z0-9.-]*[a-z0-9])(:\d{1,5})?(\/.*)?$/i);
  if (!m) return null;
  return {
    protocol: m[1].toLowerCase(),
    suffix: m[2].toLowerCase(),
    port: m[3] || '',
    basePath: m[4] || '',
  };
}

function normalizeExposeTarget(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return 'http://127.0.0.1:3000';
  if (/^\d+$/.test(trimmed)) return `http://127.0.0.1:${trimmed}`;
  if (/^\*\./.test(trimmed)) return `https://${trimmed.replace(/\/+$/, '')}`;
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/+$/, '');
  return `http://${trimmed.replace(/\/+$/, '')}`;
}

function computePublicDisplayUrl(server, slug, isWildcard = false) {
  try {
    const u = new URL(server);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
      return isWildcard ? `${u.origin}/_t/${slug}--<子域>` : `${u.origin}/_t/${slug}`;
    }
    const parts = u.hostname.split('.');
    const rootDomain = parts.length >= 2 ? parts.slice(-2).join('.') : u.hostname;
    return isWildcard ? `https://t-${slug}--<子域>.${rootDomain}` : `https://t-${slug}.${rootDomain}`;
  } catch {
    return isWildcard ? `https://t-${slug}--<子域>.b1uegrey.xyz` : `https://t-${slug}.b1uegrey.xyz`;
  }
}

// ==========================================
// 0. 内网 Web 服务公网穿透 (Expose Reverse Tunnel)
// ==========================================
async function startExposeTunnel() {
  if (typeof WebSocket === 'undefined') {
    console.error(`${ANSI.red}❌ 当前 Node.js 版本过低，请使用 Node.js 18+ (推荐 20/22+) 运行。${ANSI.reset}`);
    process.exit(1);
  }

  // 解析目标端口或地址：支持 `expose 3000` 或 `expose -t http://...`
  let rawTarget = '';
  if (args[1] && !args[1].startsWith('-')) {
    rawTarget = args[1];
  } else {
    rawTarget = getArg('t', 'target', getArg('p', 'port', '3000'));
  }

  const localTarget = normalizeExposeTarget(rawTarget);
  const wildcardTpl = parseWildcardTemplate(localTarget);
  let targetUrlObj = null;
  if (!wildcardTpl) {
    try {
      targetUrlObj = new URL(localTarget);
    } catch {
      console.error(`${ANSI.red}❌ 无效的本地目标地址: ${rawTarget}${ANSI.reset}`);
      process.exit(1);
    }
  }

  const rawName = getArg('n', 'name', getArg('', 'slug', ''));
  const slug = rawName
    ? rawName.trim().toLowerCase().replace(/^t-/, '')
    : crypto.randomBytes(3).toString('hex');

  const rawAllow = getArg('', 'allow', '');
  const allowSet = rawAllow
    ? new Set(
        rawAllow
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      )
    : null;

  const connectOverrideRaw = getArg('', 'connect', '');
  let connectOverride = null;
  if (connectOverrideRaw) {
    const [ch, cp] = connectOverrideRaw.split(':');
    connectOverride = { hostname: ch, port: cp ? parseInt(cp, 10) : undefined };
  }

  const explicitMode = getArg('', 'mode', '');
  const mode = explicitMode || (wildcardTpl ? 'sso' : '');
  const password = getArg('', 'password', '');
  const publicUrl = computePublicDisplayUrl(serverUrl, slug, Boolean(wildcardTpl));

  const modeLabel =
    mode === 'password'
      ? `${ANSI.yellow}口令保护 (Password)${ANSI.reset}`
      : mode === 'sso'
        ? `${ANSI.magenta}仅限本人 SSO 访问${wildcardTpl && !explicitMode ? ' (通配默认安全保护)' : ''}${ANSI.reset}`
        : `${ANSI.green}公开展示 (Public / 跟随控制台配置)${ANSI.reset}`;

  console.log(`
${ANSI.cyan}${ANSI.bold}┌────────────────────────────────────────────────────────────────┐
│               🌐 EdgeNet · 内网 Web 服务公网穿透               │
└────────────────────────────────────────────────────────────────┘${ANSI.reset}
  ${ANSI.dim}• 公网访问:${ANSI.reset}  ${ANSI.bold}${ANSI.green}${publicUrl}${ANSI.reset}
  ${ANSI.dim}• 内网目标:${ANSI.reset}  ${ANSI.bold}${ANSI.cyan}${localTarget}${ANSI.reset}${wildcardTpl ? ANSI.dim + ' (通配动态映射)' + ANSI.reset : ''}${allowSet ? `\n  ${ANSI.dim}• 子域白名单:${ANSI.reset} ${ANSI.yellow}${Array.from(allowSet).join(', ')}${ANSI.reset}` : ''}
  ${ANSI.dim}• 访问模式:${ANSI.reset}  ${modeLabel}
  ${ANSI.dim}• 控制面板:${ANSI.reset}  ${ANSI.dim}${serverUrl}${ANSI.reset}
  ${ANSI.dim}• 认证凭证:${ANSI.reset}  ${token ? ANSI.green + '已配置 (SSO Token)' : ANSI.red + '未配置 (请通过 -k 提供 Token)'}${ANSI.reset}
`);

  function resolveUpstreamUrl(sub) {
    if (!wildcardTpl) {
      return { urlObj: targetUrlObj, subLabel: '' };
    }
    const cleanSub = String(sub || '').trim().toLowerCase();
    if (!cleanSub || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(cleanSub)) {
      return { error: 'Invalid or missing wildcard subdomain' };
    }
    if (allowSet && !allowSet.has(cleanSub)) {
      return { error: `Subdomain "${cleanSub}" is not in --allow allowlist` };
    }
    const resolvedStr = `${wildcardTpl.protocol}//${cleanSub}${wildcardTpl.suffix}${wildcardTpl.port}${wildcardTpl.basePath}`;
    return { urlObj: new URL(resolvedStr), subLabel: cleanSub };
  }

  if (!token) {
    console.error(`${ANSI.yellow}⚠️ 未提供 -k <token>，线上环境连接将被拒绝 (HTTP 401)。${ANSI.reset}`);
  }

  const wsBase = serverUrl.replace(/^http/, 'ws');
  const connectUrl = new URL(`${wsBase}/api/expose/connect`);
  connectUrl.searchParams.set('slug', slug);
  connectUrl.searchParams.set('target', localTarget);
  if (mode) connectUrl.searchParams.set('mode', mode);
  if (password) connectUrl.searchParams.set('password', password);
  if (token) connectUrl.searchParams.set('token', token);

  const activeReqs = new Map();
  const activeWsUpstreams = new Map();

  function abortAllActive() {
    for (const [, entry] of activeReqs.entries()) {
      try {
        entry.req.destroy();
      } catch {}
    }
    activeReqs.clear();

    for (const [, wsEntry] of activeWsUpstreams.entries()) {
      try {
        wsEntry.ws.close(1001, 'Tunnel disconnected');
      } catch {}
    }
    activeWsUpstreams.clear();
  }

  function handleIncomingWsOpen(agentWs, msg) {
    const wsId = msg.id;
    const reqPath = msg.path || '/';
    const startedAt = Date.now();
    const resolved = resolveUpstreamUrl(msg.sub);
    if (resolved.error || !resolved.urlObj) {
      if (agentWs.readyState === WebSocket.OPEN) {
        agentWs.send(JSON.stringify({ t: 'ws_open_err', id: wsId, message: resolved.error || 'Invalid target' }));
      }
      return;
    }
    const activeTarget = resolved.urlObj;
    const basePath = activeTarget.pathname === '/' ? '' : activeTarget.pathname.replace(/\/+$/, '');
    const finalPath = `${basePath}${reqPath.startsWith('/') ? reqPath : '/' + reqPath}`;
    const wsProto = activeTarget.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsConnectHost = connectOverride
      ? `${connectOverride.hostname}${connectOverride.port ? ':' + connectOverride.port : ''}`
      : activeTarget.host;
    const upstreamUrl = `${wsProto}//${wsConnectHost}${finalPath}`;

    const protocols = Array.isArray(msg.protocols) ? msg.protocols.filter(Boolean) : [];
    const customHeaders = {};
    if (Array.isArray(msg.headers)) {
      for (const [k, v] of msg.headers) {
        if (!k) continue;
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'connection' || lower === 'upgrade' || lower === 'origin') continue;
        customHeaders[k] = v;
      }
    }
    customHeaders['Host'] = activeTarget.host;
    // 将 Origin 改写为本地目标源，避免 Vite HMR / Django / Rails 等本地服务拒绝跨源 WebSocket
    customHeaders['Origin'] = activeTarget.origin;

    let localWs;
    try {
      const options = { headers: customHeaders };
      if (protocols.length > 0) options.protocols = protocols;
      localWs = new WebSocket(upstreamUrl, options);
    } catch {
      try {
        localWs = protocols.length > 0 ? new WebSocket(upstreamUrl, protocols) : new WebSocket(upstreamUrl);
      } catch (err) {
        if (agentWs.readyState === WebSocket.OPEN) {
          agentWs.send(JSON.stringify({ t: 'ws_open_err', id: wsId, message: err.message || 'WS init failed' }));
        }
        return;
      }
    }

    localWs.binaryType = 'arraybuffer';
    let opened = false;
    activeWsUpstreams.set(wsId, { ws: localWs, path: reqPath, startedAt });

    localWs.onopen = () => {
      opened = true;
      const duration = Date.now() - startedAt;
      const timeStr = new Date().toLocaleTimeString('zh-CN');
      console.log(
        `[${ANSI.dim}${timeStr}${ANSI.reset}] ` +
          `${ANSI.bold}${ANSI.magenta}WS    ${ANSI.reset} ` +
          `${ANSI.cyan}101${ANSI.reset} ` +
          `${ANSI.dim}(${String(duration).padStart(4)}ms · ${localWs.protocol || 'raw'})${ANSI.reset} ` +
          `${reqPath}`
      );
      if (agentWs.readyState === WebSocket.OPEN) {
        agentWs.send(JSON.stringify({ t: 'ws_opened', id: wsId, protocol: localWs.protocol || '' }));
      }
    };

    localWs.onmessage = (event) => {
      if (agentWs.readyState !== WebSocket.OPEN) return;
      if (typeof event.data === 'string') {
        agentWs.send(JSON.stringify({ t: 'ws_s2c_txt', id: wsId, data: event.data }));
      } else if (event.data instanceof ArrayBuffer) {
        const buf = Buffer.from(event.data);
        agentWs.send(encodeBinaryFrame(FRAME_WS_S2C_BIN, wsId, buf));
      } else if (Buffer.isBuffer(event.data)) {
        agentWs.send(encodeBinaryFrame(FRAME_WS_S2C_BIN, wsId, event.data));
      }
    };

    localWs.onerror = (event) => {
      if (!opened) {
        activeWsUpstreams.delete(wsId);
        const timeStr = new Date().toLocaleTimeString('zh-CN');
        const errMsg = event.message || 'Local WebSocket connection failed';
        console.error(
          `[${ANSI.dim}${timeStr}${ANSI.reset}] ` +
            `${ANSI.bold}${ANSI.magenta}WS    ${ANSI.reset} ` +
            `${ANSI.red}502 本地 WS 连接失败: ${errMsg}${ANSI.reset} ${reqPath}`
        );
        if (agentWs.readyState === WebSocket.OPEN) {
          agentWs.send(JSON.stringify({ t: 'ws_open_err', id: wsId, message: errMsg }));
        }
      }
    };

    localWs.onclose = (event) => {
      activeWsUpstreams.delete(wsId);
      if (!opened) {
        if (agentWs.readyState === WebSocket.OPEN) {
          agentWs.send(
            JSON.stringify({
              t: 'ws_open_err',
              id: wsId,
              message: event.reason || `Local WebSocket closed before open (${event.code})`,
            })
          );
        }
        return;
      }
      if (agentWs.readyState === WebSocket.OPEN) {
        agentWs.send(
          JSON.stringify({
            t: 'ws_close',
            id: wsId,
            code: sanitizeWsCloseCode(event.code),
            reason: event.reason || '',
          })
        );
      }
    };
  }

  function handleIncomingReqStart(ws, msg) {
    const reqId = msg.id;
    const method = (msg.method || 'GET').toUpperCase();
    const reqPath = msg.path || '/';
    const startedAt = Date.now();

    const resolved = resolveUpstreamUrl(msg.sub);
    if (resolved.error || !resolved.urlObj) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ t: 'res_err', id: reqId, message: resolved.error || 'Invalid target' }));
      }
      return;
    }
    const activeTarget = resolved.urlObj;
    const logPathDisplay = resolved.subLabel ? `[${resolved.subLabel}] ${reqPath}` : reqPath;

    // 拼接路径：若 localTarget 带基础路径（非 /），自动前置
    const basePath = activeTarget.pathname === '/' ? '' : activeTarget.pathname.replace(/\/+$/, '');
    const finalPath = `${basePath}${reqPath.startsWith('/') ? reqPath : '/' + reqPath}`;

    const outHeaders = {};
    if (Array.isArray(msg.headers)) {
      for (const [k, v] of msg.headers) {
        if (!k) continue;
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'connection' || lower === 'transfer-encoding' || lower === 'accept-encoding') continue;
        if (outHeaders[k] !== undefined) {
          outHeaders[k] = Array.isArray(outHeaders[k]) ? [...outHeaders[k], v] : [outHeaders[k], v];
        } else {
          outHeaders[k] = v;
        }
      }
    }
    // 将 Host 设为目标服务自身主机名，完美兼容 Vite / Nginx 虚拟主机 / 内网域名站点
    outHeaders['Host'] = activeTarget.host;

    const isHttpsTarget = activeTarget.protocol === 'https:';
    const transport = isHttpsTarget ? https : http;
    const reqOptions = {
      hostname: connectOverride?.hostname || activeTarget.hostname,
      port: connectOverride?.port || activeTarget.port || (isHttpsTarget ? 443 : 80),
      path: finalPath,
      method,
      headers: outHeaders,
      ...(isHttpsTarget ? { rejectUnauthorized: false, servername: activeTarget.hostname } : {}),
    };

    const localReq = transport.request(reqOptions, (localRes) => {
      const status = localRes.statusCode || 200;
      const statusText = localRes.statusMessage || '';
      const rawEncoding = String(localRes.headers['content-encoding'] || '').trim().toLowerCase();
      let decoder = null;
      if (rawEncoding === 'gzip' || rawEncoding === 'x-gzip') {
        decoder = zlib.createGunzip();
      } else if (rawEncoding === 'deflate') {
        decoder = zlib.createInflate();
      } else if (rawEncoding === 'br') {
        decoder = zlib.createBrotliDecompress();
      }

      const headerPairs = [];
      for (let i = 0; i < localRes.rawHeaders.length; i += 2) {
        const hk = localRes.rawHeaders[i];
        const hv = localRes.rawHeaders[i + 1] ?? '';
        const lower = hk.toLowerCase();
        if (decoder && (lower === 'content-encoding' || lower === 'content-length')) continue;
        headerPairs.push([hk, hv]);
      }

      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            t: 'res_start',
            id: reqId,
            status,
            statusText,
            headers: headerPairs,
          })
        );
      }

      const bodyStream = decoder ? localRes.pipe(decoder) : localRes;
      let resBytes = 0;
      bodyStream.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        resBytes += buf.length;
        sendBinaryChunks(ws, FRAME_RES_CHUNK, reqId, buf);
      });

      bodyStream.on('end', () => {
        activeReqs.delete(reqId);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ t: 'res_end', id: reqId }));
        }
        const duration = Date.now() - startedAt;
        const timeStr = new Date().toLocaleTimeString('zh-CN');
        const statusColor =
          status >= 200 && status < 300
            ? ANSI.green
            : status >= 300 && status < 400
              ? ANSI.cyan
              : status >= 400
                ? ANSI.red
                : ANSI.yellow;
        console.log(
          `[${ANSI.dim}${timeStr}${ANSI.reset}] ` +
            `${ANSI.bold}${ANSI.blue}${method.padEnd(6)}${ANSI.reset} ` +
            `${statusColor}${status}${ANSI.reset} ` +
            `${ANSI.dim}(${String(duration).padStart(4)}ms · ${formatBytes(resBytes).padStart(7)})${ANSI.reset} ` +
            `${logPathDisplay}`
        );
      });

      const handleStreamErr = (err) => {
        activeReqs.delete(reqId);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ t: 'res_err', id: reqId, message: err.message }));
        }
      };
      localRes.on('error', handleStreamErr);
      if (decoder) decoder.on('error', handleStreamErr);
    });

    localReq.on('error', (err) => {
      activeReqs.delete(reqId);
      const duration = Date.now() - startedAt;
      const timeStr = new Date().toLocaleTimeString('zh-CN');
      console.error(
        `[${ANSI.dim}${timeStr}${ANSI.reset}] ` +
          `${ANSI.bold}${ANSI.blue}${method.padEnd(6)}${ANSI.reset} ` +
          `${ANSI.red}502 本地连接失败: ${err.code || err.message}${ANSI.reset} ` +
          `${ANSI.dim}(${duration}ms)${ANSI.reset} ${reqPath}`
      );
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ t: 'res_err', id: reqId, message: err.message || 'Local connection refused' }));
      }
    });

    activeReqs.set(reqId, { req: localReq, startedAt });
    if (!msg.hasBody) {
      localReq.end();
    }
  }

  while (isRunning) {
    let shouldStop = false;

    await new Promise((resolve) => {
      let ws;
      let pingTimer = null;
      let connected = false;

      try {
        ws = new WebSocket(connectUrl.toString());
        ws.binaryType = 'arraybuffer';
      } catch (err) {
        console.error(`${ANSI.red}❌ 无法创建隧道连接: ${err.message}${ANSI.reset}`);
        resolve();
        return;
      }

      ws.onopen = () => {
        connected = true;
        console.log(
          `${ANSI.green}✔ 隧道已就绪！公网访客现在可以直接打开 ${ANSI.bold}${publicUrl}${ANSI.reset}\n`
        );
        // 每 25 秒发送专用心跳 (云端 DO 自动应答且不唤醒实例，也不会与被穿透应用的 ping 冲突)
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(HEARTBEAT_PING);
            } catch {}
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        const data = event.data;
        if (data instanceof ArrayBuffer) {
          const buf = Buffer.from(data);
          if (buf.length < 3) return;
          const frameType = buf[0];
          const idLen = buf[1];
          if (buf.length < 2 + idLen) return;
          const reqId = buf.subarray(2, 2 + idLen).toString('ascii');
          const payload = buf.subarray(2 + idLen);

          if (frameType === FRAME_REQ_CHUNK) {
            const entry = activeReqs.get(reqId);
            if (entry && !entry.req.destroyed) {
              entry.req.write(payload);
            }
          } else if (frameType === FRAME_WS_C2S_BIN) {
            const wsEntry = activeWsUpstreams.get(reqId);
            if (wsEntry && wsEntry.ws.readyState === WebSocket.OPEN) {
              wsEntry.ws.send(payload);
            }
          }
          return;
        }

        if (typeof data !== 'string' || data === HEARTBEAT_PONG || data === 'pong') return;
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {
          return;
        }

        if (msg.t === 'req_start') {
          handleIncomingReqStart(ws, msg);
        } else if (msg.t === 'req_end') {
          const entry = activeReqs.get(msg.id);
          if (entry && !entry.req.writableEnded) {
            entry.req.end();
          }
        } else if (msg.t === 'req_abort') {
          const entry = activeReqs.get(msg.id);
          if (entry) {
            try {
              entry.req.destroy();
            } catch {}
            activeReqs.delete(msg.id);
          }
        } else if (msg.t === 'ws_open') {
          handleIncomingWsOpen(ws, msg);
        } else if (msg.t === 'ws_c2s_txt') {
          const wsEntry = activeWsUpstreams.get(msg.id);
          if (wsEntry && wsEntry.ws.readyState === WebSocket.OPEN && typeof msg.data === 'string') {
            wsEntry.ws.send(msg.data);
          }
        } else if (msg.t === 'ws_close') {
          const wsEntry = activeWsUpstreams.get(msg.id);
          if (wsEntry) {
            activeWsUpstreams.delete(msg.id);
            try {
              wsEntry.ws.close(sanitizeWsCloseCode(msg.code), msg.reason || '');
            } catch {}
          }
        }
      };

      ws.onerror = (event) => {
        if (!connected) {
          console.error(
            `${ANSI.red}❌ 隧道握手失败: ${event.message || '请检查服务端地址、Token 权限或子域是否被占用'}${ANSI.reset}`
          );
        }
      };

      ws.onclose = (event) => {
        if (pingTimer) clearInterval(pingTimer);
        abortAllActive();
        const code = event.code || 1006;
        const reason = event.reason || '';

        if (code === 4001) {
          console.warn(`${ANSI.yellow}⚠️ 隧道已被同名新客户端接管，当前进程退出。${ANSI.reset}`);
          shouldStop = true;
        } else if (code === 4002) {
          console.warn(`${ANSI.yellow}⚠️ 隧道已在 EdgeNet 控制台被手动断开，当前进程退出。${ANSI.reset}`);
          shouldStop = true;
        } else if (connected) {
          console.warn(
            `${ANSI.yellow}⚠️ 隧道连接断开 (code=${code}${reason ? `, ${reason}` : ''})，3 秒后自动重连...${ANSI.reset}`
          );
        }
        resolve();
      };
    });

    if (shouldStop || !isRunning) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// ==========================================
// 1. 本地 HTTP/HTTPS 正向代理服务器 (Outbound Proxy)
// ==========================================
function startProxyServer(port) {
  const server = http.createServer((req, res) => {
    try {
      const urlObj = new URL(req.url);
      const targetHost = urlObj.hostname;
      const targetPort = urlObj.port || (urlObj.protocol === 'https:' ? '443' : '80');
      const target = `${targetHost}:${targetPort}`;

      handleTunnel(req.socket, target, Buffer.alloc(0), (err, ws) => {
        if (err) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end(`Bad Gateway: ${err.message}`);
          return;
        }

        const method = req.method || 'GET';
        const path = urlObj.pathname + urlObj.search;
        let rawReq = `${method} ${path} HTTP/1.1\r\n`;
        for (const [k, v] of Object.entries(req.headers)) {
          if (k.toLowerCase() === 'proxy-connection') continue;
          rawReq += `${k}: ${v}\r\n`;
        }
        rawReq += '\r\n';
        ws.send(Buffer.from(rawReq));
        req.on('data', (chunk) => ws.send(chunk));
      });
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end(`Invalid proxy request: ${e.message}`);
    }
  });

  server.on('connect', (req, clientSocket, head) => {
    const target = req.url;
    const startTime = Date.now();
    const timeStr = new Date().toLocaleTimeString('zh-CN');

    handleTunnel(clientSocket, target, head, (err) => {
      const duration = Date.now() - startTime;
      if (err) {
        console.error(
          `[${ANSI.dim}${timeStr}${ANSI.reset}] ` +
            `${ANSI.bold}${ANSI.cyan}CONNECT${ANSI.reset} ` +
            `${ANSI.yellow}${target.padEnd(28)}${ANSI.reset} ` +
            `${ANSI.dim}→${ANSI.reset} ` +
            `${ANSI.red}连接异常: ${err.message}${ANSI.reset} ` +
            `${ANSI.dim}(${duration}ms)${ANSI.reset}`
        );
      } else {
        console.log(
          `[${ANSI.dim}${timeStr}${ANSI.reset}] ` +
            `${ANSI.bold}${ANSI.cyan}CONNECT${ANSI.reset} ` +
            `${ANSI.yellow}${target.padEnd(28)}${ANSI.reset} ` +
            `${ANSI.dim}→${ANSI.reset} ` +
            `${ANSI.green}200 Connection Established${ANSI.reset} ` +
            `${ANSI.dim}(${duration}ms)${ANSI.reset}`
        );
      }
    });
  });

  function handleTunnel(clientSocket, target, head, cb) {
    let wsUrl = `${serverUrl.replace(/^http/, 'ws')}/api/tunnel?target=${encodeURIComponent(target)}`;
    if (token) {
      wsUrl += `&token=${encodeURIComponent(token)}`;
    }

    let ws;
    try {
      ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
    } catch (e) {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        clientSocket.end();
      }
      cb(e);
      return;
    }

    let established = false;
    const pendingChunks = [];

    ws.onopen = () => {
      established = true;
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) {
          ws.send(head);
        }
        while (pendingChunks.length > 0) {
          ws.send(pendingChunks.shift());
        }
      }
      cb(null, ws);
    };

    ws.onmessage = (event) => {
      if (clientSocket.writable) {
        if (event.data instanceof ArrayBuffer) {
          clientSocket.write(Buffer.from(event.data));
        } else if (typeof event.data === 'string') {
          clientSocket.write(event.data);
        }
      }
    };

    ws.onerror = (event) => {
      if (!established && !clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      }
      clientSocket.destroy();
      cb(new Error(event.message || 'WebSocket Error'));
    };

    ws.onclose = () => {
      clientSocket.end();
    };

    clientSocket.on('data', (chunk) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(chunk);
      } else if (ws.readyState === WebSocket.CONNECTING) {
        pendingChunks.push(chunk);
      }
    });

    clientSocket.on('error', () => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    });

    clientSocket.on('close', () => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    });
  }

  server.listen(port, '127.0.0.1', () => {
    console.log(`
${ANSI.cyan}${ANSI.bold}┌─────────────────────────────────────────────────────────────┐
│                 ⚡ EdgeNet - HTTP 出站代理                   │
└─────────────────────────────────────────────────────────────┘${ANSI.reset}
  ${ANSI.dim}• 代理地址:${ANSI.reset}  ${ANSI.bold}${ANSI.green}http://127.0.0.1:${port}${ANSI.reset}
  ${ANSI.dim}• 边缘节点:${ANSI.reset}  ${ANSI.dim}${serverUrl}${ANSI.reset}
  ${ANSI.dim}• 认证凭证:${ANSI.reset}  ${token ? ANSI.green + '已配置 (Bearer Token)' : ANSI.dim + '未配置 (若云端需鉴权请通过 -k 提供)'}${ANSI.reset}
  ${ANSI.dim}• 终端设置:${ANSI.reset}  ${ANSI.yellow}export HTTPS_PROXY=http://127.0.0.1:${port}${ANSI.reset}
  ${ANSI.dim}• 测试连通:${ANSI.reset}  ${ANSI.dim}curl -x http://127.0.0.1:${port} https://api.telegram.org${ANSI.reset}
`);
  });

  return server;
}

// ==========================================
// 2. 本地 Webhook 事件监听与转发 (Inbound Webhook)
// ==========================================
async function startWebhookForwarder(binId, targetUrl) {
  async function forwardRequest(record) {
    const timeStr = new Date().toLocaleTimeString('zh-CN');
    let destUrl = targetUrl;

    if (keepPath && record.path) {
      const subpath = record.path.replace(new RegExp(`^/bin/${binId}`), '') || '';
      const destObj = new URL(destUrl);
      destObj.pathname = (destObj.pathname.replace(/\/+$/, '') + subpath).replace(/\/\//g, '/');
      destUrl = destObj.toString();
    }

    let rawHeaders = {};
    try {
      rawHeaders = JSON.parse(record.headers || '{}');
    } catch {}

    const headers = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      const lower = k.toLowerCase();
      if (!['host', 'content-length', 'connection', 'cf-ray', 'cf-connecting-ip', 'cf-visitor', 'x-forwarded-proto'].includes(lower)) {
        headers[k] = v;
      }
    }

    const startTime = Date.now();
    const method = (record.method || 'POST').toUpperCase();
    const hasBody = !['GET', 'HEAD'].includes(method) && record.body;

    try {
      const res = await fetch(destUrl, {
        method,
        headers,
        body: hasBody ? record.body : undefined,
      });

      const duration = Date.now() - startTime;
      const statusColor = res.status >= 200 && res.status < 300 ? ANSI.green : res.status >= 400 ? ANSI.red : ANSI.yellow;

      console.log(
        `[${ANSI.dim}${timeStr}${ANSI.reset}] ` +
          `${ANSI.bold}${ANSI.cyan}${method.padEnd(6)}${ANSI.reset} ` +
          `${ANSI.dim}→${ANSI.reset} ` +
          `${statusColor}${res.status} ${res.statusText}${ANSI.reset} ` +
          `${ANSI.dim}(${duration}ms)${ANSI.reset} ` +
          `${ANSI.dim}目标:${ANSI.reset} ${destUrl}`
      );
    } catch (err) {
      const duration = Date.now() - startTime;
      console.error(
        `[${ANSI.dim}${timeStr}${ANSI.reset}] ` +
          `${ANSI.bold}${ANSI.cyan}${method.padEnd(6)}${ANSI.reset} ` +
          `${ANSI.dim}→${ANSI.reset} ` +
          `${ANSI.red}转发失败: ${err.message}${ANSI.reset} ` +
          `${ANSI.dim}(${duration}ms)${ANSI.reset} ` +
          `${ANSI.dim}目标:${ANSI.reset} ${destUrl}`
      );
    }
  }

  let streamUrl = `${serverUrl}/api/bins/${binId}/stream`;
  if (token) {
    streamUrl += (streamUrl.includes('?') ? '&' : '?') + `token=${encodeURIComponent(token)}`;
  }

  console.log(`
${ANSI.cyan}${ANSI.bold}┌─────────────────────────────────────────────────────────────┐
│                ⚡ EdgeNet · Webhook 入站转发                 │
└─────────────────────────────────────────────────────────────┘${ANSI.reset}
  ${ANSI.dim}• 云端频道:${ANSI.reset}  ${ANSI.bold}${serverUrl}/bin/${binId}${ANSI.reset}
  ${ANSI.dim}• 内网目标:${ANSI.reset}  ${ANSI.bold}${ANSI.green}${targetUrl}${ANSI.reset}
  ${ANSI.dim}• 事件流源:${ANSI.reset}  ${ANSI.dim}${streamUrl}${ANSI.reset}
  ${ANSI.dim}• 认证凭证:${ANSI.reset}  ${token ? ANSI.green + '已配置 (Bearer Token)' : ANSI.dim + '使用 Cookie 或公开'}${ANSI.reset}
  ${ANSI.dim}• 运行状态:${ANSI.reset}  ${ANSI.yellow}正在连接云端事件流...${ANSI.reset}
`);

  while (isRunning) {
    try {
      const reqHeaders = {
        Accept: 'text/event-stream',
        'User-Agent': 'EdgeNet-CLI/2.0',
      };
      if (token) {
        reqHeaders['Authorization'] = `Bearer ${token}`;
      }

      const res = await fetch(streamUrl, { headers: reqHeaders });

      if (!res.ok || !res.body) {
        if (res.status === 401) {
          throw new Error('未授权 (HTTP 401)，请提供有效 Token: -k <token> 或登录 https://auth.b1uegrey.xyz');
        }
        if (res.status === 403) {
          throw new Error('权限不足 (HTTP 403)，当前账号未获得 EdgeNet 权限，请在认证中心联系管理员开通');
        }
        throw new Error(`连接失败，云端返回 HTTP ${res.status}`);
      }

      console.log(`${ANSI.green}✔ 已成功接入云端事件流！正在实时监听 Webhook 传入并转发到内网...${ANSI.reset}\n`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (isRunning) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';

        for (const part of parts) {
          const lines = part.split('\n');
          let event = 'message';
          let data = '';

          for (const line of lines) {
            if (line.startsWith('event:')) {
              event = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              data += (data ? '\n' : '') + line.slice(5).trim();
            }
          }

          if (event === 'webhook' && data) {
            try {
              const record = JSON.parse(data);
              await forwardRequest(record);
            } catch (e) {
              console.error(`${ANSI.red}解析事件数据失败:${ANSI.reset}`, e.message);
            }
          }
        }
      }
    } catch (err) {
      if (!isRunning) break;
      console.warn(`${ANSI.yellow}⚠️ 连接异常: ${err.message}，将在 3 秒后重试...${ANSI.reset}`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

// ==========================================
// 3. 路由启动
// ==========================================
if (isExposeSubcommand) {
  startExposeTunnel();
} else {
  let proxyPort = 0;
  if (isProxySubcommand) {
    const pArg = getArg('p', 'port', '8787');
    proxyPort = parseInt(pArg, 10) || 8787;
  } else if (args.includes('--proxy')) {
    const pIdx = args.indexOf('--proxy');
    const nextArg = args[pIdx + 1];
    if (nextArg && /^\d+$/.test(nextArg)) {
      proxyPort = parseInt(nextArg, 10);
    } else {
      const pArg = getArg('p', 'port', '8787');
      proxyPort = parseInt(pArg, 10) || 8787;
    }
  }

  const binId = getArg('b', 'bin', process.env.WEBHOOK_BIN || '');
  const targetUrl = getArg('t', 'target', process.env.WEBHOOK_TARGET || '');

  if (!isProxySubcommand && !binId && !proxyPort) {
    console.error(`${ANSI.red}❌ 错误: 未指定有效的运行模式。${ANSI.reset}`);
    console.error(`查看帮助: node scripts/forward.mjs --help`);
    process.exit(1);
  }

  if (!isProxySubcommand && (!binId || !targetUrl) && !proxyPort) {
    console.error(`${ANSI.red}❌ 错误: Webhook 入站转发需指定 -b <bin> 和 -t <target>${ANSI.reset}`);
    process.exit(1);
  }

  if (proxyPort > 0) {
    startProxyServer(proxyPort);
  }

  if (binId && targetUrl) {
    startWebhookForwarder(binId, targetUrl);
  }
}
