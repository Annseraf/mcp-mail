import { describe, expect, it } from "vitest";
import { allowsHostedRecipients } from "../../src/policy/guard.js";

describe("hosted recipient allowlists", () => {
  const allow = ["@example.com", "owner@another.example"];
  it("matches exact domains and individual addresses", () => {
    expect(allowsHostedRecipients(allow, ["User@Example.com", "owner@another.example"])).toBe(true);
    expect(allowsHostedRecipients(allow, ["user@sub.example.com"])).toBe(false);
    expect(allowsHostedRecipients([], ["user@example.com"])).toBe(false);
    expect(allowsHostedRecipients(allow, [])).toBe(false);
  });

  it.each([
    "bad@elsewhere.example, user@example.com",
    "Untrusted <bad@elsewhere.example>, User <user@example.com>",
    "Group: bad@elsewhere.example, user@example.com;",
    "user@example.com\n",
  ])("refuses ambiguous recipient syntax %j", (value) => {
    expect(allowsHostedRecipients(allow, [value])).toBe(false);
  });
});
