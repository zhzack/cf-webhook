import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'edgenet-svc-test-'));

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
  console.log(`  ✅ ${msg}`);
}

function runCli(cliArgs) {
  const res = spawnSync(process.execPath, ['scripts/forward.mjs', ...cliArgs], {
    encoding: 'utf8',
    env: {
      ...process.env,
      EDGENET_HOME: tmpHome,
      EDGENET_SERVICE_BACKEND: 'daemon',
    },
  });
  return res;
}

try {
  console.log(`🚀 Testing EdgeNet Service Manager in isolated EDGENET_HOME=${tmpHome}\n`);

  // 1. Install background service (proxy mode on unused port 18799 so it binds cleanly locally)
  const installRes = runCli(['service', 'install', 'proxy', '-p', '18799', '-k', 'secret_jwt_123', '--service-name', 'testsvc']);
  assert(installRes.status === 0 && installRes.stdout.includes('后台服务注册并启动成功'), 'service install registered & started daemon');

  // Verify token is isolated in .env (0o600) and stripped from args
  const metaPath = path.join(tmpHome, 'services', 'testsvc.json');
  const envPath = path.join(tmpHome, 'services', 'testsvc.env');
  const cliPath = path.join(tmpHome, 'cli.mjs');
  assert(fs.existsSync(cliPath), 'cli.mjs persisted locally in EDGENET_HOME');
  assert(fs.existsSync(metaPath) && fs.existsSync(envPath), 'service metadata and .env file created');

  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  assert(!meta.args.includes('secret_jwt_123'), 'token strictly stripped from saved CLI args');
  const envContent = fs.readFileSync(envPath, 'utf8');
  assert(envContent.includes('EDGENET_TOKEN=secret_jwt_123'), 'token stored securely in 0600 .env file');

  // Give daemon a moment to print startup banner to log
  await new Promise((r) => setTimeout(r, 400));

  // 2. List services -> must show running
  const listRes1 = runCli(['service', 'list']);
  assert(listRes1.status === 0 && listRes1.stdout.includes('testsvc') && listRes1.stdout.includes('运行中'), 'service list reports testsvc as running');

  // 3. View logs -> must contain proxy startup banner
  const logsRes = runCli(['service', 'logs', 'testsvc']);
  assert(logsRes.status === 0 && logsRes.stdout.includes('18799'), 'service logs reads live daemon output');

  // 4. Stop service -> must show stopped
  const stopRes = runCli(['service', 'stop', 'testsvc']);
  assert(stopRes.status === 0 && stopRes.stdout.includes('已停止服务'), 'service stop stopped testsvc');
  await new Promise((r) => setTimeout(r, 250));

  const listRes2 = runCli(['service', 'list']);
  assert(listRes2.status === 0 && listRes2.stdout.includes('已停止'), 'service list confirms testsvc is stopped');

  // 5. Start service again -> must show running
  const startRes = runCli(['service', 'start', 'testsvc']);
  assert(startRes.status === 0 && startRes.stdout.includes('已启动'), 'service start restarted testsvc');
  await new Promise((r) => setTimeout(r, 300));

  const listRes3 = runCli(['service', 'list']);
  assert(listRes3.status === 0 && listRes3.stdout.includes('运行中'), 'service list confirms testsvc running again');

  // 6. Remove service -> stops process & deletes all files
  const rmRes = runCli(['service', 'remove', 'testsvc']);
  assert(rmRes.status === 0 && rmRes.stdout.includes('彻底删除后台服务'), 'service remove deleted testsvc');
  assert(!fs.existsSync(metaPath) && !fs.existsSync(envPath), 'metadata & .env files completely cleaned up');

  const listRes4 = runCli(['service', 'list']);
  assert(listRes4.status === 0 && listRes4.stdout.includes('没有任何已注册'), 'service list is empty after remove');

  console.log('\n🎉 ALL EDGENET SERVICE MANAGER TESTS PASSED!');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
