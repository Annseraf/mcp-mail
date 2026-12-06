/**
 * Per-client policy enforcement, shared by single-tenant clients.json and
 * multi-tenant clients. Two layers: tools a client may not use are never
 * registered (absent from tools/list), and every call is checked again at
 * dispatch. Every call is audited when a sink is configured.
 */
import {
  ProtocolError,
  ProtocolErrorCode,
  type CallToolRequest,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { AuditEntry, AuditSink } from "../platform/audit.js";
import { capabilityOf, type Capability } from "./capabilities.js";
import { email } from "../schemas.js";

export interface ClientPolicy {
  id: string;
  capabilities: ReadonlySet<Capability>;
  allowTools?: ReadonlySet<string>;
  denyTools?: ReadonlySet<string>;
  /** Account ids this client may use; undefined = all. */
  accounts?: readonly string[];
  /** Recipients must match an address or an `@domain` entry. */
  sendRecipientAllowlist?: readonly string[];
  /** Max send_message calls per rolling hour. */
  sendRateLimitPerHour?: number;
}

export interface Denial {
  reason: string;
  text: string;
}

export function toolAllowed(
  p: ClientPolicy,
  tool: string,
  args?: Record<string, unknown>,
): boolean {
  if (p.denyTools?.has(tool)) return false;
  if (p.allowTools?.has(tool)) return true;
  return p.capabilities.has(capabilityOf(tool, args));
}

export function recipientsOf(args: Record<string, unknown>): string[] {
  const list = (v: unknown) =>
    Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : [];
  return [...list(args.to), ...list(args.cc), ...list(args.bcc)];
}

/** Extract the bare address from "Name <a@b>" forms. */
const address = (r: string) => (/<([^>]+)>/.exec(r)?.[1] ?? r).trim().toLowerCase();

export function recipientAllowed(allow: readonly string[], recipient: string): boolean {
  const a = address(recipient);
  return allow.some((entry) => {
    const e = entry.trim().toLowerCase();
    return e.startsWith("@") ? a.endsWith(e) : a === e;
  });
}

const bareAddress = email();

export function allowsHostedRecipients(
  allow: readonly string[],
  recipients: readonly string[],
): boolean {
  return (
    recipients.length > 0 &&
    recipients.every(
      (recipient) =>
        recipient === recipient.trim() &&
        bareAddress.safeParse(recipient).success &&
        recipientAllowed(allow, recipient),
    )
  );
}

const sendWindows = new Map<string, number[]>();

function rateLimited(key: string, perHour: number): boolean {
  const now = Date.now();
  const w = (sendWindows.get(key) ?? []).filter((t) => now - t < 3_600_000);
  if (w.length >= perHour) {
    sendWindows.set(key, w);
    return true;
  }
  w.push(now);
  sendWindows.set(key, w);
  return false;
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  /** Set by a tool to explain an "ok" in the audit log (e.g. awaiting-approval); never sent. */
  auditReason?: string;
};

export interface GuardOptions {
  policy: ClientPolicy;
  /** Extra checks run after the capability check (tenant suspension, limits, send toggles). */
  check?: (tool: string, args: Record<string, unknown>) => Promise<Denial | undefined>;
  audit?: { log: AuditSink; tenantId: string };
  /** Starts measurement before dispatch and settles it with only the completion time, if successful. */
  beginMeasurement?: () => Promise<(completedAt?: string) => Promise<void>>;
  /** Key for in-memory rate limits; defaults to the client id. */
  rateKey?: string;
  /** Returns a release callback, or undefined when all slots are in use. */
  acquire?: () => (() => void) | undefined;
}

const modernAudit = new WeakMap<McpServer, (tool: unknown) => Promise<void>>();

/** Called by the modern HTTP factory after SDK header and envelope checks. */
export async function auditModernHiddenTool(server: McpServer, tool: unknown): Promise<void> {
  await modernAudit.get(server)?.(tool);
}

export function guardTools(server: McpServer, o: GuardOptions): void {
  const { policy } = o;
  const original = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  const record = async (e: Omit<AuditEntry, "tenantId" | "clientId" | "ts">) => {
    if (o.audit)
      await o.audit.log
        .record({
          ...e,
          ts: new Date().toISOString(),
          tenantId: o.audit.tenantId,
          clientId: policy.id,
        })
        .catch(() => {});
  };

  const hiddenTools = new Set<string>();
  if (o.audit && server.server) {
    const protocol = server.server;
    const auditHidden = async (tool: unknown) => {
      if (typeof tool !== "string" || !hiddenTools.has(tool)) return;
      await record({
        tool,
        result: "denied",
        reason: "capability",
        durationMs: 0,
      });
    };

    // SDK 2.4 installs tools/call lazily. If every tool is hidden, keep
    // capabilities untouched and preserve the SDK's method-not-found reply.
    const fallback = protocol.fallbackRequestHandler;
    modernAudit.set(server, async (tool) => {
      // A thrown fallback error would turn the SDK's HTTP 404 into HTTP 200.
      protocol.fallbackRequestHandler = fallback;
      await auditHidden(tool);
    });
    protocol.fallbackRequestHandler = async (request, context) => {
      if (request.method === "tools/call") await auditHidden(request.params?.name);
      if (fallback) return fallback(request, context);
      throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "Method not found");
    };

    // With visible tools, observe validated dispatch and retain the original
    // SDK reply. The fallback is only needed when no handler is installed.
    protocol.setRequestHandler = new Proxy(protocol.setRequestHandler, {
      apply(setHandler, receiver, args) {
        if (args[0] === "tools/call" && typeof args[1] === "function") {
          protocol.fallbackRequestHandler = fallback;
          modernAudit.delete(server);
          const handler = args[1] as (request: CallToolRequest, context: unknown) => unknown;
          args[1] = async (request: CallToolRequest, context: unknown) => {
            await auditHidden(request.params.name);
            return handler(request, context);
          };
        }
        return Reflect.apply(setHandler, receiver, args);
      },
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as unknown as { registerTool: (...a: any[]) => unknown }).registerTool = (
    name: string,
    config: unknown,
    cb: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>,
  ) => {
    if (!toolAllowed(policy, name)) {
      hiddenTools.add(name);
      return undefined;
    }
    return original(name, config, async (args: Record<string, unknown>, extra: unknown) => {
      const started = Date.now();
      const isSend = capabilityOf(name, args) === "send";
      const recipients = isSend ? recipientsOf(args) : [];
      const base = {
        tool: name,
        account: typeof args.account === "string" ? args.account : undefined,
        mailbox: typeof args.mailbox === "string" ? args.mailbox : undefined,
        uid: typeof args.uid === "number" ? args.uid : undefined,
        recipients: isSend ? recipients.length : undefined,
      };
      const deny = async (d: Denial): Promise<ToolResult> => {
        await record({
          ...base,
          result: "denied",
          reason: d.reason,
          durationMs: Date.now() - started,
        });
        return { content: [{ type: "text", text: d.text }], isError: true };
      };

      if (!toolAllowed(policy, name, args)) {
        return deny({
          reason: "capability",
          text:
            name === "delete_message" && args.permanent === true
              ? "Permanent deletion is not allowed for this client. Omit `permanent` to move the message to Trash."
              : `This client is not allowed to use ${name}.`,
        });
      }
      const extraDenial = await o.check?.(name, args);
      if (extraDenial) return deny(extraDenial);
      if (isSend && policy.sendRecipientAllowlist) {
        const blocked = recipients.filter(
          (r) => !recipientAllowed(policy.sendRecipientAllowlist!, r),
        );
        if (blocked.length) {
          return deny({
            reason: "recipient-not-allowed",
            text: `Sending to ${blocked.length} recipient(s) is not allowed for this client.`,
          });
        }
      }
      const release = o.acquire?.();
      if (o.acquire && !release) {
        return deny({
          reason: "tenant-concurrency-limit",
          text: "This account has too many tool calls in progress. Try again shortly.",
        });
      }
      let finishMeasurement;
      try {
        if (
          isSend &&
          policy.sendRateLimitPerHour !== undefined &&
          rateLimited(o.rateKey ?? policy.id, policy.sendRateLimitPerHour)
        ) {
          return deny({
            reason: "send-rate-limit",
            text: `Send limit reached (${policy.sendRateLimitPerHour} per hour). Try again later.`,
          });
        }
        try {
          finishMeasurement = await o.beginMeasurement?.();
        } catch {
          return deny({
            reason: "measurement-unavailable",
            text: "The account store is unavailable. No action was taken.",
          });
        }
        const result = await cb(args, extra);
        await finishMeasurement?.(result && !result.isError ? new Date().toISOString() : undefined);
        const reason = result?.auditReason;
        if (result) delete result.auditReason;
        await record({
          ...base,
          result: result?.isError ? "error" : "ok",
          ...(reason ? { reason } : {}),
          durationMs: Date.now() - started,
        });
        return result;
      } catch (err) {
        await finishMeasurement?.();
        await record({ ...base, result: "error", durationMs: Date.now() - started });
        throw err;
      } finally {
        release?.();
      }
    });
  };
}
