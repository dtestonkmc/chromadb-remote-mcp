import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import {
  RATE_LIMIT_MESSAGE,
  RATE_LIMIT_WINDOW_SECONDS,
  listenOnLoopback,
  mcpBody,
  mcpHeaders,
  ocrCallBody,
  sendRequest,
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

describe("rate limit on a direct connection with no gateway token", () => {
  let upstream: ListeningServer & { hits: () => number };
  let gateway: ListeningServer;

  beforeAll(async () => {
    upstream = await startRecordingUpstream();
    process.env.CHROMA_HOST = "127.0.0.1";
    process.env.CHROMA_PORT = String(upstream.port);
    const loaded = await import("../../src/index.js");
    loaded.initChromaClient();
    gateway = await listenOnLoopback(loaded.app);
  });

  afterAll(async () => {
    await gateway?.close();
    await upstream?.close();
    restoreEnv();
  });

  it("keeps proxy, MCP, and OCR calls on one quota when X-Forwarded-For changes", async () => {
    const responses: ResponseSnapshot[] = [];

    responses.push(
      await sendRequest(gateway.port, {
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders("203.0.113.11"),
        body: ocrCallBody(),
      }),
    );
    responses.push(
      await sendRequest(gateway.port, {
        method: "GET",
        path: "/api/v2/heartbeat",
        headers: { "x-forwarded-for": "203.0.113.12" },
      }),
    );
    responses.push(
      await sendRequest(gateway.port, {
        method: "GET",
        path: "/api/v2/heartbeat",
        headers: { "x-forwarded-for": "203.0.113.13" },
      }),
    );
    responses.push(
      await sendRequest(gateway.port, {
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders("203.0.113.14"),
        body: mcpBody("tools/list"),
      }),
    );

    expect(responses[0]?.status).toBe(200);
    expect(responses[0]?.body).toContain("Image OCR failed");
    expect(responses.map((response) => response.remaining)).toEqual([1, 0, 0, 0]);
    expect(responses.map((response) => response.limit)).toEqual([LIMIT, LIMIT, LIMIT, LIMIT]);
    expect(responses.map((response) => response.policy)).toEqual([
      `${LIMIT};w=${RATE_LIMIT_WINDOW_SECONDS}`,
      `${LIMIT};w=${RATE_LIMIT_WINDOW_SECONDS}`,
      `${LIMIT};w=${RATE_LIMIT_WINDOW_SECONDS}`,
      `${LIMIT};w=${RATE_LIMIT_WINDOW_SECONDS}`,
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 429, 429]);
    expect(responses[2]?.body).toBe(RATE_LIMIT_MESSAGE);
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
