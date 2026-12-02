import { once } from "node:events";
import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Refusal body from the limiter in src/index.ts. */
export const RATE_LIMIT_MESSAGE = "Too many requests from this IP, please try again later.";

/** 15 minute window hardcoded next to the limiter. */
export const RATE_LIMIT_WINDOW_SECONDS = 15 * 60;

export interface ResponseSnapshot {
  status: number;
  remaining: number;
  limit: number;
  policy: string;
  body: string;
}

export interface ListeningServer {
  port: number;
  close: () => Promise<void>;
}

/**
 * Append the immediate peer the way nginx `$proxy_add_x_forwarded_for` does:
 * the incoming X-Forwarded-For value, then the peer address, comma-separated.
 * The product's documented nginx example sets that variable on purpose.
 */
export function forwardedForAppend(existing: string | string[] | undefined, peer: string): string {
  const prior = Array.isArray(existing) ? existing.join(",") : (existing ?? "");
  const trimmed = prior.trim();
  return trimmed.length > 0 ? `${trimmed}, ${peer}` : peer;
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) {
    return value[0] ?? "";
  }
  return value ?? "";
}

export function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

export async function startRecordingUpstream(): Promise<ListeningServer & { hits: () => number }> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200, {
      "content-type": "application/json",
      connection: "close",
    });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    hits: () => hits,
    close: () => closeServer(server),
  };
}

export async function listenOnLoopback(app: {
  listen: (port: number, host: string) => Server;
}): Promise<ListeningServer> {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    close: () => closeServer(server),
  };
}

/**
 * One HTTP hop that keeps the caller's X-Forwarded-For and appends the peer.
 * This is the shorter path in front of a process that trusts two hops.
 */
export async function startAppendingProxy(upstreamPort: number): Promise<ListeningServer> {
  const server = http.createServer((req, res) => {
    const peer = req.socket.remoteAddress ?? "";
    const headers = { ...req.headers };
    headers["x-forwarded-for"] = forwardedForAppend(req.headers["x-forwarded-for"], peer);
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: upstreamPort,
        method: req.method,
        path: req.url,
        agent: false,
        headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    });
    req.pipe(upstream);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    close: () => closeServer(server),
  };
}

export function sendRequest(
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<ResponseSnapshot> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method,
        path: options.path,
        agent: false,
        headers: {
          connection: "close",
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            remaining: Number(headerValue(res.headers["ratelimit-remaining"])),
            limit: Number(headerValue(res.headers["ratelimit-limit"])),
            policy: headerValue(res.headers["ratelimit-policy"]),
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

export function mcpBody(method: string, params?: Record<string, unknown>): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params,
  });
}

export function ocrCallBody(): string {
  return mcpBody("tools/call", {
    name: "chroma_add_documents_from_file",
    arguments: {
      collection_name: "docs",
      file_data: Buffer.from("not-an-image").toString("base64"),
      file_type: "png",
      document_id: "doc-1",
    },
  });
}

export function mcpHeaders(forwardedFor: string, extra?: Record<string, string>): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-forwarded-for": forwardedFor,
    ...extra,
  };
}
