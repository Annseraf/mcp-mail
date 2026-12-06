import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../../src/platform/audit.js";
import { TenantConcurrency } from "../../src/platform/runtime.js";
import { guardTools } from "../../src/policy/guard.js";
import { MODERN_VERSION } from "../compat/harness.js";

describe("tenant tool concurrency", () => {
  it("shares slots within a tenant and isolates capacity across tenants", () => {
    const concurrency = new TenantConcurrency();
    const first = concurrency.acquire("tenant-a", 1);
    expect(first).toBeTypeOf("function");
    expect(concurrency.acquire("tenant-a", 1)).toBeUndefined();

    const other = concurrency.acquire("tenant-b", 1);
    expect(other).toBeTypeOf("function");
    other?.();

    first?.();
    const next = concurrency.acquire("tenant-a", 1);
    expect(next).toBeTypeOf("function");
    next?.();
  });

  it("counts existing work when a tenant adds a limit", () => {
    const concurrency = new TenantConcurrency();
    const first = concurrency.acquire("tenant-a");
    const second = concurrency.acquire("tenant-a");
    expect(concurrency.acquire("tenant-a", 2)).toBeUndefined();

    first?.();
    const next = concurrency.acquire("tenant-a", 2);
    expect(next).toBeTypeOf("function");
    next?.();
    second?.();
  });

  it("guards MCP tool calls without charging refused sends or leaking slots", async ({
    onTestFinished,
  }) => {
    const tenantId = "tenant-mcp";
    const concurrency = new TenantConcurrency();
    const acquire = () => concurrency.acquire(tenantId, 1);
    const record = vi.fn(async (_entry: AuditEntry) => {});
    const send = vi.fn(async () => {
      throw new Error("Synthetic send failure");
    });
    const handle = createMcpHandler(
      () => {
        const server = new McpServer({ name: "guard-test", version: "1.0.0" });
        guardTools(server, {
          policy: {
            id: "concurrency-quota-regression",
            capabilities: new Set(["send", "read"]),
            sendRateLimitPerHour: 1,
          },
          audit: { tenantId, log: { record } },
          acquire,
        });
        server.registerTool("send_message", {}, send);
        server.registerTool("list_folders", {}, async () => ({ content: [], isError: true }));
        return server;
      },
      { legacy: "reject", responseMode: "json" },
    );

    onTestFinished(() => handle.close());

    const call = async (name: string) => {
      const response = await handle.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": MODERN_VERSION,
            "mcp-method": "tools/call",
            "mcp-name": name,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name,
              arguments: {},
              _meta: {
                "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
        }),
      );
      expect(response.status).toBe(200);
      return response.json();
    };

    const release = acquire()!;
    try {
      expect(await call("send_message")).toMatchObject({ result: { isError: true } });
      expect(record).toHaveBeenLastCalledWith(
        expect.objectContaining({ result: "denied", reason: "tenant-concurrency-limit" }),
      );
      expect(send).not.toHaveBeenCalled();
    } finally {
      release();
    }

    await call("send_message");
    expect(send).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ tool: "send_message", result: "error" }),
    );

    expect(await call("send_message")).toMatchObject({ result: { isError: true } });
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: "denied", reason: "send-rate-limit" }),
    );

    expect(await call("list_folders")).toMatchObject({ result: { isError: true } });
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ tool: "list_folders", result: "error" }),
    );
    const next = acquire();
    expect(next).toBeTypeOf("function");
    next?.();
  });
});
