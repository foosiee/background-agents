/**
 * ttyd-proxy — JWT-authenticated reverse proxy for ttyd.
 *
 * Runs as a Bun HTTP server inside the sandbox. Validates HS256 JWTs signed
 * with SANDBOX_AUTH_TOKEN before proxying requests to ttyd on localhost.
 *
 * When TTYD_PROXY_CODE_SERVER_PORT is set, it also serves code-server under
 * /code/ (prefix stripped), for providers that publish a single port (Teleport
 * Beams). code-server checks its own password there, so that route skips the
 * JWT check; the published port's own access control still applies.
 *
 * Usage: bun run /app/sandbox_runtime/ttyd_proxy/server.ts
 */

// PROXY_PORT (the externally-exposed, tunneled bind port) may be overridden by
// the control plane via the TTYD_PROXY_PORT env var; its default mirrors
// TTYD_PROXY_PORT in ../constants.py. TTYD_PORT is the fixed localhost-only
// upstream (mirrors TTYD_PORT in ../constants.py) — no env override.
function portFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

const TTYD_PORT = 7681;
const PROXY_PORT = portFromEnv("TTYD_PROXY_PORT", 7680);
const SECRET = process.env.SANDBOX_AUTH_TOKEN;
const CODE_SERVER_PREFIX = "/code";
const CODE_SERVER_PORT = process.env.TTYD_PROXY_CODE_SERVER_PORT
  ? portFromEnv("TTYD_PROXY_CODE_SERVER_PORT", 0) || undefined
  : undefined;

if (!SECRET) {
  console.error("SANDBOX_AUTH_TOKEN not set, cannot start ttyd proxy");
  process.exit(1);
}

// --- HS256 JWT verification (no dependencies) ---

function base64urlDecode(input: string): Uint8Array {
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function base64urlEncode(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function verifyJwt(token: string): Promise<boolean> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return false;

    const [header, payload, signature] = parts;

    // Verify algorithm
    const headerObj = JSON.parse(new TextDecoder().decode(base64urlDecode(header)));
    if (headerObj.alg !== "HS256") return false;

    // Verify signature
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const sigBytes = base64urlDecode(signature);
    const data = new TextEncoder().encode(`${header}.${payload}`);
    const valid = await crypto.subtle.verify("HMAC", key, sigBytes, data);
    if (!valid) return false;

    // Check expiry
    const payloadObj = JSON.parse(new TextDecoder().decode(base64urlDecode(payload)));
    if (payloadObj.exp && payloadObj.exp < Math.floor(Date.now() / 1000)) return false;

    return true;
  } catch {
    return false;
  }
}

// --- code-server route ---

// Hop-by-hop headers and ones the upstream must not see. Bun's fetch sets its
// own accept-encoding and decodes the response (see proxyCodeServer).
const CODE_SERVER_DROPPED_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "accept-encoding",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
]);

/** The upstream path for a /code request, or null when it is not one. */
function codeServerPath(pathname: string): string | null {
  if (pathname === CODE_SERVER_PREFIX) return "/";
  if (pathname.startsWith(`${CODE_SERVER_PREFIX}/`)) {
    return pathname.slice(CODE_SERVER_PREFIX.length);
  }
  return null;
}

/** Request headers for code-server: the browser's, minus hop-by-hop ones. */
function codeServerHeaders(req: Request): Headers {
  const headers = new Headers();
  req.headers.forEach((value, key) => {
    if (!CODE_SERVER_DROPPED_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  });
  // code-server compares a WebSocket's Origin with the forwarded host.
  if (!headers.has("x-forwarded-host")) {
    const host = req.headers.get("host");
    if (host) headers.set("x-forwarded-host", host);
  }
  return headers;
}

async function proxyCodeServer(req: Request, url: URL, path: string): Promise<Response> {
  // Without the trailing slash, code-server's relative links would resolve
  // above the prefix.
  if (url.pathname === CODE_SERVER_PREFIX) {
    return new Response(null, {
      status: 308,
      headers: { Location: `${CODE_SERVER_PREFIX}/${url.search}` },
    });
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const upstream = await fetch(`http://127.0.0.1:${CODE_SERVER_PORT}${path}${url.search}`, {
    method: req.method,
    headers: codeServerHeaders(req),
    body: hasBody ? req.body : undefined,
    redirect: "manual",
  });
  // Bun's fetch asks for compression itself and decompresses the body, but
  // keeps the upstream's Content-Encoding and Content-Length; passing those on
  // makes browsers reject the plain body ("Content Encoding Error").
  const headers = new Headers(upstream.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return new Response(upstream.body, { status: upstream.status, headers });
}

// --- WebSocket proxy state ---

interface SocketData {
  /** Set for a code-server WebSocket; absent for ttyd's. */
  codeServer?: { url: string; headers: Record<string, string>; protocols: string[] };
}

const upstreamSockets = new WeakMap<object, WebSocket>();
const pendingMessages = new WeakMap<object, (string | ArrayBuffer)[]>();

// --- Server ---

Bun.serve({
  port: PROXY_PORT,
  hostname: "0.0.0.0",

  async fetch(req, server) {
    const url = new URL(req.url);
    const token = url.searchParams.get("token");

    const codePath = CODE_SERVER_PORT ? codeServerPath(url.pathname) : null;
    if (codePath !== null) {
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((protocol) => protocol.trim())
          .filter(Boolean);
        const data: SocketData = {
          codeServer: {
            url: `ws://127.0.0.1:${CODE_SERVER_PORT}${codePath}${url.search}`,
            headers: Object.fromEntries(codeServerHeaders(req)),
            protocols,
          },
        };
        const upgraded = server.upgrade(req, {
          data,
          headers: protocols[0] ? { "Sec-WebSocket-Protocol": protocols[0] } : undefined,
        });
        return upgraded ? undefined : new Response("Upgrade failed", { status: 500 });
      }
      return proxyCodeServer(req, url, codePath);
    }

    // WebSocket upgrade — requires valid JWT
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (!token || !(await verifyJwt(token))) {
        return new Response("Unauthorized", { status: 401 });
      }
      const upgraded = server.upgrade(req, { data: {} satisfies SocketData });
      return upgraded ? undefined : new Response("Upgrade failed", { status: 500 });
    }

    // HTML page (/) — requires valid JWT, injects WebSocket auth
    if (url.pathname === "/") {
      if (!token || !(await verifyJwt(token))) {
        return new Response("Unauthorized", { status: 401 });
      }

      const resp = await fetch(`http://127.0.0.1:${TTYD_PORT}/`);
      let html = await resp.text();

      // Inject script that patches WebSocket constructor to include the JWT
      // in the query string of all WebSocket connections made by ttyd's xterm.js
      const wsAuthScript = `<script>(function(){
        var _WS=WebSocket;
        window.WebSocket=function(u,p){
          var url=new URL(u,window.location.origin);
          url.searchParams.set("token",${JSON.stringify(token)});
          return new _WS(url.toString(),p);
        };
        window.WebSocket.prototype=_WS.prototype;
        window.WebSocket.CONNECTING=0;
        window.WebSocket.OPEN=1;
        window.WebSocket.CLOSING=2;
        window.WebSocket.CLOSED=3;
      })();</script>`;

      html = html.replace("<head>", `<head>${wsAuthScript}`);
      return new Response(html, {
        headers: { "Content-Type": resp.headers.get("Content-Type") || "text/html" },
      });
    }

    // All other requests (CSS, JS, favicons) — proxy without auth
    // Use a minimal header allowlist to avoid forwarding cookies, auth headers,
    // and the original Host header to the localhost ttyd instance
    const target = `http://127.0.0.1:${TTYD_PORT}${url.pathname}${url.search}`;
    const proxyHeaders = new Headers();
    for (const key of ["accept", "accept-encoding", "accept-language", "if-none-match"]) {
      const val = req.headers.get(key);
      if (val) proxyHeaders.set(key, val);
    }
    return fetch(target, { method: req.method, headers: proxyHeaders });
  },

  websocket: {
    open(ws) {
      const codeServer = (ws.data as SocketData | undefined)?.codeServer;
      // ttyd's WebSocket on localhost must request the "tty" subprotocol so
      // libwebsockets routes to the terminal handler. code-server's gets the
      // browser's headers (its session cookie, Origin) and subprotocols.
      const upstream = codeServer
        ? new WebSocket(codeServer.url, {
            headers: codeServer.headers,
            protocols: codeServer.protocols,
          } as unknown as string[])
        : new WebSocket(`ws://127.0.0.1:${TTYD_PORT}/ws`, ["tty"]);
      upstreamSockets.set(ws, upstream);
      pendingMessages.set(ws, []);

      upstream.binaryType = "arraybuffer";
      upstream.onopen = () => {
        const pending = pendingMessages.get(ws) || [];
        for (const msg of pending) upstream.send(msg);
        pendingMessages.delete(ws);
      };
      upstream.onmessage = (event) => ws.send(event.data);
      upstream.onclose = () => ws.close();
      upstream.onerror = () => ws.close();
    },
    message(ws, message) {
      const upstream = upstreamSockets.get(ws);
      if (upstream?.readyState === WebSocket.OPEN) {
        upstream.send(message);
      } else if (upstream?.readyState === WebSocket.CONNECTING) {
        pendingMessages.get(ws)?.push(message);
      }
    },
    close(ws) {
      const upstream = upstreamSockets.get(ws);
      upstream?.close();
      upstreamSockets.delete(ws);
      pendingMessages.delete(ws);
    },
  },
});

console.log(
  `ttyd-proxy listening on port ${PROXY_PORT}` +
    (CODE_SERVER_PORT ? `, code-server at ${CODE_SERVER_PREFIX}/ -> ${CODE_SERVER_PORT}` : "")
);
