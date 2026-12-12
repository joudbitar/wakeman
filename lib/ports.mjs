// Is a port free, and if not, who has it? One answer for everything that hands
// out, accepts or reports a port: registry-cli.mjs (the CLI, the add-project
// skill and the dashboard), scan.mjs, and the daemon.
//
// Zero npm dependencies, Node built-ins only.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { listenerPid, processCwd, processName } from './procnet.mjs';

// macOS AirPlay Receiver listens on both of these, on every address, whenever
// it is switched on in System Settings. It can be off during an add and back on
// the next day, so a probe is not enough and the pool skips them always.
export const AIRPLAY_PORTS = new Set([5000, 7000]);

const LOOPBACKS = ['127.0.0.1', '::1'];

function answers(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (val) => {
      sock.destroy();
      resolve(val);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function bindTaken(host, port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    // Only EADDRINUSE means somebody is there. EADDRNOTAVAIL is a machine with
    // no IPv6, EACCES a privileged port.
    probe.once('error', (err) => resolve(err.code === 'EADDRINUSE'));
    probe.listen(port, host, () => probe.close(() => resolve(false)));
  });
}

// True when anything holds `port` on either loopback family.
//
// The connect comes first and is the one that finds most holders. macOS lets a
// process bind 127.0.0.1:5000 while another one listens on *:5000, so the bind
// test on its own called AirPlay's port free and every add was given it. The
// bind test stays for a socket that holds the port without answering. Both
// touch loopback only.
export async function portListening(port, timeoutMs = 300) {
  for (const host of LOOPBACKS) if (await answers(host, port, timeoutMs)) return true;
  for (const host of LOOPBACKS) if (await bindTaken(host, port)) return true;
  return false;
}

// The pool ports a scan must not assign: AirPlay's, plus whatever is listening
// right now. Walks the pool only until it has seen `need` usable ports, since a
// merge can never want more than one per candidate.
export async function unusablePoolPorts({ claimed, need, start, step }) {
  const out = new Set(AIRPLAY_PORTS);
  for (let port = start, found = 0; found < need && port < 65000; port += step) {
    if (claimed.has(port) || out.has(port)) continue;
    if (await portListening(port)) out.add(port);
    else found += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// the holder: lsof on macOS, /proc on Linux, where minimal installs ship no
// lsof. Neither sees another user's processes without root. None of these throw.
// ---------------------------------------------------------------------------

// The first value of one lsof -F field (one field per line, letter first).
function lsofField(args, letter) {
  try {
    const out = execFileSync('lsof', args, { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    const line = out.split('\n').find((l) => l[0] === letter);
    return line ? line.slice(1).trim() || null : null;
  } catch {
    return null;
  }
}

export function pidOnPort(port) {
  if (process.platform === 'linux') return listenerPid(port);
  const pid = Number(lsofField(['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], 'p'));
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

export function pidCwd(pid) {
  if (process.platform === 'linux') return processCwd(pid);
  return lsofField(['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], 'n');
}

export function pidName(pid) {
  if (process.platform === 'linux') return processName(pid);
  // +c 0: the full name; lsof cuts it to nine characters otherwise.
  return lsofField(['+c', '0', '-a', '-p', String(pid), '-d', 'cwd', '-Fc'], 'c');
}

// { pid, name, cwd } of the process listening on `port`, or null when there is
// none we can see.
export function portHolder(port) {
  const pid = pidOnPort(port);
  return pid ? { pid, name: pidName(pid), cwd: pidCwd(pid) } : null;
}

// The holder as it reads after "port N is in use right now by".
export function describeHolder(port, holder) {
  if (!holder) return 'a process wakeman cannot identify (it may belong to another user)';
  const who = `${holder.name || 'a process'} (pid ${holder.pid}${holder.cwd ? `, running in ${holder.cwd}` : ''})`;
  return AIRPLAY_PORTS.has(port) && /^ControlCe/.test(holder.name || '') ? `macOS AirPlay Receiver, ${who}` : who;
}

// True if two directory paths refer to the same directory. Resolves both (so
// trailing-slash / `.` segments don't matter) and, best-effort, dereferences
// symlinks: lsof reports the real path, but a project's dir may be a symlink, so
// a plain string compare would wrongly flag a legitimate manual server.
export function sameDir(a, b) {
  if (!a || !b) return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p; // may not exist locally (e.g. lsof's view)
    }
  };
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return ra === rb || real(ra) === real(rb);
}
