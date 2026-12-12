// Registering a project must not end on the conflict page. Four ways it used to:
// the pool handed out a port another process held on the wildcard address, an
// explicit --port was never checked, a conflict outlived its cause until the
// daemon restarted, and `verify` timed out without saying "conflict".
//
// The second half boots a real daemon on a random port against a temp state dir
// and drives the add-project skill's script at it. The holders are real child
// processes in a folder of their own, so lsof and /proc get real answers.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pickPort, addEntry, RegistryError, POOL_START, POOL_STEP } from '../lib/registry-cli.mjs';
import { portListening, unusablePoolPorts, portHolder, AIRPLAY_PORTS } from '../lib/ports.mjs';
import { mergeRegistry } from '../lib/registry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL = path.join(ROOT, '.claude', 'skills', 'add-project', 'scripts', 'registry.mjs');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wakeman-ports-')));
const STATE = path.join(TMP, 'state');
const REGISTRY = path.join(STATE, 'projects.json');
const STRANGER_DIR = path.join(TMP, 'stranger');
fs.mkdirSync(STATE);
fs.mkdirSync(STRANGER_DIR);

const HAS_V6 = await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(0, '::1', () => s.close(() => resolve(true)));
});

// Every listener, so a failed assertion cannot leave one holding the run open.
const listeners = new Set();
function listenOn(host, port = 0) {
  return new Promise((resolve, reject) => {
    const s = net.createServer((c) => c.destroy());
    s.once('error', reject);
    s.listen({ port, host, ipv6Only: host === '::' }, () => {
      listeners.add(s);
      resolve(s);
    });
  });
}

async function freePort() {
  const s = await listenOn('127.0.0.1');
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

let dirSeq = 0;
function projectDir() {
  const dir = path.join(TMP, `site-${(dirSeq += 1)}`);
  fs.mkdirSync(dir);
  return dir;
}

// An HTTP server in another process and another folder. Resolves once it listens.
const children = new Set();
function stranger(port, { host = '127.0.0.1', cwd = STRANGER_DIR } = {}) {
  const child = spawn(process.execPath, ['-e', `
    require('http').createServer((q, s) => s.end('stranger')).listen(${port}, ${JSON.stringify(host)}, () => console.log('up'));
  `], { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  children.add(child);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.leave = () => {
    child.kill();
    children.delete(child);
    return exited;
  };
  return new Promise((resolve, reject) => {
    child.stdout.once('data', () => resolve(child));
    child.once('exit', () => reject(new Error(`stranger could not take :${port}`)));
  });
}

async function until(pred, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const val = await pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 50));
  } while (Date.now() < deadline);
  return null;
}

// ---------------------------------------------------------------------------
// who has the port
// ---------------------------------------------------------------------------

for (const host of ['127.0.0.1', '0.0.0.0', ...(HAS_V6 ? ['::1', '::'] : [])]) {
  test(`portListening sees a listener on ${host}`, async () => {
    const s = await listenOn(host);
    const { port } = s.address();
    assert.equal(await portListening(port), true);
    await new Promise((r) => s.close(r));
    assert.equal(await portListening(port), false, 'and that it left');
  });
}

// Claim the whole pool below `last`, so the next pick has to decide about it.
const claimedBelow = (last) => ({
  projects: Array.from({ length: (last - POOL_START) / POOL_STEP }, (_, i) => ({ host: `p${i}`, port: POOL_START + i * POOL_STEP })),
});

test('pickPort steps over the AirPlay ports whether or not AirPlay is on', async () => {
  for (const port of AIRPLAY_PORTS) {
    const picked = await pickPort(claimedBelow(port));
    assert.ok(picked > port, `picked ${picked} with everything below ${port} claimed`);
  }
});

test('pickPort steps over a port held on the wildcard address', async () => {
  // High in the pool, where a dev machine has nothing of its own.
  let s = null;
  let port = 41010;
  for (; !s; port += POOL_STEP) s = await listenOn('0.0.0.0', port).catch(() => null);
  port -= POOL_STEP;
  assert.ok((await pickPort(claimedBelow(port))) > port);
  s.close();
});

test('a scan steps over AirPlay and over ports in use', async () => {
  const merge = (opts) => mergeRegistry({
    existing: null,
    candidates: [{ dir: '/tmp/x/a', name: 'a', framework: 'next' }, { dir: '/tmp/x/b', name: 'b', framework: 'next' }],
    startCmdFor: () => 'npm run dev',
    sanitizeHost: (n) => n,
    dirExists: () => true,
    ...opts,
  }).map((p) => p.port);
  assert.deepEqual(merge({ poolStart: 4990 }), [4990, 5010], 'AirPlay is skipped without being told');

  const s = await listenOn('0.0.0.0');
  const { port } = s.address();
  const unusable = await unusablePoolPorts({ claimed: new Set(), need: 2, start: port, step: 1 });
  s.close();
  assert.ok(unusable.has(port));
  assert.ok(!merge({ poolStart: port, poolStep: 1, unusable }).includes(port));
});

// ---------------------------------------------------------------------------
// addEntry
// ---------------------------------------------------------------------------

test('an explicit port somebody is on is refused, and the error names them', async () => {
  const port = await freePort();
  const child = await stranger(port, { host: '0.0.0.0' });
  const reg = { projects: [] };
  await assert.rejects(addEntry(reg, { host: 'x', dir: projectDir(), startCmd: 'true', port }), (err) => {
    assert.ok(err instanceof RegistryError);
    assert.match(err.message, new RegExp(`port ${port} is in use right now by node.* \\(pid ${child.pid}, running in ${STRANGER_DIR}\\)`));
    return true;
  });
  assert.deepEqual(reg.projects, [], 'nothing was registered');
  await child.leave();
});

test('an explicit port held by the project\'s own hand-started server is accepted', async () => {
  const dir = projectDir();
  const port = await freePort();
  const child = await stranger(port, { cwd: dir });
  const { entry } = await addEntry({ projects: [] }, { host: 'mine', dir, startCmd: 'true', port });
  assert.equal(entry.port, port);
  await child.leave();
});

test('a re-add leaves a port a stranger took, unless the command spells it out', async () => {
  const dir = projectDir();
  const port = await freePort();
  const child = await stranger(port);
  const reg = { projects: [{ host: 'x', dir, port, startCmd: 'true' }] };

  const hard = addEntry(reg, { host: 'x', dir, startCmd: `serve --port ${port}` });
  await assert.rejects(hard, /is in use right now/);
  assert.equal(reg.projects[0].port, port);

  // The daemon runs it: the listener is its own, whatever folder it is in.
  const running = await addEntry(reg, { host: 'x', dir, startCmd: 'true', isRunning: async () => true });
  assert.equal(running.entry.port, port);
  assert.equal(running.movedFrom, null);

  const moved = await addEntry(reg, { host: 'x', dir, startCmd: 'serve --port <port>' });
  assert.equal(moved.movedFrom, port);
  assert.notEqual(moved.entry.port, port);
  assert.equal(moved.entry.startCmd, `serve --port ${moved.entry.port}`);
  await child.leave();
});

// ---------------------------------------------------------------------------
// against a real daemon
// ---------------------------------------------------------------------------

const DAEMON_PORT = await freePort();
const SERVE = `${JSON.stringify(process.execPath)} -e "require('http').createServer((q,s)=>s.end('mine')).listen(process.env.PORT,'127.0.0.1')"`;
let daemon;

function get(host, reqPath = '/') {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: DAEMON_PORT, path: reqPath, headers: { host: `${host}.localhost` } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function rowFor(host) {
  return JSON.parse((await get('wakeman', '/__wakeman/status')).body).projects.find((p) => p.host === host);
}

// The skill's script. WAKEMAN_PORT is left out of its environment on purpose:
// the registry's own `port` is how it finds this daemon.
function skill(...args) {
  const env = { ...process.env, WAKEMAN_STATE_DIR: STATE };
  delete env.WAKEMAN_PORT;
  delete env.WAKEMAN_FALLBACK_PORT;
  const child = spawn(process.execPath, [SKILL, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (c) => (out.stdout += c));
  child.stderr.on('data', (c) => (out.stderr += c));
  return new Promise((resolve) => child.once('close', (code) => resolve({ code, ...out })));
}

// Register `host`, then let a stranger take its port before the first visit.
async function conflicted(host) {
  const dir = projectDir();
  const port = await freePort();
  const added = await skill('add', '--host', host, '--dir', dir, '--start-cmd', SERVE, '--port', String(port));
  assert.equal(added.code, 0, added.stderr);
  const child = await stranger(port);
  assert.ok(await until(async () => (await rowFor(host))?.port === port), 'the daemon loaded the entry');
  assert.deepEqual(await get(host), { status: 502, body: 'port conflict\n' });
  return { dir, port, child };
}

before(async () => {
  fs.writeFileSync(REGISTRY, JSON.stringify({ port: DAEMON_PORT, projects: [] }));
  const env = { ...process.env, WAKEMAN_STATE_DIR: STATE, WAKEMAN_REAP_INTERVAL_MS: '300', WAKEMAN_QUIET: '1' };
  for (const k of ['WAKEMAN_PORT', 'WAKEMAN_FALLBACK_PORT', 'WAKEMAN_CONFIG', 'WAKEMAN_LOGS_DIR', 'WAKEMAN_CONTROL_TOKEN_PATH', 'WAKEMAN_WATCH_SOURCE']) delete env[k];
  daemon = spawn(process.execPath, [path.join(ROOT, 'wakeman.mjs')], { env, stdio: 'ignore' });
  assert.ok(await until(() => get('wakeman', '/__wakeman/status').catch(() => null)), 'the daemon answered');
});

after(async () => {
  for (const s of listeners) s.close();
  for (const child of children) child.kill();
  if (daemon) {
    const gone = new Promise((r) => daemon.once('exit', r));
    daemon.kill();
    await gone;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('a conflict ends when the registry gives the project another port', async () => {
  const { dir, child } = await conflicted('mover');
  const next = await freePort();
  const r = await skill('add', '--host', 'mover', '--dir', dir, '--start-cmd', SERVE, '--port', String(next));
  assert.equal(r.code, 0, r.stderr);
  const ok = await until(async () => {
    const res = await get('mover');
    return res.status === 200 && res;
  });
  assert.equal(ok?.body, 'mine', 'the stranger still holds the old port, and the project is up on the new one');
  await child.leave();
});

test('a conflict ends on the next visit once the port is free', async () => {
  const { child } = await conflicted('waiter');
  await child.leave();
  assert.equal((await until(async () => {
    const res = await get('waiter');
    return res.status === 200 && res;
  }))?.body, 'mine');
});

test('the dashboard sees a conflict end with nobody visiting', async () => {
  const { child } = await conflicted('watched');
  assert.equal((await rowFor('watched')).conflict, true);
  await new Promise((r) => setTimeout(r, 700)); // two reaper ticks
  assert.equal((await rowFor('watched')).conflict, true, 'a conflict that stands is left alone');
  await child.leave();
  const row = await until(async () => {
    const now = await rowFor('watched');
    return !now.conflict && now;
  });
  assert.equal(row?.state, 'stopped');
  assert.equal(row.lastError, null);
});

test('verify names a port conflict instead of timing out', async () => {
  const { port, child } = await conflicted('named');
  const r = await skill('verify', '--host', 'named', '--timeout-s', '20');
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, new RegExp(`^port conflict: http://named\\.localhost:${DAEMON_PORT}/ .*port ${port} is in use by node.*pid ${child.pid}\\b`));
  await child.leave();
});

test('verify passes on the port the daemon is on', async () => {
  const dir = projectDir();
  const added = await skill('add', '--host', 'plain', '--dir', dir, '--start-cmd', SERVE, '--port', String(await freePort()));
  assert.equal(added.code, 0, added.stderr);
  const r = await skill('verify', '--host', 'plain', '--timeout-s', '20');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `ok: http://plain.localhost:${DAEMON_PORT}/ answered 200\n`);

  // Moving a project that is up: the old server has to go, or the daemon keeps
  // proxying to a port nothing is listening on.
  const oldPort = (await rowFor('plain')).port;
  const next = await freePort();
  assert.equal((await skill('add', '--host', 'plain', '--dir', dir, '--start-cmd', SERVE, '--port', String(next))).code, 0);
  assert.equal((await skill('verify', '--host', 'plain', '--timeout-s', '20')).code, 0);
  assert.ok(await until(async () => !(await portListening(oldPort))), 'the old server is gone');
});

test('verify says so when the daemon does not know the project', async () => {
  const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
  const other = path.join(TMP, 'other-state');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'projects.json'), JSON.stringify({ ...reg, projects: [{ host: 'unknown', dir: TMP, port: 1234, startCmd: 'true' }] }));
  const env = { ...process.env, WAKEMAN_STATE_DIR: other, WAKEMAN_PORT: String(DAEMON_PORT) };
  const child = spawn(process.execPath, [SKILL, 'verify', '--host', 'unknown', '--timeout-s', '1'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  const code = await new Promise((r) => child.once('close', r));
  assert.equal(code, 2);
  assert.match(stderr, new RegExp(`the daemon on :${DAEMON_PORT} has not loaded "unknown" on port 1234`));
});

test('portHolder is null for a free port', async () => {
  assert.equal(portHolder(await freePort()), null);
});
