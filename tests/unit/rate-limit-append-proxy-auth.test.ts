import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import {
  RATE_LIMIT_MESSAGE,
  RATE_LIMIT_WINDOW_SECONDS,
  listenOnLoopback,
  mcpHeaders,
  sendRequest,
  startAppendingProxy,
  type ListeningServer,
  type ResponseSnapshot,
} from "./rate-limit-harness.js";

const LIMIT = 2;
const PLACEHOLDER_TOKEN = "placeholder-token-not-a-secret";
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
process.env.CHROMA_HOST = "127.0.0.1";
process.env.CHROMA_PORT = "9";
process.env.MCP_AUTH_TOKEN = PLACEHOLDER_TOKEN;

describe("rate limit of failed gateway credential checks behind one appending proxy", () => {
  let gateway: ListeningServer;
  let proxy: ListeningServer;

  beforeAll(async () => {
    const loaded = await import("../../src/index.js");
    gateway = await listenOnLoopback(loaded.app);
    proxy = await startAppendingProxy(gateway.port);
  });

  afterAll(async () => {
    await proxy?.close();
    await gateway?.close();
    restoreEnv();
  });

  it("does not give each client-supplied X-Forwarded-For its own credential-check quota", async () => {
    const wrongCredential = { authorization: "Bearer wrong-placeholder" };
    const responses: ResponseSnapshot[] = [];

    responses.push(
      await sendRequest(proxy.port, {
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders("203.0.113.41", wrongCredential),
        body: "{}",
      }),
    );
    responses.push(
      await sendRequest(proxy.port, {
        method: "GET",
        path: "/api/v2/heartbeat",
        headers: {
          "x-forwarded-for": "203.0.113.42",
          ...wrongCredential,
        },
      }),
    );
    responses.push(
      await sendRequest(proxy.port, {
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders("203.0.113.43", wrongCredential),
        body: "{}",
      }),
    );

    expect(responses.map((response) => response.status)).toEqual([401, 401, 429]);
    expect(responses.map((response) => response.remaining)).toEqual([1, 0, 0]);
    expect(responses.map((response) => response.limit)).toEqual([LIMIT, LIMIT, LIMIT]);
    expect(responses.every((response) => response.policy === `${LIMIT};w=${RATE_LIMIT_WINDOW_SECONDS}`)).toBe(
      true,
    );
    expect(responses[0]?.body).toContain("Unauthorized");
    expect(responses[1]?.body).toContain("Unauthorized");
    expect(responses[2]?.body).toBe(RATE_LIMIT_MESSAGE);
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
