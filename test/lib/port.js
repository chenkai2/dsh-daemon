'use strict';

// test/lib/port.js — allocate a TCP port that is free *on this machine*,
// preferring the one the test used to hard-code.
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
// WHAT IT DOES *NOT* DO
// =====================
// This is allocation, not isolation: it never hands the same port to two callers
// in one process, and it avoids a port that something is listening on right now.
// It cannot stop an unrelated process from grabbing the port a millisecond later.
//
// WHY THE PORT IS NOT HELD OPEN UNTIL THE CHILD BINDS
// ==================================================
// The port is handed to a CHILD process (`dsh web --port N`). A listening socket
// cannot be handed to another process through this API surface: SO_REUSEPORT
// would let two listeners coexist, which is the opposite of what a test wants,
// and SO_REUSEADDR does not allow a second listener on a live port on macOS at
// all. So the strongest available sequence is bind -> read the real port ->
// close -> hand over:
//
//   * for the ephemeral case we ask the kernel for port 0 and read back
//     `server.address().port`, so the port provably was free a microsecond ago
//     (never "probe a guessed number, then hope");
//   * every port already handed out by this process is remembered, so two
//     pickPort() calls in one test cannot return the same value;
//   * the remaining race window is exactly close() -> the child's bind(): one
//     fork+exec of the test's own child (~1-2ms locally, single-digit ms on a
//     loaded machine). It cannot be closed from here; the alternative (holding
//     the listener) makes the child fail 100% of the time, which is worse.
//
// USING IT
// ========
// Every caller has an async entry point already, so resolution happens there:
//
//   let PORT = 0;                       // set at the top of the test's main()
//   ...
//   PORT = await pickPort(3094);
//
// A synchronous `pickPortSync` was deliberately NOT provided: Node cannot bind a
// socket synchronously, and a "sync" wrapper would have to guess a port number
// from `lsof` output — i.e. re-introduce the probe-then-guess race this file is
// about.

const net = require('node:net');

const HOST = '127.0.0.1';
const EPHEMERAL_ATTEMPTS = 20;

// Ports this process has handed out. A test can legitimately call pickPort()
// more than once (e.g. one port for the daemon, one for a fake web server).
const handedOut = new Set();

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

// Resolve a port for a test. `preferred` is used when it is free, which keeps
// the old numbers in logs/debugging; otherwise an ephemeral port is returned.
async function pickPort(preferred) {
  if (Number.isInteger(preferred) && preferred > 0 && !handedOut.has(preferred)) {
    const got = await bindThenRelease(preferred);
    if (got === preferred) {
      handedOut.add(preferred);
      return preferred;
    }
  }
  for (let i = 0; i < EPHEMERAL_ATTEMPTS; i += 1) {
    const got = await bindThenRelease(0);
    if (got && got > 0 && !handedOut.has(got)) {
      handedOut.add(got);
      return got;
    }
  }
  throw new Error('test/lib/port.js: no free port after ' + EPHEMERAL_ATTEMPTS + ' attempts');
}

// Test-only escape hatch: forget what was handed out (a single test process
// normally never needs this; runner-self / fixtures may).
function resetPickedPorts() {
  handedOut.clear();
}

module.exports = { pickPort, resetPickedPorts };
