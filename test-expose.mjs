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

      if (req.url === '/no-content') {
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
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
  console.log('🚀 Starting EdgeNet Web Tunnel End-to-End Verification...\n');
  const { server: mockServer, port: mockPort } = await startMockIntranetServer();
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
      offlineRes.status === 503 && offlineRes.body.toString('utf8').includes('当前未在线'),
      'Disconnected tunnel returns styled 503 offline page'
    );

    // Step 15: Cleanup test tunnel
    const delRes = await fetch(`${WORKER_ORIGIN}/api/tunnels/${TUNNEL_SLUG}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert(delRes.status === 200, 'DELETE /api/tunnels/:slug cleaned up test tunnel');

    console.log('\n🎉 ALL 15 EDGENET WEB TUNNEL E2E TESTS PASSED!');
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
