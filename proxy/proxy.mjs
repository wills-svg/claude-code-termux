import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';

// musl's resolver reads /etc/resolv.conf, which does not exist on Android, so a
// musl-linked binary cannot resolve names at all. This relay does the resolving
// with bionic's resolver instead. See launcher at $PREFIX/bin/opencode.
const PORT = Number(process.env.OPENCODE_PROXY_PORT || 8899);
const IDLE_MS = Number(process.env.OPENCODE_PROXY_IDLE_MS || 20 * 60 * 1000);
const TOKEN = 'opencode-musl-relay/1';
const PIDFILE = new URL('./proxy.pid', import.meta.url).pathname;
const DEBUG = process.env.OPENCODE_PROXY_DEBUG === '1';
// TCP connects to Anthropic's edge (160.79.104.10) are blackholed roughly 60% of
// the time on this network, and a successful connect lands in 15-60ms, so the
// blackhole wastes the whole timeout. Racing several sockets in parallel turns a
// ~40% success rate per attempt into ~98% with no added latency on the happy path
// (a sequential retry would multiply the 6s penalty instead).
const CONNECT_TIMEOUT_MS = Number(process.env.OPENCODE_PROXY_CONNECT_TIMEOUT || 8000);
const CONNECT_ATTEMPTS = Number(process.env.OPENCODE_PROXY_CONNECT_ATTEMPTS || 6);
// a blackholed wave is cheap to retry: racing again is what turns a
// transient network blip into a success instead of a 502 the client retries
const CONNECT_WAVES = Number(process.env.OPENCODE_PROXY_CONNECT_WAVES || 2);
// Per-tunnel chunk-gap stats, so a real model call can show whether streamed
// tokens arrive evenly or in bursts. Off unless OPENCODE_PROXY_TIMING=1.
const TIMING = process.env.OPENCODE_PROXY_TIMING === '1';
const say = (...a) => console.log(new Date().toISOString(), ...a);

let lastActivity = Date.now();
let busy = 0;

const hopByHop = new Set([
  'proxy-connection', 'proxy-authorization', 'connection', 'keep-alive',
  'transfer-encoding', 'te', 'trailer', 'upgrade',
]);

function clean(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (!hopByHop.has(k.toLowerCase())) out[k] = v;
  return out;
}

function bump() { lastActivity = Date.now(); }

// Idle exit must never interrupt a transfer in flight, so every request and
// every tunnel holds the busy count until its socket closes.
function held() {
  busy++;
  if (DEBUG) say('busy++', busy);
  let done = false;
  return () => { if (!done) { done = true; busy--; bump(); if (DEBUG) say('busy--', busy); } };
}

function fail(res, code, msg) {
  if (!res.headersSent) res.writeHead(code, { 'content-type': 'text/plain' });
  res.end(msg);
}

const server = http.createServer((req, res) => {
  bump();
  if (req.url === '/__health') {
    res.writeHead(200, { 'content-type': 'text/plain', 'x-relay': TOKEN });
    res.end(TOKEN);
    return;
  }
  if (!/^https?:\/\//i.test(req.url)) return fail(res, 501, 'CONNECT or absolute-URI http required');

  const target = new URL(req.url);
  const headers = clean(req.headers);
  headers.host ||= target.host;
  const release = held();
  const upstream = http.request(
    { agent: false, host: target.hostname, port: target.port || 80, method: req.method, path: target.pathname + target.search, headers },
    (ur) => {
      res.writeHead(ur.statusCode ?? 502, clean(ur.headers));
      ur.pipe(res);
    },
  );
  upstream.on('error', (e) => { fail(res, 502, `upstream error: ${e.message}`); release(); });
  res.on('close', () => { upstream.destroy(); release(); });
  req.pipe(upstream);
});

// First socket to establish wins; the rest are torn down. "family 4" is avoided
// because an IPv6-only target would break, and Node's autoSelectFamily already
// skips the unreachable AAAA here.
function connectWithRetry(host, port, attempts, cb, waves = CONNECT_WAVES) {
  let settled = false;
  let timer = null;
  const socks = [];
  const finish = (err, sock) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    for (const s of socks) if (s !== sock) s.destroy();
    cb(err, sock);
  };
  const wave = (left) => {
    if (settled) return;
    const batch = [];
    timer = setTimeout(() => {
      for (const s of batch) s.destroy();
      if (left > 1) wave(left - 1);
      else finish(new Error('connect timeout'));
    }, CONNECT_TIMEOUT_MS);
    for (let i = 0; i < attempts; i++) {
      const s = net.connect({ host, port });
      batch.push(s);
      socks.push(s);
      s.once('connect', () => finish(null, s));
      s.once('error', () => {});
    }
  };
  wave(waves);
}

server.on('connect', (req, client, head) => {
  bump();
  // Streamed LLM tokens arrive as many small writes; with Nagle on (Node's
  // default) each can wait for an ACK before leaving, which shows up as
  // 40-200ms stutter in the TUI on anything with real RTT.
  client.setNoDelay(true);
  const [host, port = '443'] = req.url.split(':');
  let upstream = null;
  let release = null;
  let report = () => {};
  let settled = false;
  const done = () => { if (settled) return; settled = true; release?.(); report(); };

  // Counts gaps between chunks coming back from upstream (the token stream).
  // One summary line per tunnel at close, never per chunk.
  const startTiming = () => {
    if (!TIMING) return;
    const gaps = [];
    let chunks = 0, bytes = 0, last = 0, maxGap = 0, reported = false;
    upstream.on('data', (b) => {
      const now = Date.now();
      if (last) { const g = now - last; gaps.push(g); if (g > maxGap) maxGap = g; }
      last = now; chunks++; bytes += b.length;
    });
    report = () => {
      if (reported) return;
      reported = true;
      if (!chunks) return say(`timing ${host}:${port}: no response body`);
      gaps.sort((a, b) => a - b);
      const q = (p) => gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))] : 0;
      say(`timing ${host}:${port}: chunks=${chunks} bytes=${bytes} p50=${q(0.5)}ms p95=${q(0.95)}ms max=${maxGap}ms`);
    };
  };

  connectWithRetry(host, Number(port), CONNECT_ATTEMPTS, (err, sock) => {
    if (err) {
      // Failing fast beats hanging: the client retries or reports a real error.
      say(`connect failed ${host}:${port} (${err.message})`);
      if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    if (client.destroyed) { sock.destroy(); return; }
    upstream = sock;
    upstream.setNoDelay(true);
    startTiming();
    release = held();
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
    upstream.once('error', () => { client.destroy(); done(); });
    upstream.once('close', () => { client.destroy(); done(); });
  });

  client.once('error', () => { upstream?.destroy(); done(); });
  client.once('close', () => { upstream?.destroy(); done(); });
});

function releasePidfile() {
  try { if (fs.readFileSync(PIDFILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PIDFILE); } catch {}
}

server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') { say(`relay failed: ${e.message}`); process.exit(1); }
  // Another relay may already be serving; only treat the port as usable if it
  // speaks our protocol, otherwise a foreign listener would swallow all traffic.
  const probe = http.request({ host: '127.0.0.1', port: PORT, path: '/__health', agent: false, timeout: 1500 }, (res) => {
    res.resume();
    res.on('end', () => {
      if (res.headers['x-relay'] === TOKEN) { say('port already served by another relay, exiting'); process.exit(0); }
      say(`port ${PORT} is held by a foreign program that is not the relay`);
      process.exit(1);
    });
  });
  probe.on('timeout', () => { probe.destroy(); say(`port ${PORT} is held but did not answer /__health`); process.exit(1); });
  probe.on('error', () => { say(`port ${PORT} is held but refused the health probe`); process.exit(1); });
  probe.end();
});

process.on('exit', releasePidfile);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
process.on('uncaughtException', (e) => console.error(`relay exception: ${e.stack}`));

fs.writeFileSync(PIDFILE, String(process.pid));
server.listen(PORT, '127.0.0.1', () => say(`relay listening on 127.0.0.1:${PORT}`));

// Exitting here saves ~29MB of a 981MB budget; never mid-tunnel, or a long LLM
// stream would be cut off.
setInterval(() => {
  const idleFor = Date.now() - lastActivity;
  if (DEBUG) say('tick busy=' + busy + ' idleFor=' + idleFor + 'ms');
  if (busy === 0 && idleFor > IDLE_MS) {
    say('relay idle, exiting');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  }
}, 15000).unref();
