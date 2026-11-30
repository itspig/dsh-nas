'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { canTransform, decompress, compress } = require('./compression');
const { scanOnce, ensureToken } = require('./upstream-token');

const DSH_HOST = process.env.DSH_HOST || '127.0.0.1';
const DSH_PORT = Number(process.env.DSH_PORT || '3079');
const PROXY_HOST = process.env.PROXY_HOST || '127.0.0.1';
const PROXY_PORT = Number(process.env.PROXY_PORT || '3080');
const PROXY_USERNAME = process.env.PROXY_USERNAME || '';
const PROXY_PASSWORD = process.env.PROXY_PASSWORD || '';
const TARGET_AUTHORITY = `${DSH_HOST}:${DSH_PORT}`;
const TARGET_ORIGIN = `http://${TARGET_AUTHORITY}`;
const MAX_TRANSFORM_BYTES = 8 * 1024 * 1024;

const STRIPPED_PROXY_HEADERS = new Set([
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'forwarded',
  'true-client-ip',
  'via',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
  'x-real-ip',
]);

const RANDOM_UUID_POLYFILL = `<script>(function(){try{if(typeof crypto!=="undefined"&&typeof crypto.randomUUID!=="function"&&typeof crypto.getRandomValues==="function"){crypto.randomUUID=function(){var b=new Uint8Array(16);crypto.getRandomValues(b);b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;var h=[];for(var i=0;i<16;i++){h.push((b[i]+256).toString(16).slice(1));}return h[0]+h[1]+h[2]+h[3]+"-"+h[4]+h[5]+"-"+h[6]+h[7]+"-"+h[8]+h[9]+"-"+h[10]+h[11]+h[12]+h[13]+h[14]+h[15];};}}catch(_){}})();</script>`;

/**
 * Constant-time string comparison for Basic Auth credentials.
 * @param {string} actual
 * @param {string} expected
 * @returns {boolean}
 */
function safeEqual(actual, expected) {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Enforce optional Basic Auth when both PROXY_USERNAME and PROXY_PASSWORD are set.
 * @param {http.IncomingMessage} req
 * @returns {boolean}
 */
function checkBasicAuth(req) {
  if (!PROXY_USERNAME || !PROXY_PASSWORD) return true;
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Basic ')) return false;
  const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon === -1) return false;
  return safeEqual(decoded.slice(0, colon), PROXY_USERNAME)
    && safeEqual(decoded.slice(colon + 1), PROXY_PASSWORD);
}

/**
 * Strip forwarding headers and align Host/Origin/Referer with upstream loopback.
 * @param {http.IncomingHttpHeaders} incoming
 * @param {{ dropCookie?: boolean }} [options]
 * @returns {http.OutgoingHttpHeaders}
 */
function sanitizeLoopback(incoming, options = {}) {
  const out = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    const key = rawKey.toLowerCase();
    if (STRIPPED_PROXY_HEADERS.has(key)) continue;
    if (options.dropCookie && key === 'cookie') continue;
    out[key] = value;
  }
  out.host = TARGET_AUTHORITY;
  if (out.origin !== undefined) {
    out.origin = TARGET_ORIGIN;
  }
  if (typeof out.referer === 'string') {
    try {
      const ref = new URL(out.referer);
      out.referer = `${TARGET_ORIGIN}${ref.pathname}${ref.search}`;
    } catch {
      delete out.referer;
    }
  }
  return out;
}

/**
 * Filter hop-by-hop headers when copying upstream response headers.
 * @param {http.IncomingHttpHeaders} headers
 * @param {number | undefined} newContentLength
 * @returns {http.OutgoingHttpHeaders}
 */
function cloneResponseHeaders(headers, newContentLength) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'keep-alive') continue;
    out[key] = value;
  }
  if (newContentLength !== undefined) {
    out['content-length'] = String(newContentLength);
  }
  return out;
}

/**
 * Issue a single upstream HTTP request and yield the IncomingMessage.
 * @param {{ method: string, path: string, headers: http.OutgoingHttpHeaders }} opts
 * @param {http.IncomingMessage | null} bodyStream
 * @returns {Promise<http.IncomingMessage>}
 */
function requestUpstream(opts, bodyStream) {
  return new Promise((resolve, reject) => {
    const upReq = http.request({
      hostname: DSH_HOST,
      port: DSH_PORT,
      method: opts.method,
      path: opts.path,
      headers: opts.headers,
    }, resolve);
    upReq.on('error', reject);
    if (bodyStream) {
      bodyStream.pipe(upReq);
    } else {
      upReq.end();
    }
  });
}

/**
 * Collect an IncomingMessage body up to limitBytes.
 * @param {http.IncomingMessage} msg
 * @param {number} limitBytes
 * @returns {Promise<Buffer>}
 */
function readBodyBuffer(msg, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    msg.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        msg.destroy();
        reject(new Error('Response exceeds transform limit'));
        return;
      }
      chunks.push(chunk);
    });
    msg.on('end', () => resolve(Buffer.concat(chunks)));
    msg.on('error', reject);
  });
}

/**
 * Rewrite client JS assets so remote HTTPS sessions retain loopback settings actions.
 * @param {string} text
 * @returns {{ text: string, changed: boolean }}
 */
function rewriteClientJs(text) {
  const needle = 'isLoopbackHostname(pageLocation.hostname)';
  if (!text.includes(needle)) return { text, changed: false };
  return { text: text.replaceAll(needle, 'true'), changed: true };
}

/**
 * Inject crypto.randomUUID polyfill in index HTML head when absent.
 * @param {string} html
 * @returns {{ html: string, changed: boolean }}
 */
function rewriteIndexHtml(html) {
  if (html.includes('crypto.randomUUID=function()')) {
    return { html, changed: false };
  }
  const headIdx = html.indexOf('<head>');
  if (headIdx !== -1) {
    const pos = headIdx + '<head>'.length;
    return { html: html.slice(0, pos) + RANDOM_UUID_POLYFILL + html.slice(pos), changed: true };
  }
  const bodyIdx = html.indexOf('</head>');
  if (bodyIdx !== -1) {
    return { html: html.slice(0, bodyIdx) + RANDOM_UUID_POLYFILL + html.slice(bodyIdx), changed: true };
  }
  return { html, changed: false };
}

/**
 * Send a transformed text response, preserving upstream Content-Encoding when possible.
 * @param {http.ServerResponse} res
 * @param {http.IncomingMessage} upRes
 * @param {Buffer} rawBuf
 * @param {(text: string) => { text: string, changed: boolean }} transformFn
 */
function sendTransformed(res, upRes, rawBuf, transformFn) {
  const encoding = upRes.headers['content-encoding'];
  if (!canTransform(encoding)) {
    res.writeHead(upRes.statusCode || 200, cloneResponseHeaders(upRes.headers, rawBuf.length));
    res.end(rawBuf);
    return;
  }

  let plainBuf;
  try {
    plainBuf = decompress(rawBuf, encoding);
  } catch {
    res.writeHead(upRes.statusCode || 200, cloneResponseHeaders(upRes.headers, rawBuf.length));
    res.end(rawBuf);
    return;
  }

  const { text, changed } = transformFn(plainBuf.toString('utf8'));
  if (!changed) {
    res.writeHead(upRes.statusCode || 200, cloneResponseHeaders(upRes.headers, rawBuf.length));
    res.end(rawBuf);
    return;
  }

  const encoded = compress(Buffer.from(text, 'utf8'), encoding);
  res.writeHead(upRes.statusCode || 200, cloneResponseHeaders(upRes.headers, encoded.length));
  res.end(encoded);
}

/**
 * Serve root index requests with automatic 401 -> launch-token exchange.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function serveIndex(req, res) {
  const url = new URL(req.url || '/', TARGET_ORIGIN);
  const hasTokenParam = url.searchParams.has('token');
  const headers = sanitizeLoopback(req.headers);

  let upRes = await requestUpstream({
    method: req.method || 'GET',
    path: req.url || '/',
    headers,
  }, null);

  if (upRes.statusCode === 401 && !hasTokenParam && (req.method === 'GET' || req.method === 'HEAD')) {
    upRes.resume();
    const token = ensureToken({ forceRefresh: true });
    if (token) {
      const authHeaders = sanitizeLoopback(req.headers, { dropCookie: true });
      delete authHeaders['accept-encoding'];
      const authUrl = new URL(req.url || '/', TARGET_ORIGIN);
      authUrl.searchParams.set('token', token);
      upRes = await requestUpstream({
        method: 'GET',
        path: `${authUrl.pathname}${authUrl.search}`,
        headers: authHeaders,
      }, null);
    }
  }

  const contentType = String(upRes.headers['content-type'] || '').toLowerCase();
  if (upRes.statusCode === 200 && req.method === 'GET' && contentType.includes('text/html')) {
    const rawBuf = await readBodyBuffer(upRes, MAX_TRANSFORM_BYTES);
    sendTransformed(res, upRes, rawBuf, (html) => {
      const out = rewriteIndexHtml(html);
      return { text: out.html, changed: out.changed };
    });
    return;
  }

  res.writeHead(upRes.statusCode || 502, upRes.headers);
  upRes.pipe(res);
}

/**
 * Handle regular HTTP requests.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function handleHttpRequest(req, res) {
  if (!checkBasicAuth(req)) {
    res.writeHead(401, {
      'www-authenticate': 'Basic realm="DSH Proxy"',
      'content-type': 'text/plain; charset=utf-8',
    });
    res.end('Unauthorized\n');
    return;
  }

  const rawUrl = req.url || '/';
  const reqUrl = new URL(rawUrl, TARGET_ORIGIN);
  const isComboAsset = rawUrl.startsWith('/??');
  if (reqUrl.pathname === '/' && !isComboAsset && (req.method === 'GET' || req.method === 'HEAD')) {
    await serveIndex(req, res);
    return;
  }

  const headers = sanitizeLoopback(req.headers);
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const upRes = await requestUpstream({
    method: req.method || 'GET',
    path: req.url || '/',
    headers,
  }, hasBody ? req : null);

  const contentType = String(upRes.headers['content-type'] || '').toLowerCase();
  const maybeJsShim = req.method === 'GET'
    && upRes.statusCode === 200
    && contentType.includes('javascript')
    && (reqUrl.href.includes('client') || reqUrl.href.includes('connection') || reqUrl.href.includes('modules'));

  if (maybeJsShim) {
    try {
      const rawBuf = await readBodyBuffer(upRes, MAX_TRANSFORM_BYTES);
      sendTransformed(res, upRes, rawBuf, rewriteClientJs);
      return;
    } catch {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Upstream JS transform error\n');
      }
      return;
    }
  }

  res.writeHead(upRes.statusCode || 502, upRes.headers);
  upRes.pipe(res);
}

/**
 * Tunnel WebSocket upgrade connections to upstream dsh-web with loopback headers.
 * @param {http.IncomingMessage} req
 * @param {net.Socket} clientSocket
 * @param {Buffer} head
 */
function handleUpgrade(req, clientSocket, head) {
  if (!checkBasicAuth(req)) {
    clientSocket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="DSH Proxy"\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  const upstreamSocket = net.connect(DSH_PORT, DSH_HOST);
  const cleanup = () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  };

  upstreamSocket.on('error', cleanup);
  clientSocket.on('error', cleanup);

  upstreamSocket.on('connect', () => {
    const sanitized = sanitizeLoopback(req.headers);
    const headerLines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion || '1.1'}`];
    for (const [key, val] of Object.entries(sanitized)) {
      if (val === undefined) continue;
      if (Array.isArray(val)) {
        for (const item of val) headerLines.push(`${key}: ${item}`);
      } else {
        headerLines.push(`${key}: ${val}`);
      }
    }
    upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    if (head && head.length > 0) {
      upstreamSocket.write(head);
    }
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
  });
}

scanOnce();

const server = http.createServer((req, res) => {
  handleHttpRequest(req, res).catch((err) => {
    console.error('[dsh-proxy] request error:', err && err.message ? err.message : err);
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad Gateway\n');
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
});

server.on('upgrade', handleUpgrade);

server.listen(PROXY_PORT, PROXY_HOST, () => {
  console.log(`[dsh-proxy] listening on http://${PROXY_HOST}:${PROXY_PORT} -> ${TARGET_ORIGIN}`);
});
