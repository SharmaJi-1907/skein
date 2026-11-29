// Loaded with --require in a child process: every way of opening a network connection throws.
const net = require("node:net"); const tls = require("node:tls"); const dns = require("node:dns"); const http = require("node:http"); const https = require("node:https");
let attempts = 0;
const block = (what) => function () { attempts++; if (process.env.SKEIN_NET_TRACE) process.stderr.write(`NET_TRACE ${what} ${new Error().stack}\n`); throw new Error(`network blocked by test: ${what}`); };
// Local IPC (a unix socket or named pipe given as `path`, used by test tooling such as tsx) is not network; TCP is.
const isIpc = (a) => typeof a[0] === "string" && !/^\d+$/.test(a[0]) || (a[0] && typeof a[0] === "object" && typeof a[0].path === "string" && a[0].port === undefined) || (Array.isArray(a[0]) && a[0][0] && typeof a[0][0].path === "string");
const allowIpc = (orig, what) => function (...a) { return isIpc(a) ? orig.apply(this, a) : block(what).apply(this, a); };
net.Socket.prototype.connect = allowIpc(net.Socket.prototype.connect, "net.Socket.connect");
net.connect = net.createConnection = allowIpc(net.connect, "net.connect");
tls.connect = block("tls.connect");
// `server.listen(port, "127.0.0.1")` passes the literal address through dns.lookup, which answers without any query.
const lookup = dns.lookup;
dns.lookup = function (host, ...a) { return net.isIP(String(host)) ? lookup.call(this, host, ...a) : block("dns.lookup").call(this); }; dns.resolve = block("dns.resolve"); dns.promises.lookup = block("dns.promises.lookup");
http.request = http.get = block("http.request"); https.request = https.get = block("https.request");
globalThis.fetch = block("fetch");
// Also UDP, HTTP/2, WebSocket and EventSource. With SKEIN_BLOCK_CHILD=1 (bundled engine only: tsx needs esbuild's child process), spawning anything.
const dgram = require("node:dgram"); dgram.createSocket = block("dgram.createSocket");
const http2 = require("node:http2"); http2.connect = block("http2.connect");
if (globalThis.WebSocket) globalThis.WebSocket = block("WebSocket");
if (globalThis.EventSource) globalThis.EventSource = block("EventSource");
if (process.env.SKEIN_BLOCK_CHILD === "1") {
  const cp = require("node:child_process");
  for (const k of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) cp[k] = block(`child_process.${k}`);
}
process.on("exit", () => { process.stderr.write(`NET_ATTEMPTS=${attempts}\n`); });
