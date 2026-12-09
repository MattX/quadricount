// One Durable Object per group. It owns the group's SQLite database, so all writes
// to a group are serialized and consistent. Every operation goes through `call`.
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import {
  MoneyError,
  allocate,
  convert,
  formatAmount,
  minorUnits,
  parseAmount,
  settle,
} from "./money.ts";
import { OPS, isOp, type OpArgs, type OpName, type SplitInput } from "./ops.ts";
import { hashSecret, newId, newSecret } from "./tokens.ts";

export type Result<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string; details?: unknown };

export interface CallOptions {
  idempotencyKey?: string;
  /** Display name the client claims (the PWA sends the member picked as "me"). */
  actor?: string;
  /** Public origin of the Worker, used to build URLs in responses. */
  origin?: string;
}

export const createGroupInput = z.object({
  name: z.string().min(1).max(100),
  currency: z.string().regex(/^[A-Z]{3}$/),
  members: z.array(z.string().min(1).max(60)).max(100).default([]),
});

/** Thrown inside a write when an exchange rate isn't cached: `transact` fetches it and retries. */
class NeedRate extends Error {
  constructor(
    public from: string,
    public to: string,
    public date: string,
  ) {
    super(`Exchange rate ${from}->${to} on ${date} not loaded`);
  }
}

/** Thrown to roll back a dry run; carries what the write would have returned. */
class Rollback extends Error {
  constructor(public value: unknown) {
    super("rollback");
  }
}

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

type MemberRow = {
  id: string;
  name: string;
  archived: number;
  position: number;
  created_at: string;
}

type ExpenseRow = {
  id: string;
  kind: "expense" | "transfer";
  description: string;
  amount: number;
  currency: string;
  fx_rate: number;
  fx_source: string;
  amount_base: number;
  paid_by: string;
  split_mode: "equal" | "shares" | "exact";
  date: string;
  category: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  created_by: string;
  deleted_at: string | null;
}

type SplitRow = {
  member_id: string;
  input: number;
  owed: number;
}

interface ExpenseSnap {
  row: ExpenseRow;
  splits: SplitRow[];
}

type TokenRow = {
  id: string;
  label: string;
  role: "share" | "agent";
  hash: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

interface Ctx {
  actor: string;
  role: "share" | "agent";
  origin: string;
  /** Output of the op's preparer, which runs before the transaction (e.g. a hashed secret). */
  prepared?: unknown;
}

/**
 * Handlers are synchronous on purpose: a write reads and changes state with no `await` in
 * between, so no other request can interleave (see `transact`).
 */
type Handlers = { [N in OpName]: (args: OpArgs<N>, ctx: Ctx) => unknown };

/** Async work a write needs that must not depend on group state, done before the transaction. */
type Preparers = { [N in OpName]?: () => Promise<unknown> };

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE members (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE expenses (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, description TEXT NOT NULL,
  amount INTEGER NOT NULL, currency TEXT NOT NULL, fx_rate REAL NOT NULL, fx_source TEXT NOT NULL,
  amount_base INTEGER NOT NULL, paid_by TEXT NOT NULL, split_mode TEXT NOT NULL,
  date TEXT NOT NULL, category TEXT, notes TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT NOT NULL, deleted_at TEXT);
CREATE INDEX expenses_by_date ON expenses(date DESC, created_at DESC);
CREATE TABLE splits (
  expense_id TEXT NOT NULL, member_id TEXT NOT NULL, input REAL NOT NULL, owed INTEGER NOT NULL,
  PRIMARY KEY (expense_id, member_id));
CREATE INDEX splits_by_member ON splits(member_id);
CREATE TABLE tokens (
  id TEXT PRIMARY KEY, label TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
CREATE TABLE log (
  seq INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, op TEXT NOT NULL,
  entity TEXT NOT NULL, entity_id TEXT, summary TEXT NOT NULL, before TEXT, after TEXT);
CREATE TABLE idempotency (key TEXT PRIMARY KEY, op TEXT NOT NULL, response TEXT NOT NULL, at TEXT NOT NULL);
`;

/** An expense's split rows in the group's member order (the primary key orders them by id). */
const SPLITS_IN_ORDER = `SELECT s.member_id, s.input, s.owed FROM splits s
  JOIN members m ON m.id = s.member_id WHERE s.expense_id = ? ORDER BY m.position`;

const now = () => new Date().toISOString();

/**
 * The copy of a response kept for idempotent replays. Fields that hold credentials are
 * dropped: secrets are only ever stored as hashes, so a replay can't show them again.
 */
function redact(result: unknown, fields: readonly string[] | undefined): unknown {
  if (!fields?.length || typeof result !== "object" || result === null) return result;
  const copy: Record<string, unknown> = { ...result };
  for (const f of fields) if (f in copy) copy[f] = null;
  copy.replayed = `This is a repeat of an earlier request; ${fields.join(", ")} was only shown the first time.`;
  return copy;
}
const today = () => now().slice(0, 10);

export class GroupDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private changed = false;
  private fxCache = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------- entry points (called from the Worker over RPC) ----------

  private get initialized(): boolean {
    return (
      this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").toArray()
        .length > 0
    );
  }

  /** Create the group. Returns the share-link secret. */
  async init(gid: string, raw: unknown): Promise<Result<{ secret: string }>> {
    return this.guard(async () => {
      if (this.initialized) throw new ApiError(409, "Group already exists");
      const input = createGroupInput.parse(raw);
      minorUnits(input.currency);
      const secret = newSecret();
      const hash = await hashSecret(secret);
      const at = now();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(SCHEMA);
        this.setMeta("gid", gid);
        this.setMeta("name", input.name);
        this.setMeta("currency", input.currency);
        this.setMeta("created_at", at);
        this.sql.exec(
          "INSERT INTO tokens (id, label, role, hash, created_at) VALUES (?, 'share link', 'share', ?, ?)",
          newId("k"),
          hash,
          at,
        );
        input.members.forEach((name, i) => {
          if (input.members.slice(0, i).some((n) => n.toLowerCase() === name.toLowerCase())) {
            throw new ApiError(400, `Duplicate member name "${name}"`);
          }
          this.sql.exec(
            "INSERT INTO members (id, name, position, created_at) VALUES (?, ?, ?, ?)",
            newId("m"),
            name,
            i,
            at,
          );
        });
        this.log("creator", "create_group", "group", gid, `Created group "${input.name}"`, null, null);
      });
      return { secret };
    });
  }

  /** Run one operation on behalf of the holder of `secret`. */
  async call(secret: string, opName: string, raw: unknown, opts: CallOptions = {}): Promise<Result> {
    return this.guard(async () => {
      if (!this.initialized) throw new ApiError(404, "Group not found");
      const token = await this.authenticate(secret);
      if (!isOp(opName)) throw new ApiError(404, `Unknown operation "${opName}"`);
      const def = OPS[opName];
      if (def.ownerOnly && token.role !== "share") {
        throw new ApiError(403, "Agent keys cannot manage keys; use the share link");
      }
      const parsed = def.input.safeParse(raw ?? {});
      if (!parsed.success) {
        throw new ApiError(400, z.prettifyError(parsed.error), parsed.error.issues);
      }
      const args = parsed.data as Record<string, unknown>;
      const ctx: Ctx = {
        role: token.role,
        actor:
          token.role === "share"
            ? opts.actor?.slice(0, 60) || "someone with the link"
            : `${token.label} (agent)`,
        origin: opts.origin ?? "",
      };

      const handler = this.handlers[opName] as (a: unknown, c: Ctx) => unknown;
      if (!def.write) return handler(args, ctx);

      ctx.prepared = await this.preparers[opName]?.();
      const dryRun = args.dry_run === true;
      const idemKey = dryRun
        ? undefined
        : opts.idempotencyKey ?? (args.idempotency_key as string | undefined);
      const data = await this.transact(() => {
        // The idempotency check, the write and the stored response commit together.
        if (idemKey) {
          const hit = this.sql
            .exec<{ op: string; response: string }>(
              "SELECT op, response FROM idempotency WHERE key = ?",
              idemKey,
            )
            .toArray()[0];
          if (hit) {
            if (hit.op !== opName) {
              throw new ApiError(409, `Idempotency key already used for "${hit.op}"`);
            }
            return JSON.parse(hit.response);
          }
        }
        const result = handler(args, ctx);
        if (dryRun) throw new Rollback({ dry_run: true, result });
        if (idemKey) {
          this.sql.exec(
            "INSERT INTO idempotency (key, op, response, at) VALUES (?, ?, ?, ?)",
            idemKey,
            opName,
            JSON.stringify(redact(result, def.secretFields)),
            now(),
          );
        }
        return result;
      });
      if (this.changed) this.broadcast();
      if (Math.random() < 0.02) {
        // Keep keys long enough for a phone to come back online and replay its queue.
        const cutoff = new Date(Date.now() - 30 * 86400_000).toISOString();
        this.sql.exec("DELETE FROM idempotency WHERE at < ?", cutoff);
      }
      return data;
    });
  }

  /**
   * Run a write as one synchronous SQLite transaction. Because nothing in `fn` awaits,
   * no other request can run between its reads and its writes. When it needs an exchange
   * rate that isn't cached, it throws NeedRate: the transaction rolls back, the rate is
   * fetched (requests may interleave here, but nothing has been read yet), and `fn` runs
   * again from scratch against current state.
   */
  private async transact<T>(fn: () => T): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      this.changed = false;
      try {
        return this.ctx.storage.transactionSync(fn);
      } catch (e) {
        this.changed = false;
        if (e instanceof Rollback) return e.value as T;
        if (e instanceof NeedRate && attempt < 4) {
          await this.loadRate(e.from, e.to, e.date);
          continue;
        }
        throw e;
      }
    }
  }

  private preparers: Preparers = {
    create_key: async () => {
      const secret = newSecret();
      return { secret, hash: await hashSecret(secret) };
    },
  };

  /** WebSocket tickets: ticket -> expiry (ms). Kept in memory; a lost ticket just means a retry. */
  private tickets = new Map<string, number>();

  /**
   * Browsers can't send headers when opening a WebSocket, and URLs end up in logs, so the
   * client trades its token (sent in a header) for a single-use ticket that expires in 60s.
   */
  async issueTicket(secret: string): Promise<Result<{ ticket: string }>> {
    return this.guard(async () => {
      await this.authenticate(secret);
      const t = Date.now();
      for (const [k, exp] of this.tickets) if (exp < t) this.tickets.delete(k);
      const ticket = newSecret();
      this.tickets.set(ticket, t + 60_000);
      return { ticket };
    });
  }

  /** WebSocket for live updates: the Worker forwards /api/ws here. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    const ticket = new URL(request.url).searchParams.get("ticket") ?? "";
    const expires = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!expires || expires < Date.now()) {
      return new Response("Invalid or expired ticket", { status: 401 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketClose(ws: WebSocket, code: number) {
    ws.close(code, "closing");
  }

  // ---------- plumbing ----------

  private async guard<T>(fn: () => Promise<T>): Promise<Result<T>> {
    try {
      return { ok: true, data: await fn() };
    } catch (e) {
      if (e instanceof ApiError) return { ok: false, status: e.status, error: e.message, details: e.details };
      if (e instanceof MoneyError) return { ok: false, status: 400, error: e.message };
      if (e instanceof z.ZodError) return { ok: false, status: 400, error: z.prettifyError(e) };
      console.error(e);
      return { ok: false, status: 500, error: "Internal error" };
    }
  }

  private async authenticate(secret: string): Promise<TokenRow> {
    if (!secret || !this.initialized) throw new ApiError(401, "Invalid or missing token");
    const hash = await hashSecret(secret);
    const t = this.sql
      .exec<TokenRow>("SELECT * FROM tokens WHERE hash = ? AND revoked_at IS NULL", hash)
      .toArray()[0];
    if (!t) throw new ApiError(401, "Invalid or revoked token");
    const stale = !t.last_used_at || Date.now() - Date.parse(t.last_used_at) > 3600_000;
    if (stale) this.sql.exec("UPDATE tokens SET last_used_at = ? WHERE id = ?", now(), t.id);
    return t;
  }

  private broadcast() {
    const seq = this.sql.exec<{ s: number }>("SELECT MAX(seq) AS s FROM log").one().s;
    const msg = JSON.stringify({ type: "changed", seq });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        // socket already gone
      }
    }
  }

  private meta(key: string): string {
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).one().value;
  }

  private setMeta(key: string, value: string) {
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, value);
  }

  private get base(): string {
    return this.meta("currency");
  }

  private log(
    actor: string,
    op: string,
    entity: string,
    entityId: string | null,
    summary: string,
    before: unknown,
    after: unknown,
  ): number {
    this.changed = true;
    return this.sql
      .exec<{ seq: number }>(
        `INSERT INTO log (at, actor, op, entity, entity_id, summary, before, after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
        now(),
        actor,
        op,
        entity,
        entityId,
        summary,
        before == null ? null : JSON.stringify(before),
        after == null ? null : JSON.stringify(after),
      )
      .one().seq;
  }

  // ---------- members ----------

  private members(): MemberRow[] {
    return this.sql.exec<MemberRow>("SELECT * FROM members ORDER BY position").toArray();
  }

  private resolveMember(ref: string, all = this.members()): MemberRow {
    const byId = all.find((m) => m.id === ref);
    if (byId) return byId;
    const matches = all.filter((m) => m.name.toLowerCase() === ref.trim().toLowerCase());
    if (matches.length === 1) return matches[0];
    const names = all.filter((m) => !m.archived).map((m) => m.name);
    throw new ApiError(
      400,
      matches.length
        ? `"${ref}" matches several members; use the member id`
        : `No member "${ref}". Members: ${names.join(", ")}`,
    );
  }

  private writeMember(m: MemberRow) {
    this.sql.exec(
      "INSERT OR REPLACE INTO members (id, name, archived, position, created_at) VALUES (?, ?, ?, ?, ?)",
      m.id,
      m.name,
      m.archived,
      m.position,
      m.created_at,
    );
  }

  private assertUniqueName(name: string, exceptId?: string) {
    const clash = this.members().find(
      (m) => m.id !== exceptId && m.name.toLowerCase() === name.trim().toLowerCase(),
    );
    if (clash) throw new ApiError(409, `A member named "${clash.name}" already exists`);
  }

  // ---------- expenses ----------

  private loadExpense(id: string): ExpenseSnap | null {
    const row = this.sql.exec<ExpenseRow>("SELECT * FROM expenses WHERE id = ?", id).toArray()[0];
    if (!row) return null;
    const splits = this.sql
      .exec<SplitRow>(SPLITS_IN_ORDER, id)
      .toArray();
    return { row, splits };
  }

  private mustLoadExpense(id: string): ExpenseSnap {
    const snap = this.loadExpense(id);
    if (!snap) throw new ApiError(404, `No expense "${id}"`);
    return snap;
  }

  /**
   * Invariants every live expense satisfies, whichever path wrote it. Deleted rows don't
   * count towards balances, so they aren't checked: anything can always be deleted.
   */
  private assertValid({ row, splits }: ExpenseSnap) {
    if (row.deleted_at) return;
    const fail = (msg: string): never => {
      throw new ApiError(400, msg);
    };
    if (!(row.amount > 0) || !(row.amount_base > 0)) fail("Amount must be greater than zero");
    if (splits.length === 0) fail("The split has no members");
    if (splits.reduce((a, x) => a + x.owed, 0) !== row.amount_base) fail("Split does not add up to the amount");
    const ids = new Set(this.members().map((m) => m.id));
    if (!ids.has(row.paid_by) || splits.some((x) => !ids.has(x.member_id))) fail("Unknown member");
    if (row.kind === "transfer") {
      if (splits.length !== 1) fail("A transfer has exactly one recipient");
      if (splits[0].member_id === row.paid_by) fail("A transfer needs two different members");
    }
  }

  private writeExpense(snap: ExpenseSnap) {
    this.assertValid(snap);
    const { row, splits } = snap;
    this.sql.exec(
      `INSERT OR REPLACE INTO expenses (id, kind, description, amount, currency, fx_rate, fx_source,
        amount_base, paid_by, split_mode, date, category, notes, created_at, updated_at, created_by, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.kind,
      row.description,
      row.amount,
      row.currency,
      row.fx_rate,
      row.fx_source,
      row.amount_base,
      row.paid_by,
      row.split_mode,
      row.date,
      row.category,
      row.notes,
      row.created_at,
      row.updated_at,
      row.created_by,
      row.deleted_at,
    );
    this.sql.exec("DELETE FROM splits WHERE expense_id = ?", row.id);
    for (const s of splits) {
      this.sql.exec(
        "INSERT INTO splits (expense_id, member_id, input, owed) VALUES (?, ?, ?, ?)",
        row.id,
        s.member_id,
        s.input,
        s.owed,
      );
    }
  }

  /** A cached rate, or NeedRate so `transact` loads it and retries. Never awaits. */
  private fxRate(from: string, to: string, date: string): number {
    const rate = this.fxCache.get(`${from}${to}${date}`);
    if (rate === undefined) throw new NeedRate(from, to, date);
    return rate;
  }

  /**
   * Fetch an ECB rate. Only the provider confirming it has no such rate (a 404, or a
   * well-formed answer without that currency) is the caller's to fix: 400, pass fx_rate.
   * Every other failure (no connection, 5xx, 403, a body cut off, garbled or holding a rate
   * that isn't a positive number) is about the
   * provider, not the expense: 503, so clients keep the write and retry.
   */
  private async loadRate(from: string, to: string, date: string): Promise<void> {
    const day = date >= today() ? "latest" : date;
    const hint = `pass fx_rate (units of ${to} per 1 ${from})`;
    const unavailable = (why: string) => new ApiError(503, `The exchange-rate service ${why}; retry later or ${hint}`);
    const noRate = () => new ApiError(400, `No published exchange rate for ${from}->${to} on ${date}; ${hint}`);
    let res: Response;
    let body: unknown;
    try {
      // The timeout covers reading the body too.
      res = await fetch(`${this.env.FX_API}/${day}?base=${from}&symbols=${to}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 404) throw noRate();
      if (!res.ok) throw unavailable(`returned ${res.status}`);
      body = await res.json();
    } catch (e) {
      throw e instanceof ApiError ? e : unavailable("could not be reached or sent an unreadable response");
    }
    const rates = (body as { rates?: unknown } | null)?.rates;
    if (!rates || typeof rates !== "object") throw unavailable("sent an unexpected response");
    if (!Object.hasOwn(rates, to)) throw noRate();
    // A rate that is there but isn't a usable number ("0.9", 0, 1e999) is a broken response.
    const rate = (rates as Record<string, unknown>)[to];
    if (typeof rate !== "number" || !Number.isFinite(rate) || !(rate > 0)) {
      throw unavailable("sent an invalid rate");
    }
    this.fxCache.set(`${from}${to}${date}`, rate);
  }

  /** Validate input and compute the stored form of an expense (new or edited). */
  private buildExpense(
    input: {
      kind?: "expense" | "transfer";
      description?: string;
      amount?: string | number;
      currency?: string;
      /** null: use the ECB rate, dropping a manual one. */
      fx_rate?: number | null;
      paid_by?: string;
      /** Transfers only: who received the money. */
      to?: string;
      split?: SplitInput;
      date?: string;
      category?: string | null;
      notes?: string | null;
    },
    ctx: Ctx,
    existing?: ExpenseSnap,
  ): ExpenseSnap {
    const prev = existing?.row;
    const base = this.base;
    const all = this.members();
    const kind = input.kind ?? prev?.kind ?? "expense";
    const cur = input.currency ?? prev?.currency ?? base;
    minorUnits(cur);
    const date = input.date ?? prev?.date ?? today();
    if (Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
      throw new ApiError(400, `Invalid date "${date}"`);
    }

    if (prev && input.currency && input.currency !== prev.currency && input.amount === undefined) {
      throw new ApiError(400, "Give `amount` too when changing the currency");
    }
    const amount = input.amount !== undefined ? parseAmount(input.amount, cur) : prev!.amount;
    if (!(amount > 0)) throw new ApiError(400, "Amount must be greater than zero");

    let fx_rate = 1;
    let fx_source = "same";
    if (cur !== base) {
      // A manual rate is part of the expense: it stays until the currency changes or the
      // caller replaces or clears it. An ECB rate is the rate for the date, so it follows it.
      if (input.fx_rate) {
        fx_rate = input.fx_rate;
        fx_source = "manual";
      } else if (
        input.fx_rate !== null &&
        prev &&
        prev.currency === cur &&
        (prev.fx_source === "manual" || prev.date === date)
      ) {
        fx_rate = prev.fx_rate;
        fx_source = prev.fx_source;
      } else {
        fx_rate = this.fxRate(cur, base, date);
        fx_source = "ecb";
      }
    }
    const payer = input.paid_by ? this.resolveMember(input.paid_by, all) : null;
    const paid_by = payer?.id ?? prev?.paid_by;
    if (!paid_by) throw new ApiError(400, "`paid_by` is required");

    // Normalize the split to [{member_id, input}] where exact inputs are minor units of `cur`.
    let mode: ExpenseRow["split_mode"];
    let entries: { member_id: string; input: number }[];
    const split = input.split;
    if (kind === "transfer") {
      if (split) throw new ApiError(400, "A transfer has no split; set `to` to change who received the money");
      const to = input.to ? this.resolveMember(input.to, all).id : existing?.splits[0]?.member_id;
      if (!to) throw new ApiError(400, "`to` is required for a transfer");
      mode = "exact";
      entries = [{ member_id: to, input: amount }];
    } else if (input.to) {
      throw new ApiError(400, "`to` only applies to transfers");
    } else if (split) {
      mode = split.mode;
      const pairs: [string, number][] =
        split.mode === "equal"
          ? (split.members ?? all.filter((m) => !m.archived).map((m) => m.id)).map((r) => [r, 1])
          : split.mode === "shares"
            ? Object.entries(split.shares)
            : Object.entries(split.amounts).map(([r, a]) => [r, parseAmount(a, cur)]);
      const seen = new Set<string>();
      entries = pairs.map(([ref, value]) => {
        const m = this.resolveMember(ref, all);
        if (seen.has(m.id)) throw new ApiError(400, `${m.name} appears twice in the split`);
        seen.add(m.id);
        if (value < 0) throw new ApiError(400, `Negative split for ${m.name}`);
        return { member_id: m.id, input: value };
      });
    } else if (existing) {
      mode = prev!.split_mode;
      entries = existing.splits.map(({ member_id, input }) => ({ member_id, input }));
    } else {
      mode = "equal";
      entries = all.filter((m) => !m.archived).map((m) => ({ member_id: m.id, input: 1 }));
    }
    if (entries.length === 0) throw new ApiError(400, "The split has no members");
    if (mode === "exact") {
      const sum = entries.reduce((a, e) => a + e.input, 0);
      if (sum !== amount) {
        throw new ApiError(
          400,
          `Exact split adds up to ${formatAmount(sum, cur)} but the amount is ${formatAmount(amount, cur)} ${cur}`,
        );
      }
    }
    const position = new Map(all.map((m) => [m.id, m.position]));
    entries.sort((a, b) => position.get(a.member_id)! - position.get(b.member_id)!);

    // The converted amount and each person's share are derived once, when the expense's
    // financial inputs are set, and then kept as stored. If the inputs are unchanged (an
    // edit to the notes, say), reuse them: recomputing would let a change in rounding or
    // allocation rules silently rewrite history and everyone's balances.
    const prevOwed = new Map(existing?.splits.map((x) => [x.member_id, x]) ?? []);
    const unchanged =
      !!prev &&
      prev.amount === amount &&
      prev.currency === cur &&
      prev.fx_rate === fx_rate &&
      prev.split_mode === mode &&
      entries.length === prevOwed.size &&
      entries.every((e) => prevOwed.get(e.member_id)?.input === e.input);
    const amount_base = unchanged ? prev!.amount_base : convert(amount, cur, base, fx_rate);
    if (amount_base <= 0) throw new ApiError(400, "Amount is too small after currency conversion");
    const owed = unchanged
      ? entries.map((e) => prevOwed.get(e.member_id)!.owed)
      : allocate(
          amount_base,
          entries.map((e) => e.input),
        );

    const at = now();
    const description = (input.description ?? prev?.description ?? "").trim();
    if (!description) throw new ApiError(400, "`description` is required");
    return {
      row: {
        id: prev?.id ?? newId("x"),
        kind,
        description,
        amount,
        currency: cur,
        fx_rate,
        fx_source,
        amount_base,
        paid_by,
        split_mode: mode,
        date,
        category: input.category !== undefined ? input.category : prev?.category ?? null,
        notes: input.notes !== undefined ? input.notes : prev?.notes ?? null,
        created_at: prev?.created_at ?? at,
        updated_at: at,
        created_by: prev?.created_by ?? ctx.actor,
        deleted_at: prev?.deleted_at ?? null,
      },
      splits: entries.map((e, i) => ({ ...e, owed: owed[i] })),
    };
  }

  private expenseOut({ row, splits }: ExpenseSnap, names = this.nameMap()) {
    const base = this.base;
    const member = (id: string) => ({ id, name: names.get(id) ?? "?" });
    return {
      id: row.id,
      kind: row.kind,
      description: row.description,
      amount: formatAmount(row.amount, row.currency),
      currency: row.currency,
      ...(row.currency !== base && {
        fx_rate: row.fx_rate,
        fx_source: row.fx_source,
        amount_in_group_currency: formatAmount(row.amount_base, base),
      }),
      paid_by: member(row.paid_by),
      split: {
        mode: row.split_mode,
        members: splits.map((s) => ({
          ...member(s.member_id),
          ...(row.split_mode === "shares" && { shares: s.input }),
          ...(row.split_mode === "exact" && { amount: formatAmount(s.input, row.currency) }),
          owes: formatAmount(s.owed, base),
        })),
      },
      date: row.date,
      category: row.category,
      notes: row.notes,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      ...(row.deleted_at && { deleted_at: row.deleted_at }),
    };
  }

  private nameMap() {
    return new Map(this.members().map((m) => [m.id, m.name]));
  }

  private describeExpense({ row }: ExpenseSnap, names = this.nameMap()) {
    const amt = `${formatAmount(row.amount, row.currency)} ${row.currency}`;
    return row.kind === "transfer"
      ? `${names.get(row.paid_by)} paid back ${amt}`
      : `"${row.description}" ${amt} paid by ${names.get(row.paid_by)}`;
  }

  // ---------- balances ----------

  private balances() {
    const rows = this.sql
      .exec<{ id: string; name: string; archived: number; paid: number; owed: number; spent: number; share: number }>(
        `SELECT m.id, m.name, m.archived,
          COALESCE((SELECT SUM(e.amount_base) FROM expenses e
                    WHERE e.paid_by = m.id AND e.deleted_at IS NULL), 0) AS paid,
          COALESCE((SELECT SUM(s.owed) FROM splits s JOIN expenses e ON e.id = s.expense_id
                    WHERE s.member_id = m.id AND e.deleted_at IS NULL), 0) AS owed,
          COALESCE((SELECT SUM(e.amount_base) FROM expenses e
                    WHERE e.paid_by = m.id AND e.deleted_at IS NULL AND e.kind = 'expense'), 0) AS spent,
          COALESCE((SELECT SUM(s.owed) FROM splits s JOIN expenses e ON e.id = s.expense_id
                    WHERE s.member_id = m.id AND e.deleted_at IS NULL AND e.kind = 'expense'), 0) AS share
         FROM members m ORDER BY m.position`,
      )
      .toArray();
    return rows.map((r) => ({ ...r, balance: r.paid - r.owed }));
  }

  // ---------- operations ----------

  private handlers: Handlers = {
    get_group: () => {
      const base = this.base;
      const balances = this.balances();
      const stats = this.sql
        .exec<{ n: number; total: number }>(
          "SELECT COUNT(*) AS n, COALESCE(SUM(amount_base), 0) AS total FROM expenses WHERE deleted_at IS NULL AND kind = 'expense'",
        )
        .one();
      return {
        id: this.meta("gid"),
        name: this.meta("name"),
        currency: base,
        created_at: this.meta("created_at"),
        members: balances.map((b) => ({
          id: b.id,
          name: b.name,
          archived: !!b.archived,
          balance: formatAmount(b.balance, base),
        })),
        expense_count: stats.n,
        total_spent: formatAmount(stats.total, base),
      };
    },

    update_group: (args, ctx) => {
      const before = { name: this.meta("name"), currency: this.base };
      if (args.currency && args.currency !== before.currency) {
        minorUnits(args.currency);
        const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM expenses").one().n;
        if (n > 0) throw new ApiError(409, "Cannot change the currency of a group that has expenses");
      }
      const after = { name: args.name ?? before.name, currency: args.currency ?? before.currency };
      this.setMeta("name", after.name);
      this.setMeta("currency", after.currency);
      this.log(ctx.actor, "update_group", "group", null, `Updated group settings`, before, after);
      return this.handlers.get_group({}, ctx);
    },

    add_member: (args, ctx) => {
      this.assertUniqueName(args.name);
      const pos = this.sql.exec<{ p: number }>("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM members").one().p;
      const m: MemberRow = { id: newId("m"), name: args.name.trim(), archived: 0, position: pos, created_at: now() };
      this.writeMember(m);
      this.log(ctx.actor, "add_member", "member", m.id, `Added ${m.name}`, null, m);
      return { id: m.id, name: m.name, archived: false };
    },

    update_member: (args, ctx) => {
      const before = this.resolveMember(args.member);
      if (args.name) this.assertUniqueName(args.name, before.id);
      const after: MemberRow = {
        ...before,
        name: args.name?.trim() ?? before.name,
        archived: args.archived === undefined ? before.archived : args.archived ? 1 : 0,
      };
      this.writeMember(after);
      this.log(ctx.actor, "update_member", "member", after.id, `Updated ${after.name}`, before, after);
      return { id: after.id, name: after.name, archived: !!after.archived };
    },

    list_expenses: (args) => {
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (!args.include_deleted) where.push("e.deleted_at IS NULL");
      if (args.kind) where.push("e.kind = ?"), params.push(args.kind);
      if (args.from) where.push("e.date >= ?"), params.push(args.from);
      if (args.to) where.push("e.date <= ?"), params.push(args.to);
      if (args.q) {
        const like = `%${args.q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
        where.push(
          "(e.description LIKE ? ESCAPE '\\' OR e.category LIKE ? ESCAPE '\\' OR e.notes LIKE ? ESCAPE '\\')",
        );
        params.push(like, like, like);
      }
      if (args.member) {
        const m = this.resolveMember(args.member);
        where.push(
          "(e.paid_by = ? OR EXISTS (SELECT 1 FROM splits s WHERE s.expense_id = e.id AND s.member_id = ?))",
        );
        params.push(m.id, m.id);
      }
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = this.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM expenses e ${clause}`, ...params)
        .one().n;
      const limit = args.limit ?? 50;
      const offset = args.offset ?? 0;
      const rows = this.sql
        .exec<ExpenseRow>(
          `SELECT e.* FROM expenses e ${clause} ORDER BY e.date DESC, e.created_at DESC LIMIT ? OFFSET ?`,
          ...params,
          limit,
          offset,
        )
        .toArray();
      const names = this.nameMap();
      const items = rows.map((row) =>
        this.expenseOut(
          {
            row,
            splits: this.sql
              .exec<SplitRow>(SPLITS_IN_ORDER, row.id)
              .toArray(),
          },
          names,
        ),
      );
      return { total, offset, items };
    },

    get_expense: (args) => this.expenseOut(this.mustLoadExpense(args.id)),

    add_expense: (args, ctx) => {
      const snap = this.buildExpense({ ...args, kind: "expense" }, ctx);
      this.writeExpense(snap);
      this.log(ctx.actor, "add_expense", "expense", snap.row.id, `Added ${this.describeExpense(snap)}`, null, snap);
      return this.expenseOut(snap);
    },

    update_expense: (args, ctx) => {
      const before = this.mustLoadExpense(args.id);
      if (before.row.deleted_at) throw new ApiError(409, "This expense is deleted; `undo` its deletion first");
      const after = this.buildExpense(args, ctx, before);
      this.writeExpense(after);
      this.log(ctx.actor, "update_expense", "expense", after.row.id, `Edited ${this.describeExpense(after)}`, before, after);
      return this.expenseOut(after);
    },

    delete_expense: (args, ctx) => {
      const before = this.mustLoadExpense(args.id);
      if (before.row.deleted_at) return { id: args.id, deleted: true };
      const after: ExpenseSnap = { ...before, row: { ...before.row, deleted_at: now() } };
      this.writeExpense(after);
      const seq = this.log(ctx.actor, "delete_expense", "expense", args.id, `Deleted ${this.describeExpense(before)}`, before, after);
      return { id: args.id, deleted: true, undo_seq: seq };
    },

    add_transfer: (args, ctx) => {
      const all = this.members();
      const from = this.resolveMember(args.from, all);
      const to = this.resolveMember(args.to, all);
      const snap = this.buildExpense(
        {
          kind: "transfer",
          description: args.description || `${from.name} → ${to.name}`,
          amount: args.amount,
          currency: args.currency,
          fx_rate: args.fx_rate,
          paid_by: from.id,
          to: to.id,
          date: args.date,
        },
        ctx,
      );
      this.writeExpense(snap);
      this.log(ctx.actor, "add_transfer", "expense", snap.row.id, `Recorded: ${this.describeExpense(snap)} to ${to.name}`, null, snap);
      return this.expenseOut(snap);
    },

    get_balances: () => {
      const base = this.base;
      return {
        currency: base,
        members: this.balances().map((b) => ({
          id: b.id,
          name: b.name,
          balance: formatAmount(b.balance, base),
          paid_for_expenses: formatAmount(b.spent, base),
          share_of_expenses: formatAmount(b.share, base),
        })),
      };
    },

    settle_up: () => {
      const base = this.base;
      const bal = this.balances();
      const names = new Map(bal.map((b) => [b.id, b.name]));
      const transfers = settle(Object.fromEntries(bal.map((b) => [b.id, b.balance])));
      return {
        currency: base,
        transfers: transfers.map((t) => ({
          from: { id: t.from, name: names.get(t.from) },
          to: { id: t.to, name: names.get(t.to) },
          amount: formatAmount(t.amount, base),
        })),
        hint: transfers.length
          ? "Record each one with add_transfer once the money has been sent."
          : "Everyone is settled up.",
      };
    },

    get_log: (args) => {
      const rows = this.sql
        .exec<{ seq: number; at: string; actor: string; op: string; entity: string; entity_id: string | null; summary: string; before: string | null; after: string | null }>(
          `SELECT * FROM log WHERE seq < ? ORDER BY seq DESC LIMIT ? OFFSET ?`,
          args.before ?? Number.MAX_SAFE_INTEGER,
          args.limit ?? 50,
          args.offset ?? 0,
        )
        .toArray();
      return {
        items: rows.map(({ before, after, ...r }) => ({
          ...r,
          ...(args.verbose && {
            before: before && JSON.parse(before),
            after: after && JSON.parse(after),
          }),
        })),
      };
    },

    undo: (args, ctx) => {
      const entry = this.sql
        .exec<{ seq: number; entity: string; entity_id: string | null; summary: string; before: string | null }>(
          "SELECT seq, entity, entity_id, summary, before FROM log WHERE seq = ?",
          args.seq,
        )
        .toArray()[0];
      if (!entry) throw new ApiError(404, `No log entry #${args.seq}`);
      const later = this.sql
        .exec<{ seq: number }>(
          "SELECT seq FROM log WHERE seq > ? AND entity = ? AND entity_id IS ? ORDER BY seq",
          entry.seq,
          entry.entity,
          entry.entity_id,
        )
        .toArray()
        .map((r) => r.seq);
      const before = entry.before ? JSON.parse(entry.before) : null;
      const summary = `Undid #${entry.seq} (${entry.summary})`;
      let seq: number;

      if (entry.entity === "expense") {
        const current = this.mustLoadExpense(entry.entity_id!);
        const target: ExpenseSnap = before ?? { ...current, row: { ...current.row, deleted_at: now() } };
        target.row.updated_at = now();
        this.writeExpense(target);
        seq = this.log(ctx.actor, "undo", "expense", entry.entity_id, summary, current, target);
      } else if (entry.entity === "member") {
        const current = this.resolveMember(entry.entity_id!);
        const target: MemberRow = before ?? { ...current, archived: 1 };
        if (target.name !== current.name) this.assertUniqueName(target.name, target.id);
        this.writeMember(target);
        seq = this.log(ctx.actor, "undo", "member", entry.entity_id, summary, current, target);
      } else if (entry.entity === "group" && before) {
        const current = { name: this.meta("name"), currency: this.base };
        if (before.currency !== current.currency) {
          const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM expenses").one().n;
          if (n > 0) throw new ApiError(409, "Cannot restore the old currency now that the group has expenses");
        }
        this.setMeta("name", before.name);
        this.setMeta("currency", before.currency);
        seq = this.log(ctx.actor, "undo", "group", null, summary, current, before);
      } else {
        throw new ApiError(400, `Log entry #${entry.seq} cannot be undone`);
      }
      return {
        undone: entry.seq,
        seq,
        ...(later.length && {
          warning: `This also discarded later changes to the same item: ${later.map((s) => "#" + s).join(", ")}`,
        }),
      };
    },

    list_keys: () => ({
      items: this.sql
        .exec<TokenRow>("SELECT * FROM tokens WHERE role = 'agent' ORDER BY created_at DESC")
        .toArray()
        .map(({ hash, role, ...t }) => t),
    }),

    create_key: (args, ctx) => {
      const id = newId("k");
      const { secret, hash } = ctx.prepared as { secret: string; hash: string };
      this.sql.exec(
        "INSERT INTO tokens (id, label, role, hash, created_at) VALUES (?, ?, 'agent', ?, ?)",
        id,
        args.label,
        hash,
        now(),
      );
      this.log(ctx.actor, "create_key", "key", id, `Created agent key "${args.label}"`, null, null);
      const key = `qck_${this.meta("gid")}.${secret}`;
      return {
        id,
        label: args.label,
        key,
        mcp_url: `${ctx.origin}/mcp`,
        note: "Shown once. Send it as `Authorization: Bearer <key>`.",
      };
    },

    revoke_key: (args, ctx) => {
      const t = this.sql
        .exec<TokenRow>("SELECT * FROM tokens WHERE id = ? AND role = 'agent'", args.id)
        .toArray()[0];
      if (!t) throw new ApiError(404, `No agent key "${args.id}"`);
      this.sql.exec("UPDATE tokens SET revoked_at = ? WHERE id = ?", now(), t.id);
      this.log(ctx.actor, "revoke_key", "key", t.id, `Revoked agent key "${t.label}"`, null, null);
      return { id: t.id, revoked: true };
    },
  };
}
