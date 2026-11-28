/**
 * Multi-tenant request path: per-tenant accounts and IMAP/SMTP pools, client
 * authentication bound to one tenant, and the guard every tool call passes
 * through (suspension, limits, capabilities, send controls, audit).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { StaticAccounts, type Account } from "../accounts.js";
import { ClientPool, type AccountClients, type PoolLike } from "../client-pool.js";
import { capabilityOf, PRESETS } from "../policy/capabilities.js";
import {
  allowsHostedRecipients,
  guardTools,
  recipientsOf,
  type Denial,
  type GuardOptions,
} from "../policy/guard.js";
import type { OutboundPolicy } from "../outbound.js";
import type { AuditLog } from "./audit.js";
import type { SecretStore } from "./secrets.js";
import type { ClientRecord, ConfigProvider, MailboxRecord, TenantRecord } from "./tenants.js";
import { hashToken, safeEqual } from "./tokens.js";

export const secretName = (mailboxId: string, kind: "imap" | "smtp" | "caldav") =>
  `mailbox:${mailboxId}:${kind}`;

interface TenantCache {
  revision: number;
  accounts: StaticAccounts;
  pool: ClientPool;
}

export interface TenantContext {
  tenant: TenantRecord;
  client: ClientRecord;
  accounts: StaticAccounts;
  pool: PoolLike;
}

type Log = (
  level: "debug" | "info" | "warn" | "error",
  msg: string,
  extra?: Record<string, unknown>,
) => void;

export class TenantRuntime {
  private readonly cache = new Map<string, TenantCache>();

  /** Passed to every tenant pool; undefined leaves tenant hosts unchecked (ALLOW_PRIVATE_MAIL_HOSTS). */
  constructor(
    private readonly config: ConfigProvider,
    private readonly secrets: SecretStore,
    readonly audit: AuditLog,
    private readonly log: Log,
    private readonly outbound?: OutboundPolicy,
  ) {}

  /** Authenticate a bearer token against exactly one tenant. Returns undefined on any mismatch. */
  async authenticate(
    tenantId: string,
    token: string,
  ): Promise<{ tenant: TenantRecord; client: ClientRecord } | undefined> {
    const tenant = await this.config.getTenant(tenantId);
    if (!tenant) return undefined;
    const hash = hashToken(token);
    const client = tenant.clients.find(
      (c) => c.status === "active" && safeEqual(c.tokenHash, hash),
    );
    return client ? { tenant, client } : undefined;
  }

  private async build(tenant: TenantRecord): Promise<TenantCache> {
    const accounts: Account[] = [];
    for (const m of tenant.mailboxes) {
      if (m.status !== "active") continue;
      const account = await this.toAccount(tenant.id, m);
      if (account) accounts.push(account);
      else
        this.log("warn", "mailbox skipped: credentials missing", {
          tenantId: tenant.id,
          mailbox: m.id,
        });
    }
    const set = new StaticAccounts(accounts);
    return {
      revision: tenant.revision,
      accounts: set,
      pool: new ClientPool(set, { outbound: this.outbound }),
    };
  }

  private async toAccount(tenantId: string, m: MailboxRecord): Promise<Account | undefined> {
    const [imapPass, smtpPass, davPass] = await Promise.all([
      this.secrets.get(tenantId, secretName(m.id, "imap")),
      this.secrets.get(tenantId, secretName(m.id, "smtp")),
      m.caldav
        ? this.secrets.get(tenantId, secretName(m.id, "caldav"))
        : Promise.resolve(undefined),
    ]);
    if (imapPass === undefined || smtpPass === undefined) return undefined;
    return {
      id: m.id,
      label: m.label,
      default: m.default,
      imap: { ...m.imap, pass: imapPass },
      smtp: { ...m.smtp, pass: smtpPass },
      mail: { ...m.mail, defaultFromName: m.mail.defaultFromName },
      caldav: m.caldav && davPass !== undefined ? { ...m.caldav, pass: davPass } : undefined,
    };
  }

  async context(tenant: TenantRecord, client: ClientRecord): Promise<TenantContext> {
    let c = this.cache.get(tenant.id);
    if (!c || c.revision !== tenant.revision) {
      await this.drop(tenant.id);
      c = await this.build(tenant);
      this.cache.set(tenant.id, c);
    }
    // A client restricted to some mailboxes only ever sees and resolves those.
    const allowed = client.accounts
      ? new StaticAccounts(c.accounts.list().filter((a) => client.accounts!.includes(a.id)))
      : c.accounts;
    const tenantPool = c.pool;
    const pool: PoolLike = {
      for(accountId?: string): AccountClients {
        return tenantPool.for(allowed.resolve(accountId).id);
      },
    };
    return { tenant, client, accounts: allowed, pool };
  }

  /** Close a tenant's connections and forget its decrypted credentials. */
  async drop(tenantId: string): Promise<void> {
    const c = this.cache.get(tenantId);
    this.cache.delete(tenantId);
    if (c) await c.pool.closeAll().catch(() => {});
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.cache.keys()].map((id) => this.drop(id)));
  }
}

/** Counts in-flight tool calls for one engine, shared across client sessions. */
export class TenantConcurrency {
  private readonly active = new Map<string, number>();

  acquire(tenantId: string, limit?: number): (() => void) | undefined {
    const count = this.active.get(tenantId) ?? 0;
    if (limit !== undefined && count >= limit) return undefined;
    this.active.set(tenantId, count + 1);
    return () => {
      const remaining = (this.active.get(tenantId) ?? 1) - 1;
      if (remaining > 0) this.active.set(tenantId, remaining);
      else this.active.delete(tenantId);
    };
  }
}

/** Guard a tenant client's tools: preset capabilities plus tenant limits and send controls. */
export function guardTenantTools(
  server: McpServer,
  ctx: Pick<TenantContext, "tenant" | "client">,
  audit: AuditLog,
  concurrency?: TenantConcurrency,
  beginMeasurement?: GuardOptions["beginMeasurement"],
): void {
  const { tenant, client } = ctx;
  guardTools(server, {
    policy: {
      id: client.id,
      capabilities: new Set(PRESETS[client.preset]),
      accounts: client.accounts,
    },
    audit: { log: audit, tenantId: tenant.id },
    beginMeasurement,
    rateKey: `${tenant.id}/${client.id}`,
    acquire: concurrency
      ? () => concurrency.acquire(tenant.id, tenant.limits.concurrentToolCalls)
      : undefined,
    async check(tool, args): Promise<Denial | undefined> {
      if (tenant.status !== "active") {
        return { reason: "tenant-suspended", text: "This account is suspended. Contact support." };
      }
      if (client.paused) {
        return {
          reason: "client-paused",
          text: "Email access for this app is paused by the account owner. No action was taken. Tell the user they can resume it where they manage this connection.",
        };
      }
      if ((await audit.callsToday(tenant.id)) >= tenant.limits.toolCallsPerDay) {
        return {
          reason: "daily-limit",
          text: "Daily tool-call limit reached for this account. Try again tomorrow.",
        };
      }
      const capability = capabilityOf(tool, args);
      if (capability === "calendar-read" && client.calendarReadEnabled !== true) {
        return {
          reason: "calendar-read-disabled",
          text: "Calendar reading is turned off for this client.",
        };
      }
      if (capability === "calendar-write" && client.calendarWriteEnabled !== true) {
        return {
          reason: "calendar-write-disabled",
          text: "Calendar event creation is turned off for this client.",
        };
      }
      if (capability === "send") {
        if (!tenant.limits.allowSend) {
          return {
            reason: "send-not-allowed",
            text: "Sending email is not enabled for this account.",
          };
        }
        if (!client.sendEnabled) {
          return { reason: "send-disabled", text: "Sending email is turned off for this client." };
        }
        const recipients = recipientsOf(args);
        if (
          client.sendRecipientAllowlist &&
          !allowsHostedRecipients(client.sendRecipientAllowlist, recipients)
        ) {
          return {
            reason: "recipient-not-allowed",
            text: "This client can send only to allowed bare email addresses.",
          };
        }
        if (recipients.length > tenant.limits.maxRecipientsPerSend) {
          return {
            reason: "recipient-cap",
            text: `Too many recipients (max ${tenant.limits.maxRecipientsPerSend}).`,
          };
        }
      }
      return undefined;
    },
  });
}
