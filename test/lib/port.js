'use strict';

// test/lib/port.js — allocate a TCP port that is free *on this machine*,
// preferring the one a test used to hard-code.
//
// WHY THIS EXISTS
// ===============
// The tests used to hard-code 3093-3099. Two suites on one machine (two agents,
// a leftover process from a killed run, a developer with the daemon installed)
// then fought over the same port and the loser died with EADDRINUSE — a fake red
// that had nothing to do with the code under test. That collision is why the
// team needed an external global lock to serialise suite runs; with allocation
// in place the lock is only about CPU contention, not correctness.
//
// WHY A LOCK FILE IS NECESSARY (measured, not theoretical)
// ======================================================
// bind -> read the port back -> close -> hand it to a child is the only
// sequence that works (the child must bind it itself), but that sequence has a
// cross-process race: two test processes asking for the same preferred port can
// BOTH bind it in turn and both walk away with 3191, because the first one has
// already closed its socket before the second one tries. This was reproduced
// with two concurrent copies of restart-request (both used 3191 and corrupted
// each other). Therefore every handed-out port is claimed with an exclusive
// lock file BEFORE it is returned:
//
//   * lock path: <os.tmpdir()>/dsh-daemon-test-port-<port>.lock
//   * content:   the owning OS pid
//   * create:    fs.writeFileSync(..., { flag: 'wx' }) — only one process wins
//   * stale:     if the pid in the lock is dead, the next caller unlinks it and
//                retries; a SIGKILLed test therefore cannot poison the port
//   * release:   normal process exit unlinks the locks it owns; a hard kill
//                leaves them for the dead-owner recovery above
//
// With the lock: the same preferred port goes to exactly one process. The
// ephemeral path is also lock-protected across processes, and `handedOut`
// de-duplicates within one process (a test may legitimately ask twice).
//
// WHAT THIS DOES *NOT* DO
// =====================
// This is allocation, not isolation. It cannot stop an unrelated process from
// binding the port a millisecond after the lock-holder verifies it, and it does
// not kill anything: tests must only signal pids they spawned or recorded.
//
// WHY THE PORT IS NOT HELD OPEN UNTIL THE CHILD BINDS
// ==================================================
// The port is handed to a CHILD process (`dsh web --port N`). A listening socket
// cannot be handed to another process through this API surface: SO_REUSEPORT
// would let two listeners coexist, which is the opposite of what a test wants,
// and SO_REUSEADDR does not allow a second listener on a live port on macOS at
// all. So the strongest available sequence is bind -> read the real port ->
// close -> hand over, now made cross-process exclusive by the lock above.

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const HOST = '127.0.0.1';
const EPHEMERAL_ATTEMPTS = 20;

// Ports this process has handed out. A test can legitimately call pickPort()
// more than once (e.g. one port for the daemon, one for a fake web server).
const handedOut = new Set();
// Lock files this process owns; removed on normal exit.
const claimedLocks = new Set();
let exitHookInstalled = false;

function trace(kind, port) {
  if (process.env.DSH_TEST_PORT_TRACE === '1') {
    console.log('[test-port] pid=' + process.pid + ' port=' + port + ' kind=' + kind);
  }
}

function lockPath(port) {
  return path.join(os.tmpdir(), 'dsh-daemon-test-port-' + port + '.lock');
}

function pidAlive(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function readLockOwner(lock) {
  try { return Number(fs.readFileSync(lock, 'utf8').trim()) || 0; } catch (e) { return 0; }
}

function releaseClaim(lock) {
  try {
    if (readLockOwner(lock) === process.pid) fs.unlinkSync(lock);
  } catch (e) { /* already gone */ }
  claimedLocks.delete(lock);
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const lock of Array.from(claimedLocks)) releaseClaim(lock);
  });
}

// Exclusive per-port claim. Returns the lock path, or null when another LIVE
// process owns this port. A dead owner is recovered immediately.
function claimPort(port) {
  const lock = lockPath(port);
  const write = () => fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  try {
    write();
    installExitHook();
    claimedLocks.add(lock);
    return lock;
  } catch (e) {
    if (!e || e.code !== 'EEXIST') return null;
    const owner = readLockOwner(lock);
    if (pidAlive(owner)) return null;
    // Dead owner (SIGKILLed test): reclaim, then compete normally.
    try { fs.unlinkSync(lock); } catch (e2) { /* raced */ }
    try {
      write();
      installExitHook();
      claimedLocks.add(lock);
      return lock;
    } catch (e3) { return null; }
  }
}

// Bind `port` (0 = let the kernel choose), read the real port back, close.
// Resolves null when the port is taken, so callers can retry instead of racing.
function bindThenRelease(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    let settled = false;
    const done = (value, err) => {
      if (settled) return;
      settled = true;
      try { server.close(function () {}); } catch (e) { /* never listened */ }
      if (err) reject(err);
      else resolve(value);
    };
    // Stays attached for the server's whole life: a late error (a race after
    // the bind) must become "port taken, retry", not an uncaught exception.
    server.on('error', (err) => done(null, err && err.code === 'EADDRINUSE' ? null : err));
    server.listen({ host: HOST, port, exclusive: true }, () => {
      const actual = server.address().port;
      server.close(() => done(actual));
    });
  });
}

async function claimAndVerify(port, kind) {
  // Claim first, then verify: another lock-aware process cannot take it, and a
  // non-cooperating listener makes the bind fail (release + retry elsewhere).
  const lock = claimPort(port);
  if (!lock) return null;
  try {
    const got = await bindThenRelease(port);
    if (got === port) return port;
  } catch (e) { /* fall through to release */ }
  releaseClaim(lock);
  return null;
}

// Resolve a port for a test. `preferred` is used when it is free and unclaimed,
// which keeps the old numbers in logs/debugging; otherwise an ephemeral port is
// returned. Both paths are claimed across processes.
async function pickPort(preferred) {
  if (Number.isInteger(preferred) && preferred > 0 && !handedOut.has(preferred)) {
    const got = await claimAndVerify(preferred, 'preferred');
    if (got === preferred) {
      handedOut.add(preferred);
      trace('preferred', preferred);
      return preferred;
    }
  }
  for (let i = 0; i < EPHEMERAL_ATTEMPTS; i += 1) {
    const provisional = await bindThenRelease(0);
    if (!provisional || provisional <= 0 || handedOut.has(provisional)) continue;
    const got = await claimAndVerify(provisional, 'ephemeral');
    if (got === provisional) {
      handedOut.add(provisional);
      trace('ephemeral', provisional);
      return provisional;
    }
  }
  throw new Error('test/lib/port.js: no free port after ' + EPHEMERAL_ATTEMPTS + ' attempts');
}

// Test-only escape hatch: forget what was handed out and release owned locks
// (a single test process normally never needs this; runner-self / fixtures may).
function resetPickedPorts() {
  for (const lock of Array.from(claimedLocks)) releaseClaim(lock);
  handedOut.clear();
}

module.exports = { pickPort, resetPickedPorts };
