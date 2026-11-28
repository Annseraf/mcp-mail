import { describe, expect, it } from "vitest";
import { TenantConcurrency } from "../../src/platform/runtime.js";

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
});
