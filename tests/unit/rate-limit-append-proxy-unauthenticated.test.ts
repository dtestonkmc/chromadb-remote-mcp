import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import {
  RATE_LIMIT_MESSAGE,
  RATE_LIMIT_WINDOW_SECONDS,
  listenOnLoopback,
  mcpBody,
  mcpHeaders,
  ocrCallBody,
  sendRequest,
  startAppendingProxy,
  startRecordingUpstream,
  type ListeningServer,
  type ResponseSnapshot,
} from "./rate-limit-harness.js";

const LIMIT = 2;
const previousEnv = {
  RATE_LIMIT_MAX: process.env.RATE_LIMIT_MAX,
  CHROMA_HOST: process.env.CHROMA_HOST,
  CHROMA_PORT: process.env.CHROMA_PORT,
  MCP_AUTH_TOKEN: process.env.MCP_AUTH_TOKEN,
  LOG_LEVEL: process.env.LOG_LEVEL,
};

process.env.NODE_ENV = "test";
process.env.RATE_LIMIT_MAX = String(LIMIT);
process.env.LOG_LEVEL = "error";
delete process.env.MCP_AUTH_TOKEN;

describe("rate limit behind one appending proxy with no gateway token", () => {
  let upstream: ListeningServer & { hits: () => number };
  let gateway: ListeningServer;
  let proxy: ListeningServer;

  beforeAll(async () => {
    upstream = await startRecordingUpstream();
    process.env.CHROMA_HOST = "127.0.0.1";
    process.env.CHROMA_PORT = String(upstream.port);
    const loaded = await import("../../src/index.js");
    loaded.initChromaClient();
    gateway = await listenOnLoopback(loaded.app);
    proxy = await startAppendingProxy(gateway.port);
  });

  afterAll(async () => {
    await proxy?.close();
    await gateway?.close();
    await upstream?.close();
    restoreEnv();
  });

  it("does not give each client-supplied X-Forwarded-For its own quota", async () => {
    const responses: ResponseSnapshot[] = [];
    const spoofed = ["203.0.113.21", "203.0.113.22", "203.0.113.23", "203.0.113.24"];

    responses.push(
      await sendRequest(proxy.port, {
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders(spoofed[0] ?? ""),
        body: ocrCallBody(),
      }),
    );
    responses.push(
      await sendRequest(proxy.port, {
        method: "GET",
        path: "/api/v2/heartbeat",
        headers: { "x-forwarded-for": spoofed[1] ?? "" },
      }),
    );
    responses.push(
      await sendRequest(proxy.port, {
        method: "GET",
        path: "/api/v2/heartbeat",
        headers: { "x-forwarded-for": spoofed[2] ?? "" },
      }),
    );
    responses.push(
      await sendRequest(proxy.port, {
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders(spoofed[3] ?? ""),
        body: mcpBody("tools/list"),
      }),
    );

    expect(responses[0]?.status).toBe(200);
    expect(responses[0]?.body).toContain("Image OCR failed");
    expect(responses.map((response) => response.remaining)).toEqual([1, 0, 0, 0]);
    expect(responses.map((response) => response.limit)).toEqual([LIMIT, LIMIT, LIMIT, LIMIT]);
    expect(responses.every((response) => response.policy === `${LIMIT};w=${RATE_LIMIT_WINDOW_SECONDS}`)).toBe(
      true,
    );
    expect(responses[1]?.status).toBe(200);
    expect(responses[1]?.body).toContain('"ok":true');
    expect(responses[2]?.status).toBe(429);
    expect(responses[2]?.body).toBe(RATE_LIMIT_MESSAGE);
    expect(responses[3]?.status).toBe(429);
    expect(responses[3]?.body).toBe(RATE_LIMIT_MESSAGE);
    expect(upstream.hits()).toBe(1);
  });
});

function restoreEnv(): void {
  assignEnv("RATE_LIMIT_MAX", previousEnv.RATE_LIMIT_MAX);
  assignEnv("CHROMA_HOST", previousEnv.CHROMA_HOST);
  assignEnv("CHROMA_PORT", previousEnv.CHROMA_PORT);
  assignEnv("MCP_AUTH_TOKEN", previousEnv.MCP_AUTH_TOKEN);
  assignEnv("LOG_LEVEL", previousEnv.LOG_LEVEL);
}

function assignEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}
