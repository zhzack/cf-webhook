import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const WORKER_ORIGIN = process.env.WORKER_ORIGIN || 'http://127.0.0.1:8787';
const TUNNEL_SLUG = 'e2edemo';
const TUNNEL_HOST = `t-${TUNNEL_SLUG}.b1uegrey.xyz`;

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
  console.log(`  ✅ ${msg}`);
}

// 1. 启动一个全功能模拟内网 Web 服务
function startMockIntranetServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': [
            'app_sid=12345; Path=/; HttpOnly',
            'evil_cookie=bad; Domain=.b1uegrey.xyz; Path=/',
          ],
        });
        res.end('<h1>Hello from Intranet Web Service!</h1>');
        return;
      }

      if (req.url === '/api/echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers }));
        return;
      }

      if (req.url === '/api/upload' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const buf = Buffer.concat(chunks);
          const hash = crypto.createHash('sha256').update(buf).digest('hex');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ bytes: buf.length, sha256: hash }));
        });
        return;
      }

      if (req.url === '/binary') {
        const buf = Buffer.alloc(400 * 1024);
        for (let i = 0; i < buf.length; i++) buf[i] = i % 251;
        const hash = crypto.createHash('sha256').update(buf).digest('hex');
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'X-Expected-Sha256': hash,
        });
        res.end(buf);
        return;
      }

      if (req.url === '/redirect') {
        const addr = server.address();
        res.writeHead(302, { Location: `http://127.0.0.1:${addr.port}/after-redirect?ok=1` });
        res.end();
        return;
      }

      if (req.url === '/cross-redirect') {
        res.writeHead(302, {
          Location: 'https://sso.ap.immotors.com/oauth/authorize?next=/home',
          'Set-Cookie': 'corp_sid=abc; Domain=.ap.immotors.com; Path=/; HttpOnly',
        });
        res.end();
        return;
      }

      if (req.url === '/no-content') {
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    });

    // 极简 RFC 6455 WebSocket Echo Server（测试文本/二进制/子协议/Cookie/ping 不冲突）
    function encodeWsFrame(opcode, payloadBuf) {
      const len = payloadBuf.length;
      let header;
      if (len < 126) {
        header = Buffer.from([0x80 | opcode, len]);
      } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      return Buffer.concat([header, payloadBuf]);
    }

    let wsClosedCount = 0;
    let lastWsUpgradeHeaders = null;

    server.on('upgrade', (req, socket) => {
      if (!req.url?.startsWith('/ws')) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      lastWsUpgradeHeaders = { ...req.headers };
      const key = req.headers['sec-websocket-key'];
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      const reqProto = req.headers['sec-websocket-protocol'];
      const protoLine = reqProto ? `Sec-WebSocket-Protocol: ${String(reqProto).split(',')[0].trim()}\r\n` : '';
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protoLine}\r\n`
      );

      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let payloadLen = buf[1] & 0x7f;
          let offset = 2;
          if (payloadLen === 126) {
            if (buf.length < 4) return;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buf.length < 10) return;
            payloadLen = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + payloadLen) return;
          const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
          offset += maskLen;
          const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
          buf = buf.subarray(offset + payloadLen);

          if (maskKey) {
            for (let i = 0; i < payload.length; i++) {
              payload[i] ^= maskKey[i % 4];
            }
          }

          if (opcode === 0x8) {
            // Close frame
            socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
            socket.end();
            return;
          } else if (opcode === 0x1) {
            // Text frame -> echo with prefix
            const txt = payload.toString('utf8');
            socket.write(encodeWsFrame(0x1, Buffer.from(`echo:${txt}`, 'utf8')));
          } else if (opcode === 0x2) {
            // Binary frame -> echo raw bytes
            socket.write(encodeWsFrame(0x2, payload));
          } else if (opcode === 0x9) {
            // Ping -> Pong
            socket.write(encodeWsFrame(0xa, payload));
          }
        }
      });

      socket.on('close', () => {
        wsClosedCount += 1;
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        getWsStats: () => ({ wsClosedCount, lastWsUpgradeHeaders }),
      });
    });
  });
}

// 用原生 http.request 发送带自定义 Host 头的请求（Node fetch 会屏蔽自定义 Host 头）
function rawRequest({ method = 'GET', path = '/', host, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const u = new URL(WORKER_ORIGIN);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port || 80,
        method,
        path,
        headers: {
          Host: host,
          'X-Tunnel-Host': host,
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function run() {
  console.log('🚀 Starting EdgeNet Web Tunnel End-to-End Verification (HTTP + WebSocket)...\n');
  const { server: mockServer, port: mockPort, getWsStats } = await startMockIntranetServer();
  console.log(`📡 Mock intranet web server listening on http://127.0.0.1:${mockPort}`);

  let cliProc = null;

  try {
    // Step 1: Health & CLI script endpoint check
    const healthRes = await fetch(`${WORKER_ORIGIN}/api/health`);
    const health = await healthRes.json();
    assert(healthRes.status === 200 && health.service === 'edgenet', 'Health check returns service=edgenet');

    const cliRes = await fetch(`${WORKER_ORIGIN}/cli.mjs`);
    const cliText = await cliRes.text();
    assert(cliRes.status === 200 && cliText.includes('EdgeNet CLI'), '/cli.mjs serves upgraded CLI script');

    // Step 2: Login to obtain JWT token
    const loginRes = await fetch(`${WORKER_ORIGIN}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', nickname: '测试管理员' }),
    });
    const loginData = await loginRes.json();
    assert(loginRes.status === 200 && Boolean(loginData.token), 'Local dev login returned valid JWT');
    const token = loginData.token;

    // 清理可能残留的同名测试隧道
    await fetch(`${WORKER_ORIGIN}/api/tunnels/${TUNNEL_SLUG}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {});

    // Step 3: Spawn CLI in expose mode
    console.log(`\n🔌 Launching CLI: node scripts/forward.mjs expose ${mockPort} -n ${TUNNEL_SLUG}`);
    cliProc = spawn(
      process.execPath,
      ['scripts/forward.mjs', 'expose', String(mockPort), '-n', TUNNEL_SLUG, '-k', token, '-s', WORKER_ORIGIN],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('CLI connect timeout (10s)')), 10000);
      let out = '';
      cliProc.stdout.on('data', (chunk) => {
        const s = chunk.toString();
        out += s;
        if (s.includes('隧道已就绪')) {
          clearTimeout(timeout);
          resolve();
        }
      });
      cliProc.stderr.on('data', (chunk) => {
        out += chunk.toString();
      });
      cliProc.on('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`CLI exited prematurely with code ${code}: ${out}`));
      });
    });
    assert(true, 'CLI connected to TunnelHub Durable Object via WebSocket');

    // Step 4: Verify tunnel appears online in /api/tunnels
    const listRes = await fetch(`${WORKER_ORIGIN}/api/tunnels`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const listData = await listRes.json();
    const found = (listData.tunnels || []).find((t) => t.slug === TUNNEL_SLUG);
    assert(found && found.status === 'online', 'GET /api/tunnels reports e2edemo as online');

    // Step 5: Public HTML visit & Set-Cookie domain stripping
    const htmlRes = await rawRequest({ host: TUNNEL_HOST, path: '/' });
    assert(htmlRes.status === 200, 'Public GET / returned 200 OK');
    assert(htmlRes.body.toString('utf8').includes('Hello from Intranet Web Service!'), 'HTML content matches intranet server');
    const setCookies = htmlRes.headers['set-cookie'] || [];
    const joinedCookies = Array.isArray(setCookies) ? setCookies.join('\n') : String(setCookies);
    assert(joinedCookies.includes('app_sid=12345'), 'Normal Set-Cookie preserved');
    assert(!joinedCookies.toLowerCase().includes('.b1uegrey.xyz'), 'Set-Cookie Domain=.b1uegrey.xyz safely stripped');

    // Step 6: Verify auth_token SSO cookie is stripped before forwarding to intranet
    const echoRes = await rawRequest({
      host: TUNNEL_HOST,
      path: '/api/echo',
      headers: {
        Cookie: 'auth_token=SUPER_SECRET_SSO_JWT; app_user=alice',
        'X-Custom-Test': 'edgenet-ok',
      },
    });
    const echoJson = JSON.parse(echoRes.body.toString('utf8'));
    assert(echoJson.headers['x-custom-test'] === 'edgenet-ok', 'Custom request header forwarded');
    assert(echoJson.headers['x-forwarded-host'] === TUNNEL_HOST, 'X-Forwarded-Host injected accurately');
    assert(echoJson.headers.cookie && echoJson.headers.cookie.includes('app_user=alice'), 'Non-SSO cookie forwarded');
    assert(!echoJson.headers.cookie.includes('auth_token'), 'SSO auth_token cookie strictly stripped from intranet request');

    // Step 7: Large >256KB binary upload (multi-chunk request framing)
    const uploadBuf = crypto.randomBytes(320 * 1024);
    const expectedUploadSha = crypto.createHash('sha256').update(uploadBuf).digest('hex');
    const uploadRes = await rawRequest({
      method: 'POST',
      host: TUNNEL_HOST,
      path: '/api/upload',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(uploadBuf.length) },
      body: uploadBuf,
    });
    const uploadJson = JSON.parse(uploadRes.body.toString('utf8'));
    assert(
      uploadRes.status === 200 && uploadJson.bytes === uploadBuf.length && uploadJson.sha256 === expectedUploadSha,
      '320KB multi-chunk POST upload SHA-256 matched byte-for-byte'
    );

    // Step 8: Large >256KB binary download (multi-chunk response streaming)
    const binRes = await rawRequest({ host: TUNNEL_HOST, path: '/binary' });
    const actualBinSha = crypto.createHash('sha256').update(binRes.body).digest('hex');
    assert(
      binRes.status === 200 && binRes.body.length === 400 * 1024 && actualBinSha === binRes.headers['x-expected-sha256'],
      '400KB multi-chunk binary download SHA-256 matched byte-for-byte'
    );

    // Step 9: 302 Location header rewrite (127.0.0.1:<port> -> public origin)
    const redirRes = await rawRequest({ host: TUNNEL_HOST, path: '/redirect' });
    assert(redirRes.status === 302, '302 redirect status preserved (not auto-followed)');
    assert(
      redirRes.headers.location === `http://${TUNNEL_HOST}/after-redirect?ok=1`,
      `Location header rewritten cleanly (${redirRes.headers.location})`
    );

    // Step 10: 204 No Content (null-body status handling)
    const noContentRes = await rawRequest({ host: TUNNEL_HOST, path: '/no-content' });
    assert(noContentRes.status === 204 && noContentRes.body.length === 0, '204 No Content handled without error');

    // Step 10b: WebSocket Pass-Through (Vite HMR subprotocol, text, literal "ping", 64KB binary, close propagation)
    console.log('\n🔄 Testing WebSocket full-duplex pass-through...');
    const wsUrl = `${WORKER_ORIGIN.replace(/^http/, 'ws')}/ws/hmr?room=42`;
    const visitorWs = new WebSocket(wsUrl, {
      protocols: ['vite-hmr'],
      headers: {
        'X-Tunnel-Host': TUNNEL_HOST,
        Cookie: 'auth_token=TOP_SECRET_JWT; ws_session=ok999',
      },
    });
    visitorWs.binaryType = 'arraybuffer';

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Visitor WS open timeout')), 8000);
      visitorWs.onopen = () => {
        clearTimeout(t);
        resolve();
      };
      visitorWs.onerror = (e) => {
        clearTimeout(t);
        reject(new Error(`Visitor WS error: ${e.message}`));
      };
    });
    assert(visitorWs.protocol === 'vite-hmr', 'WebSocket subprotocol negotiated (vite-hmr)');

    const wsStatsAfterOpen = getWsStats();
    assert(
      wsStatsAfterOpen.lastWsUpgradeHeaders?.cookie?.includes('ws_session=ok999') &&
        !wsStatsAfterOpen.lastWsUpgradeHeaders?.cookie?.includes('auth_token'),
      'WebSocket upgrade forwarded app cookie and stripped SSO auth_token'
    );

    // Verify activeWsCount === 1
    const midLogsRes = await fetch(`${WORKER_ORIGIN}/api/tunnels/${TUNNEL_SLUG}/logs`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const midLogsData = await midLogsRes.json();
    assert(midLogsData.activeWsCount === 1, 'Tunnel status reports activeWsCount === 1 while WS open');

    // Send literal "ping" (must NOT be swallowed by EdgeNet heartbeat!) and UTF-8 text
    const sendAndWaitWs = (payload) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('WS message echo timeout')), 5000);
        visitorWs.onmessage = (ev) => {
          clearTimeout(t);
          resolve(ev.data);
        };
        visitorWs.send(payload);
      });

    const pingEcho = await sendAndWaitWs('ping');
    assert(pingEcho === 'echo:ping', 'Literal "ping" WS message forwarded to intranet app without heartbeat collision');

    const utf8Echo = await sendAndWaitWs('你好 EdgeNet WebSocket 🚀');
    assert(utf8Echo === 'echo:你好 EdgeNet WebSocket 🚀', 'UTF-8 WebSocket text message echoed intact');

    // Send 64KB binary WS message and verify SHA-256
    const wsBinPayload = crypto.randomBytes(64 * 1024);
    const expectedWsBinSha = crypto.createHash('sha256').update(wsBinPayload).digest('hex');
    const wsBinReply = await sendAndWaitWs(wsBinPayload);
    const actualWsBinSha = crypto.createHash('sha256').update(Buffer.from(wsBinReply)).digest('hex');
    assert(actualWsBinSha === expectedWsBinSha, '64KB binary WebSocket frame echoed byte-for-byte (SHA-256 match)');

    // Close visitor WS and verify propagation to local upstream WS server
    await new Promise((resolve) => {
      visitorWs.onclose = () => resolve();
      visitorWs.close(1000, 'bye');
    });
    await new Promise((r) => setTimeout(r, 250));
    assert(getWsStats().wsClosedCount >= 1, 'Visitor WebSocket close propagated to local intranet WS server');

    const postWsLogsRes = await fetch(`${WORKER_ORIGIN}/api/tunnels/${TUNNEL_SLUG}/logs`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const postWsLogsData = await postWsLogsRes.json();
    assert(
      postWsLogsData.activeWsCount === 0 && postWsLogsData.logs.some((l) => l.method === 'WS' && l.status === 101),
      'After WS close, activeWsCount === 0 and WS 101 logged in Traffic Inspector'
    );

    // Step 11: Hot-reload Password Access Mode
    const patchPwdRes = await fetch(`${WORKER_ORIGIN}/api/tunnels/${TUNNEL_SLUG}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_mode: 'password', access_password: 'secret123' }),
    });
    assert(patchPwdRes.status === 200, 'Hot-switched tunnel access_mode to password');

    const unauthPwdRes = await rawRequest({
      host: TUNNEL_HOST,
      path: '/',
      headers: { Accept: 'text/html' },
    });
    assert(
      unauthPwdRes.status === 401 && unauthPwdRes.body.toString('utf8').includes('__edgenet_unlock'),
      'Unauthenticated visitor blocked by Password Gate page (401)'
    );

    const basicAuth = 'Basic ' + Buffer.from('user:secret123').toString('base64');
    const authPwdRes = await rawRequest({
      host: TUNNEL_HOST,
      path: '/',
      headers: { Authorization: basicAuth },
    });
    assert(authPwdRes.status === 200, 'Valid Basic Auth password unlocked tunnel (200)');

    // Step 12: Hot-reload SSO Owner-Only Mode
    const patchSsoRes = await fetch(`${WORKER_ORIGIN}/api/tunnels/${TUNNEL_SLUG}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_mode: 'sso' }),
    });
    assert(patchSsoRes.status === 200, 'Hot-switched tunnel access_mode to sso');

    const unauthSsoRes = await rawRequest({
      host: TUNNEL_HOST,
      path: '/api/echo',
      headers: { Accept: 'application/json' },
    });
    assert(unauthSsoRes.status === 401, 'Unauthenticated API call blocked in SSO mode (401)');

    const authSsoRes = await rawRequest({
      host: TUNNEL_HOST,
      path: '/api/echo',
      headers: { Cookie: `auth_token=${token}` },
    });
    assert(authSsoRes.status === 200, 'Owner SSO Cookie granted access in SSO mode (200)');

    // Step 13: Live Traffic Logs Inspection
    const logsRes = await fetch(`${WORKER_ORIGIN}/api/tunnels/${TUNNEL_SLUG}/logs`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const logsData = await logsRes.json();
    assert(
      logsRes.status === 200 && Array.isArray(logsData.logs) && logsData.logs.length >= 6,
      `Live traffic inspector recorded ${logsData.logs?.length} requests`
    );

    // Step 14: Console Disconnect & 503 Offline Page Verification
    const discRes = await fetch(`${WORKER_ORIGIN}/api/tunnels/${TUNNEL_SLUG}/disconnect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert(discRes.status === 200, 'POST /api/tunnels/:slug/disconnect succeeded');

    await new Promise((r) => setTimeout(r, 300));
    const offlineRes = await rawRequest({
      host: TUNNEL_HOST,
      path: '/',
      headers: { Accept: 'text/html' },
    });
    assert(
      offlineRes.status === 404 && offlineRes.body.toString('utf8').includes('404'),
      'Disconnected tunnel returns clean 404 Not Found page'
    );

    // Step 15: Cleanup test tunnel
    const delRes = await fetch(`${WORKER_ORIGIN}/api/tunnels/${TUNNEL_SLUG}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert(delRes.status === 200, 'DELETE /api/tunnels/:slug cleaned up test tunnel');

    // Step 16: Wildcard Domain Reverse Tunnel (*.ap.immotors.com -> t-im--<subhost>.b1uegrey.xyz)
    console.log('\n🌐 Testing Wildcard Domain Tunnel (http://*.ap.immotors.com)...');
    const WILD_SLUG = 'imwild';
    await fetch(`${WORKER_ORIGIN}/api/tunnels/${WILD_SLUG}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {});

    const wildCli = spawn(
      process.execPath,
      [
        'scripts/forward.mjs',
        'expose',
        'http://*.ap.immotors.com',
        '-n',
        WILD_SLUG,
        '--connect',
        `127.0.0.1:${mockPort}`,
        '-k',
        token,
        '-s',
        WORKER_ORIGIN,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    try {
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Wildcard CLI connect timeout')), 10000);
        wildCli.stdout.on('data', (chunk) => {
          if (chunk.toString().includes('隧道已就绪')) {
            clearTimeout(t);
            resolve();
          }
        });
        wildCli.on('exit', (code) => {
          clearTimeout(t);
          reject(new Error(`Wildcard CLI exited prematurely: ${code}`));
        });
      });
      assert(true, 'Wildcard CLI connected (auto-defaulted to SSO mode)');

      // Unauthenticated request to wildcard tunnel must be blocked (401 because default is SSO!)
      const unauthWild = await rawRequest({
        host: `t-${WILD_SLUG}--gitlab.b1uegrey.xyz`,
        path: '/api/echo',
        headers: { Accept: 'application/json' },
      });
      assert(unauthWild.status === 401, 'Wildcard tunnel defaulted to SSO protection (401 without token)');

      // Bare slug without --<subhost> returns 404
      const bareWild = await rawRequest({
        host: `t-${WILD_SLUG}.b1uegrey.xyz`,
        path: '/api/echo',
        headers: { Cookie: `auth_token=${token}` },
      });
      assert(bareWild.status === 404, 'Bare wildcard slug without --<subhost> rejected with 404');

      // Authorized wildcard request: Host, Origin, Referer rewritten to gitlab-office.ap.immotors.com
      const wildEcho = await rawRequest({
        host: `t-${WILD_SLUG}--gitlab-office.b1uegrey.xyz`,
        path: '/api/echo',
        headers: {
          Cookie: `auth_token=${token}; corp_app=1`,
          Origin: `http://t-${WILD_SLUG}--gitlab-office.b1uegrey.xyz`,
          Referer: `http://t-${WILD_SLUG}--gitlab-office.b1uegrey.xyz/login`,
        },
      });
      const wildEchoJson = JSON.parse(wildEcho.body.toString('utf8'));
      assert(
        wildEcho.status === 200 && wildEchoJson.headers.host === 'gitlab-office.ap.immotors.com',
        `Wildcard Host mapped cleanly (${wildEchoJson.headers.host})`
      );
      assert(
        wildEchoJson.headers.origin === 'http://gitlab-office.ap.immotors.com' &&
          wildEchoJson.headers.referer === 'http://gitlab-office.ap.immotors.com/login',
        `Origin & Referer rewritten to upstream internal origin (origin=${wildEchoJson.headers.origin}, referer=${wildEchoJson.headers.referer})`
      );

      // Multi-level subdomain: -- becomes dot (a--b -> a.b.ap.immotors.com)
      const multiEcho = await rawRequest({
        host: `t-${WILD_SLUG}--a--b.b1uegrey.xyz`,
        path: '/api/echo',
        headers: { Cookie: `auth_token=${token}` },
      });
      const multiEchoJson = JSON.parse(multiEcho.body.toString('utf8'));
      assert(
        multiEcho.status === 200 && multiEchoJson.headers.host === 'a.b.ap.immotors.com',
        `Multi-level wildcard mapped cleanly (${multiEchoJson.headers.host})`
      );

      // Cross-subdomain 302 Location rewrite + Domain=.ap.immotors.com Set-Cookie stripping
      const crossRes = await rawRequest({
        host: `t-${WILD_SLUG}--gitlab.b1uegrey.xyz`,
        path: '/cross-redirect',
        headers: { Cookie: `auth_token=${token}` },
      });
      const crossCookie = String(crossRes.headers['set-cookie'] || '');
      assert(
        crossRes.status === 302 &&
          crossRes.headers.location === `http://t-${WILD_SLUG}--sso.b1uegrey.xyz/oauth/authorize?next=/home`,
        `Cross-subdomain 302 Location rewritten (${crossRes.headers.location})`
      );
      assert(
        crossCookie.includes('corp_sid=abc') && !crossCookie.toLowerCase().includes('domain='),
        'External internal-domain Set-Cookie Domain stripped so browser preserves login session'
      );
    } finally {
      wildCli.kill('SIGINT');
      await fetch(`${WORKER_ORIGIN}/api/tunnels/${WILD_SLUG}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }

    console.log('\n🎉 ALL EDGENET HTTP + WEBSOCKET + WILDCARD TUNNEL E2E TESTS PASSED!');
  } finally {
    if (cliProc && !cliProc.killed) {
      cliProc.kill('SIGINT');
    }
    mockServer.close();
  }
}

run().catch((err) => {
  console.error('\n❌ TEST FAILED:', err);
  process.exit(1);
});
