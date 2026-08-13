#!/usr/bin/env node
/**
 * Development relay for the ChatGPT subscription provider.
 *
 * Why this exists: chatgpt.com sits behind bot protection that fingerprints the TLS handshake,
 * and workerd's handshake is refused (403, an HTML block page) while Node's is accepted. That is
 * not something a Worker can fix -- `fetch()` exposes no TLS surface, and raw TCP sockets, which
 * could carry a custom TLS client, are blocked to Cloudflare IP ranges, which is exactly where
 * chatgpt.com resolves. See plans/codex-subscription-provider.md.
 *
 * So the request has to leave from something that isn't workerd. This relay is that something:
 * a dumb pass-through that forwards the request verbatim and streams the response back. It knows
 * nothing about models or prompts -- pi still builds every request and parses every stream inside
 * the Worker; only the socket moves.
 *
 * Usage:
 *   node scripts/codex-relay.mjs                  # listens on 127.0.0.1:8788
 *   CODEX_BASE_URL=http://127.0.0.1:8788 pnpm run-local
 *
 * DEVELOPMENT ONLY. It binds to loopback and forwards whatever Authorization header it is given,
 * so anything that can reach the port can spend your ChatGPT quota. Do not expose it.
 */

import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const UPSTREAM = "https://chatgpt.com/backend-api";
const PORT = Number(process.env.CODEX_RELAY_PORT || 8788);
const HOST = "127.0.0.1";

// Hop-by-hop headers plus the ones the upstream must set itself.
const STRIP = new Set([
  "host", "connection", "keep-alive", "transfer-encoding", "upgrade",
  "proxy-authorization", "proxy-connection", "te", "trailer",
  "content-length", "accept-encoding",
  // The reason this relay works at all. workerd stamps every outbound subrequest with
  // `cf-worker` naming the originating Worker, and Cloudflare-protected origins can block on
  // it -- chatgpt.com does, with a 403 HTML page. Measured: identical request through this
  // relay returns 401 without the header and 403 with it. Everything else here is plumbing;
  // this line is the fix.
  "cf-worker",
]);

const server = createServer(async (req, res) => {
  const started = Date.now();
  const target = `${UPSTREAM}${req.url}`;

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (STRIP.has(name.toLowerCase()) || value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }

  if (process.env.CODEX_RELAY_DEBUG) {
    console.log(`--- inbound headers ---\n${
      [...headers].map(([k, v]) => `  ${k}: ${v.slice(0, 80)}`).join("\n")}`);
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";

  // Cancel the upstream request if the client hangs up mid-stream, rather than holding the
  // connection (and the model's response) open for nobody.
  const abort = new AbortController();
  req.on("aborted", () => abort.abort());

  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      // `duplex: "half"` is required by undici whenever the body is a stream.
      ...(hasBody ? { body: Readable.toWeb(req), duplex: "half" } : {}),
      redirect: "manual",
      signal: abort.signal,
    });

    res.statusCode = upstream.status;
    for (const [name, value] of upstream.headers) {
      // Let Node frame the response; copying these would conflict with the stream.
      if (name === "content-encoding" || name === "content-length" ||
          name === "transfer-encoding" || name === "connection") continue;
      res.setHeader(name, value);
    }

    console.log(`${req.method} ${req.url.split("?")[0]} -> ${upstream.status} (${
      Date.now() - started}ms)`);

    if (upstream.body) {
      // Stream rather than buffer: inference responses are SSE and must arrive incrementally.
      // `pipeline` propagates backpressure, so a slow client cannot make this process accumulate
      // the whole response in memory, and it destroys both ends if either side fails.
      await pipeline(Readable.fromWeb(upstream.body), res);
    } else {
      res.end();
    }
  } catch (error) {
    // The client hanging up is normal (a cancelled turn), not a failure worth reporting.
    if (abort.signal.aborted) return;
    console.error(`${req.method} ${req.url} -> relay error: ${error}`);
    // Headers are already sent once streaming has begun, so the only honest thing left is to
    // drop the connection -- a half-written SSE stream cannot become a JSON error.
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.statusCode = 502;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: { message: `codex relay failed: ${error}` } }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`codex relay: http://${HOST}:${PORT} -> ${UPSTREAM}`);
  console.log(`start the app with: CODEX_BASE_URL=http://${HOST}:${PORT} pnpm run-local`);
});
