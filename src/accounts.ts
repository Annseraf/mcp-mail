/**
 * Accounts store — multi-account credential management.
 *
 * Replaces the single-account .env approach from v0.1. Accounts live in a
 * JSON file (default: /root/.config/mail-mcp/accounts.json) that is written
 * by the OAuth shim's /settings UI. The backend reads the file on startup
 * and re-reads it whenever the file changes (fs.watch), so credentials can
 * be added or rotated without restarting the server.
 *
 * File format (version 1):
 *   {
 *     "version": 1,
 *     "accounts": [
 *       {
 *         "id": "work",
 *         "label": "Work (markusstoeger.com)",
 *         "default": true,
 *         "imap": { "host": "...", "port": 993, "user": "...", "pass": "...", "tls": true },
 *         "smtp": { "host": "...", "port": 465, "user": "...", "pass": "...", "tls": true },
 *         "mail": { "defaultFrom": "...", "defaultFromName": "", "draftsFolder": "Drafts", "sentFolder": "Sent" },
 *         "caldav": { "url": "...", "user": "...", "pass": "..." }   // optional
 *       }
 *     ]
 *   }
 *
 * Storage security: the file is expected to be chmod 600 and live on a
 * partition the systemd unit's ProtectSystem= can write to. No app-level
 * encryption — filesystem perms + systemd hardening are the security
 * boundary. (This matches how SSH keys, GPG keys and most service-credential
 * files are handled.)
 */

import { promises as fs } from "node:fs";
import { watch, FSWatcher } from "node:fs";
import path from "node:path";

export interface ImapCreds {
  host: string;
  port: number;
  user: string;
  pass: string;
  tls: boolean;
}

export interface SmtpCreds {
  host: string;
  port: number;
  user: string;
  pass: string;
  tls: boolean;
}

export interface CalDavCreds {
  url: string;
  user: string;
  pass: string;
}

export interface MailDefaults {
  defaultFrom: string;
  defaultFromName?: string;
  /** Appended to outgoing mail and drafts unless the call opts out. */
  signature?: string;
  draftsFolder: string;
  sentFolder: string | null;
  /** Whether to append a copy after sending. Missing means enabled. */
  appendSent?: boolean;
}

export interface Account {
  id: string;
  label: string;
  default?: boolean;
  imap: ImapCreds;
  smtp: SmtpCreds;
  mail: MailDefaults;
  caldav?: CalDavCreds;
}

export interface AccountsFile {
  version: 1;
  accounts: Account[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export class AccountsStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountsStoreError";
  }
}

export class NoSuchAccountError extends Error {
  constructor(
    public readonly accountId: string,
    availableIds: string[],
  ) {
    super(
      availableIds.length === 0
        ? `No mailbox accounts configured yet. Open the setup page at the connector's /settings URL to add one.`
        : `Account "${accountId}" is not configured. Available: ${availableIds.join(", ")}.`,
    );
    this.name = "NoSuchAccountError";
  }
}

export type PublicAccountSummary = {
  id: string;
  label: string;
  default: boolean;
  smtp_from: string;
  imap_host: string;
  caldav_enabled: boolean;
  /** Additive in mcp-mail. */
  from_name: string | null;
  signature: string | null;
};

/**
 * Anything tools can resolve accounts from: accounts.json (AccountsStore) in
 * single-tenant mode, or a tenant's mailboxes (StaticAccounts) in
 * multi-tenant mode.
 */
export interface AccountSource {
  list(): Account[];
  ids(): string[];
  resolve(accountId?: string): Account;
  publicSummaries(): PublicAccountSummary[];
}

/** An immutable set of accounts with the same lookup rules as accounts.json. */
export class StaticAccounts implements AccountSource {
  private readonly byId: Map<string, Account>;

  constructor(private readonly accounts: Account[]) {
    this.byId = new Map(accounts.map((a) => [a.id, a]));
  }

  list(): Account[] {
    return this.accounts;
  }

  ids(): string[] {
    return this.accounts.map((a) => a.id);
  }

  /**
   * Resolve an account ID to a full Account. If no ID is given, returns the
   * `default: true` account, or the first one if none is marked default.
   * Throws NoSuchAccountError if the ID is unknown or the set is empty.
   */
  resolve(accountId?: string): Account {
    if (accountId) {
      const acc = this.byId.get(accountId);
      if (!acc) throw new NoSuchAccountError(accountId, this.ids());
      return acc;
    }
    const def = this.accounts.find((a) => a.default) ?? this.accounts[0];
    if (!def) throw new NoSuchAccountError("(default)", []);
    return def;
  }

  /** Summaries for the list_accounts tool — never include credentials. */
  publicSummaries(): PublicAccountSummary[] {
    return this.accounts.map((a) => ({
      id: a.id,
      label: a.label,
      default: Boolean(a.default),
      smtp_from: a.mail.defaultFrom,
      imap_host: a.imap.host,
      caldav_enabled: Boolean(a.caldav?.url),
      from_name: a.mail.defaultFromName ?? null,
      signature: a.mail.signature ?? null,
    }));
  }
}

export class AccountsStore implements AccountSource {
  private accounts: Account[] = [];
  private set: StaticAccounts = new StaticAccounts([]);
  private watcher: FSWatcher | null = null;
  private readonly filePath: string;
  private onChange?: (next: Account[], prev: Account[]) => void;

  /**
   * @param decrypt Optional transform for password fields (SECRETS_ENCRYPTION=local).
   *   Without it, every value is used literally, as in v0.2.x.
   */
  constructor(
    filePath: string,
    private readonly decrypt?: (doc: unknown) => void,
    /** account-settings.json: per-account fromName/signature changes made through the API. */
    readonly overlayFile?: string,
  ) {
    this.filePath = filePath;
  }

  /**
   * Initial load from disk. Returns the loaded accounts list (which may be
   * empty if the file doesn't exist yet — that's a valid "first run" state).
   * Then starts watching the file for changes.
   */
  async start(onChange?: (next: Account[], prev: Account[]) => void): Promise<void> {
    this.onChange = onChange;
    await this.reload();
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    } catch {
      // Best-effort; reload would have already failed for permission issues.
    }
    this.watchFile();
  }

  /** Shut down the fs.watch listener. */
  stop(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  /**
   * Re-read accounts.json from disk. Safe to call repeatedly. If the file
   * is missing the store reverts to an empty account list (not an error).
   */
  async reload(): Promise<void> {
    const prev = this.accounts;
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.accounts = [];
        this.set = new StaticAccounts([]);
        if (this.onChange && prev.length > 0) {
          this.onChange(this.accounts, prev);
        }
        return;
      }
      throw err;
    }

    const parsed = parseAccountsFile(raw, this.decrypt);
    if (this.overlayFile) applyOverlay(parsed.accounts, await readOverlay(this.overlayFile));
    this.accounts = parsed.accounts;
    this.set = new StaticAccounts(parsed.accounts);
    if (this.onChange) {
      this.onChange(this.accounts, prev);
    }
  }

  /** All currently-loaded accounts. */
  list(): Account[] {
    return this.set.list();
  }

  /** Just the IDs — handy for error messages. */
  ids(): string[] {
    return this.set.ids();
  }

  /** See StaticAccounts.resolve. */
  resolve(accountId?: string): Account {
    return this.set.resolve(accountId);
  }

  /** Public summaries for the list_accounts MCP tool — never credentials. */
  publicSummaries(): PublicAccountSummary[] {
    return this.set.publicSummaries();
  }

  private watchFile(): void {
    // fs.watch on a missing file throws; watch the parent directory and
    // filter to our basename for robustness across editor save patterns
    // (vim writes with a swap-and-rename, which fires on the directory).
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    let pending: NodeJS.Timeout | null = null;
    try {
      this.watcher = watch(dir, { persistent: false }, (_evt, filename) => {
        if (!filename || filename !== base) return;
        if (pending) clearTimeout(pending);
        // Debounce: editors can fire multiple events for a single save.
        pending = setTimeout(() => {
          this.reload().catch((err) => {
            // Don't crash the server on a malformed save; just keep the old
            // accounts in memory.
            console.error(
              JSON.stringify({
                ts: new Date().toISOString(),
                level: "error",
                msg: "accounts.json reload failed",
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          });
        }, 150);
      });
    } catch (err) {
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "warn",
          msg: "accounts.json watch failed; hot reload disabled",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
}

function parseAccountsFile(raw: string, decrypt?: (doc: unknown) => void): AccountsFile {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new AccountsStoreError(
      `accounts.json is not valid JSON: ${err instanceof Error ? err.message : err}`,
    );
  }
  if (!json || typeof json !== "object") {
    throw new AccountsStoreError("accounts.json must be a JSON object");
  }
  const obj = json as { version?: unknown; accounts?: unknown };
  if (obj.version !== 1) {
    throw new AccountsStoreError(`Unsupported accounts.json version: ${obj.version}. Expected 1.`);
  }
  if (!Array.isArray(obj.accounts)) {
    throw new AccountsStoreError("accounts.json must have an `accounts` array");
  }
  if (decrypt) {
    try {
      decrypt(obj);
    } catch (err) {
      // Never include values: they are (or decrypt to) passwords.
      throw new AccountsStoreError(
        `accounts.json: could not decrypt a password field (${err instanceof Error ? err.name : "error"}). Check SECRETS_KEY_FILE.`,
      );
    }
  }
  const accounts: Account[] = obj.accounts.map((a, i) => parseAccount(a, i));
  const ids = new Set<string>();
  for (const a of accounts) {
    if (ids.has(a.id)) {
      throw new AccountsStoreError(`Duplicate account id: ${a.id}`);
    }
    ids.add(a.id);
  }
  return { version: 1, accounts };
}

export function parseAccount(raw: unknown, index: number): Account {
  if (!raw || typeof raw !== "object") {
    throw new AccountsStoreError(`accounts[${index}] must be an object`);
  }
  const a = raw as Record<string, unknown>;
  const id = expectStr(a.id, `accounts[${index}].id`);
  if (!ID_PATTERN.test(id)) {
    throw new AccountsStoreError(
      `accounts[${index}].id must match ${ID_PATTERN} (a-z, 0-9, _, -; 1-32 chars; start alphanumeric)`,
    );
  }
  return {
    id,
    label: expectStr(a.label, `accounts[${index}].label`),
    default: a.default === true ? true : undefined,
    imap: parseImap(a.imap, `accounts[${index}].imap`),
    smtp: parseSmtp(a.smtp, `accounts[${index}].smtp`),
    mail: parseMail(a.mail, `accounts[${index}].mail`),
    caldav: a.caldav ? parseCalDav(a.caldav, `accounts[${index}].caldav`) : undefined,
  };
}

function parseImap(raw: unknown, where: string): ImapCreds {
  if (!raw || typeof raw !== "object") {
    throw new AccountsStoreError(`${where} must be an object`);
  }
  const o = raw as Record<string, unknown>;
  return {
    host: expectStr(o.host, `${where}.host`),
    port: expectInt(o.port, `${where}.port`),
    user: expectStr(o.user, `${where}.user`),
    pass: expectStr(o.pass, `${where}.pass`),
    tls: typeof o.tls === "boolean" ? o.tls : true,
  };
}

function parseSmtp(raw: unknown, where: string): SmtpCreds {
  if (!raw || typeof raw !== "object") {
    throw new AccountsStoreError(`${where} must be an object`);
  }
  const o = raw as Record<string, unknown>;
  return {
    host: expectStr(o.host, `${where}.host`),
    port: expectInt(o.port, `${where}.port`),
    user: expectStr(o.user, `${where}.user`),
    pass: expectStr(o.pass, `${where}.pass`),
    tls: typeof o.tls === "boolean" ? o.tls : true,
  };
}

function parseMail(raw: unknown, where: string): MailDefaults {
  if (!raw || typeof raw !== "object") {
    throw new AccountsStoreError(`${where} must be an object`);
  }
  const o = raw as Record<string, unknown>;
  const sentRaw = o.sentFolder;
  const sentFolder =
    sentRaw === null || sentRaw === "" ? null : typeof sentRaw === "string" ? sentRaw : "Sent";
  return {
    defaultFrom: expectStr(o.defaultFrom, `${where}.defaultFrom`),
    defaultFromName: typeof o.defaultFromName === "string" ? o.defaultFromName : undefined,
    signature: typeof o.signature === "string" && o.signature.length > 0 ? o.signature : undefined,
    draftsFolder:
      typeof o.draftsFolder === "string" && o.draftsFolder.length > 0 ? o.draftsFolder : "Drafts",
    sentFolder,
    appendSent: typeof o.appendSent === "boolean" ? o.appendSent : undefined,
  };
}

function parseCalDav(raw: unknown, where: string): CalDavCreds {
  if (!raw || typeof raw !== "object") {
    throw new AccountsStoreError(`${where} must be an object`);
  }
  const o = raw as Record<string, unknown>;
  return {
    url: expectStr(o.url, `${where}.url`),
    user: expectStr(o.user, `${where}.user`),
    pass: expectStr(o.pass, `${where}.pass`),
  };
}

function expectStr(v: unknown, where: string): string {
  if (typeof v !== "string" || v.length === 0) {
    throw new AccountsStoreError(`${where} must be a non-empty string`);
  }
  return v;
}

function expectInt(v: unknown, where: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 65535) {
    throw new AccountsStoreError(`${where} must be an integer 1-65535`);
  }
  return v;
}

/** account-settings.json: overrides that the server itself writes, so accounts.json is never rewritten. */
export interface AccountOverlay {
  version: 1;
  accounts: Record<string, { fromName?: string | null; signature?: string | null }>;
}

export async function readOverlay(file: string): Promise<AccountOverlay> {
  try {
    const doc = JSON.parse(await fs.readFile(file, "utf8")) as AccountOverlay;
    return doc && typeof doc.accounts === "object" ? doc : { version: 1, accounts: {} };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, accounts: {} };
    throw err;
  }
}

function applyOverlay(accounts: Account[], overlay: AccountOverlay): void {
  for (const a of accounts) {
    const o = overlay.accounts[a.id];
    if (!o) continue;
    if (o.fromName !== undefined) a.mail.defaultFromName = o.fromName ?? undefined;
    if (o.signature !== undefined) a.mail.signature = o.signature ?? undefined;
  }
}
