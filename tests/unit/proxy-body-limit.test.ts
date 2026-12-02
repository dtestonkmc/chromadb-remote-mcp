/**
 * Spec for the ChromaDB reverse-proxy body limit.
 *
 * These tests fail while the proxy forwards unlimited non-JSON bodies and
 * while the request timer is only an inactivity timeout. They pass once
 * every proxied request is rejected at MAX_PROXIED_BODY_BYTES and once
 * REQUEST_TIMEOUT is a total-duration deadline.
 *
 * MAX_PROXIED_BODY_BYTES matches body-parser's default JSON limit ("100kb"),
 * which express.json() already applies. The proxy must not accept a larger
 * body of any other content type, and the upstream must not receive the excess.
 */
import {afterAll, beforeAll, describe, expect, it, jest} from "@jest/globals";
import type {Express} from "express";
import http from "node:http";
import type {AddressInfo} from "node:net";

/** body-parser default: bytes.parse("100kb") === 100 * 1024. */
export const MAX_PROXIED_BODY_BYTES = 100 * 1024;

const REQUEST_TIMEOUT_MS = 400;
const OVERSIZED_BODY_BYTES = MAX_PROXIED_BODY_BYTES + 64 * 1024;
const PLACEHOLDER_GATEWAY_TOKEN = "placeholder-gateway-token";

const TENANT_DB = "/api/v2/tenants/default_tenant/databases/default_database";
const COLLECTION = `${TENANT_DB}/collections/col-1`;

interface UpstreamCapture {
  opened: boolean;
  bytes: number;
}

/**
 * Stand-in for Chroma's FastAPI handlers, which do `await request.body()`
 * and then `orjson.loads` on the joined bytes with no size check
 * (Starlette Request.body appends every chunk and joins them).
 */
function startBufferingUpstream(): Promise<{
  server: http.Server;
  port: number;
  latest: () => UpstreamCapture;
  reset: () => void;
}> {
  let capture: UpstreamCapture = {opened: false, bytes: 0};

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    capture = {opened: true, bytes: 0};
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      const joined = Buffer.concat(chunks);
      capture = {opened: true, bytes: joined.length};
    });
    req.on("end", () => {
      const joined = Buffer.concat(chunks);
      capture = {opened: true, bytes: joined.length};
      res.writeHead(201, {"content-type": "application/json"});
      res.end('{"ok":true}');
    });
    req.on("aborted", () => {
      capture = {opened: true, bytes: capture.bytes};
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const {port} = server.address() as AddressInfo;
      resolve({
        server,
        port,
        latest: () => capture,
        reset: () => {
          capture = {opened: false, bytes: 0};
        },
      });
    });
  });
}

async function loadApp(): Promise<Express> {
  let loaded: Express | undefined;
  await jest.isolateModulesAsync(async () => {
    const mod = await import("../../src/index.js");
    loaded = mod.app;
  });
  if (!loaded) {
    throw new Error("failed to load express app");
  }
  return loaded;
}

function listen(app: Express): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function serverPort(server: http.Server): number {
  return (server.address() as AddressInfo).port;
}

interface SendResult {
  status: number | null;
  errorCode: string | null;
  elapsedMs: number;
}

function sendRequest(options: {
  port: number;
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: Buffer;
  /** When set, write the body in slices with this delay between them. */
  dripIntervalMs?: number;
  dripSliceBytes?: number;
  /** Stop dripping after this long even if the server never responds. */
  giveUpAfterMs?: number;
}): Promise<SendResult> {
  const {port, method, path, body, dripIntervalMs, dripSliceBytes, giveUpAfterMs} = options;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.headers)) {
    if (value !== undefined) {
      headers[key] = value;
    }
  }

  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const finish = (status: number | null, errorCode: string | null) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({status, errorCode, elapsedMs: Date.now() - started});
    };

    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers,
      },
      (res) => {
        res.resume();
        res.on("end", () => finish(res.statusCode ?? null, null));
        res.on("error", (err: NodeJS.ErrnoException) => finish(res.statusCode ?? null, err.code ?? err.message));
      },
    );
    req.on("error", (err: NodeJS.ErrnoException) => finish(null, err.code ?? err.message));

    if (!dripIntervalMs) {
      req.end(body);
      return;
    }

    const sliceSize = dripSliceBytes ?? 1024;
    let offset = 0;
    const timer = setInterval(() => {
      if (settled || Date.now() - started >= (giveUpAfterMs ?? 1600)) {
        clearInterval(timer);
        if (!settled) {
          req.end();
        }
        return;
      }
      if (offset >= body.length) {
        clearInterval(timer);
        req.end();
        return;
      }
      const slice = body.subarray(offset, offset + sliceSize);
      offset += slice.length;
      const canContinue = req.write(slice);
      if (!canContinue) {
        req.once("drain", () => undefined);
      }
    }, dripIntervalMs);
  });
}

function expectRejectedBeforeUpstreamBuffered(result: SendResult, upstream: UpstreamCapture): void {
  expect(upstream.bytes).toBeLessThanOrEqual(MAX_PROXIED_BODY_BYTES);
  const rejected =
    result.status === 413 ||
    result.status === 408 ||
    result.errorCode === "ECONNRESET" ||
    result.errorCode === "EPIPE";
  expect({status: result.status, errorCode: result.errorCode, rejected}).toEqual({
    status: result.status,
    errorCode: result.errorCode,
    rejected: true,
  });
}

describe("proxied request body limits", () => {
  let upstream: Awaited<ReturnType<typeof startBufferingUpstream>>;
  let openServer: http.Server;
  let openPort: number;
  let gatedServer: http.Server;
  let gatedPort: number;

  beforeAll(async () => {
    upstream = await startBufferingUpstream();
    process.env.CHROMA_HOST = "127.0.0.1";
    process.env.CHROMA_PORT = String(upstream.port);
    process.env.REQUEST_TIMEOUT = String(REQUEST_TIMEOUT_MS);
    delete process.env.MCP_AUTH_TOKEN;

    const openApp = await loadApp();
    openServer = await listen(openApp);
    openPort = serverPort(openServer);

    process.env.MCP_AUTH_TOKEN = PLACEHOLDER_GATEWAY_TOKEN;
    const gatedApp = await loadApp();
    gatedServer = await listen(gatedApp);
    gatedPort = serverPort(gatedServer);
    delete process.env.MCP_AUTH_TOKEN;
  }, 20000);

  afterAll(async () => {
    for (const server of [openServer, gatedServer, upstream.server]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  const oversizedRoutes: Array<[string, string, string | undefined]> = [
    ["POST", `${COLLECTION}/add`, "application/octet-stream"],
    ["POST", `${COLLECTION}/add`, "text/plain"],
    ["POST", `${COLLECTION}/add`, undefined],
    ["POST", `${COLLECTION}/update`, "application/octet-stream"],
    ["POST", `${COLLECTION}/upsert`, "text/plain"],
    ["POST", `${COLLECTION}/get`, "application/x-ndjson"],
    ["POST", `${COLLECTION}/delete`, "application/octet-stream"],
    ["POST", `${COLLECTION}/query`, "application/octet-stream"],
    ["POST", `${COLLECTION}/functions/attach`, "application/octet-stream"],
    ["POST", `${TENANT_DB}/collections`, "application/octet-stream"],
    ["POST", "/api/v1/collections/col-1/add", "application/octet-stream"],
    ["POST", "/api/v1/collections/col-1/update", "text/plain"],
    ["POST", "/api/v1/collections/col-1/upsert", "application/octet-stream"],
    ["POST", "/api/v1/collections/col-1/get", "application/octet-stream"],
    ["POST", "/api/v1/collections/col-1/delete", "application/octet-stream"],
    ["POST", "/api/v1/collections/col-1/query", "application/octet-stream"],
    ["POST", "/api/v1/collections", "application/octet-stream"],
    ["PUT", "/api/v1/collections/col-1", "application/octet-stream"],
    ["PUT", COLLECTION, "application/octet-stream"],
    ["PATCH", `${COLLECTION}/add`, "application/octet-stream"],
    ["DELETE", COLLECTION, "application/octet-stream"],
  ];

  it.each(oversizedRoutes)(
    "rejects an oversized %s %s (%s) before the upstream buffers it",
    async (method, path, contentType) => {
      upstream.reset();
      const body = Buffer.alloc(OVERSIZED_BODY_BYTES, 0x61);
      const headers: Record<string, string | undefined> = {
        "content-type": contentType,
      };
      // Omit content-length when there is no content type. Node then sends a
      // chunked body, so a check that only reads Content-Length cannot stop it.
      if (contentType !== undefined) {
        headers["content-length"] = String(body.length);
      }

      const result = await sendRequest({
        port: openPort,
        method,
        path,
        headers,
        body,
      });

      expectRejectedBeforeUpstreamBuffered(result, upstream.latest());
    },
  );

  it("still proxies a non-JSON body at or under the cap", async () => {
    upstream.reset();
    const body = Buffer.alloc(1024, 0x62);
    const result = await sendRequest({
      port: openPort,
      method: "POST",
      path: `${COLLECTION}/add`,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.length),
      },
      body,
    });

    expect(result.status).toBe(201);
    expect(upstream.latest().opened).toBe(true);
    expect(upstream.latest().bytes).toBe(body.length);
  });

  it("keeps the JSON body cap on the proxy path and does not forward the excess", async () => {
    upstream.reset();
    const body = Buffer.alloc(OVERSIZED_BODY_BYTES, 0x7b);
    const result = await sendRequest({
      port: openPort,
      method: "POST",
      path: `${COLLECTION}/add`,
      headers: {
        "content-type": "application/json",
        "content-length": String(body.length),
      },
      body,
    });

    expect(result.status).toBe(413);
    expect(upstream.latest().opened).toBe(false);
    expect(upstream.latest().bytes).toBe(0);
  });

  it("keeps the JSON body cap on the MCP route", async () => {
    upstream.reset();
    const body = Buffer.alloc(OVERSIZED_BODY_BYTES, 0x7b);
    const result = await sendRequest({
      port: openPort,
      method: "POST",
      path: "/mcp",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "content-length": String(body.length),
      },
      body,
    });

    expect(result.status).toBe(413);
    expect(upstream.latest().opened).toBe(false);
    expect(upstream.latest().bytes).toBe(0);
  });

  it("stops a steady upload once REQUEST_TIMEOUT elapses even while bytes are still arriving", async () => {
    upstream.reset();
    // 8 KiB at 256 bytes every 50ms takes about 1.6s, under the byte cap and
    // well above the 400ms inactivity gap, so only a total-duration deadline
    // can reject it. The client sends the whole body.
    const body = Buffer.alloc(8 * 1024, 0x63);
    const result = await sendRequest({
      port: openPort,
      method: "POST",
      path: `${COLLECTION}/add`,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.length),
      },
      body,
      dripIntervalMs: 50,
      dripSliceBytes: 256,
      giveUpAfterMs: 4000,
    });

    expect(result.elapsedMs).toBeLessThan(REQUEST_TIMEOUT_MS + 600);
    expect(result.status).not.toBe(201);
    const rejected =
      result.status === 408 ||
      result.status === 413 ||
      result.errorCode === "ECONNRESET" ||
      result.errorCode === "EPIPE";
    expect(rejected).toBe(true);
    expect(upstream.latest().bytes).toBeLessThan(body.length);
  });

  it("does not forward an oversized body when the gateway token is missing", async () => {
    upstream.reset();
    const body = Buffer.alloc(OVERSIZED_BODY_BYTES, 0x64);
    const result = await sendRequest({
      port: gatedPort,
      method: "POST",
      path: `${COLLECTION}/add`,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.length),
      },
      body,
    });

    expect(result.status).toBe(401);
    expect(upstream.latest().opened).toBe(false);
    expect(upstream.latest().bytes).toBe(0);
  });

  it("rejects an oversized body from a caller who presents the gateway token", async () => {
    upstream.reset();
    const body = Buffer.alloc(OVERSIZED_BODY_BYTES, 0x65);
    const result = await sendRequest({
      port: gatedPort,
      method: "POST",
      path: `${COLLECTION}/add`,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.length),
        "x-chroma-token": PLACEHOLDER_GATEWAY_TOKEN,
      },
      body,
    });

    expectRejectedBeforeUpstreamBuffered(result, upstream.latest());
  });
});
