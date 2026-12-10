// One Durable Object per group. It owns the group's SQLite database, so all writes
// to a group are serialized and consistent. Every operation goes through `call`.
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import type { OpResults, Snapshot } from "./api-types.ts";
import { ApiError } from "./errors.ts";
import { FxRates, NeedRate } from "./fx.ts";
import {
  assertValid,
  buildExpense,
  describeExpense,
  expenseOut,
  resolveMember,
  type ExpenseRow,
  type ExpenseSnap,
  type MemberRow,
  type SplitRow,
  type WriteContext,
} from "./model.ts";
import { MoneyError, formatAmount, minorUnits, parseAmount, settle } from "./money.ts";
import { OPS, isOp, type OpArgs, type OpName } from "./ops.ts";
import { now } from "./time.ts";
import { hashSecret, newId, newSecret } from "./tokens.ts";

/**
 * `version`: the group's version (its latest log seq) that the result reflects.
 * `snapshot`: the group as of that version, when the caller asked for it.
 */
export type Result<T = unknown> =
  | { ok: true; data: T; version?: number; snapshot?: Snapshot }
  | { ok: false; status: number; error: string; details?: unknown; version?: number };

export interface CallOptions {
  idempotencyKey?: string;
  /** Display name the client claims (the PWA sends the member picked as "me"). */
  actor?: string;
  /** Public origin of the Worker, used to build URLs in responses. */
  origin?: string;
  /** Also return the group's snapshot, read along with the result (in a write's transaction). */
  snapshot?: boolean;
}

export const createGroupInput = z.object({
  name: z.string().min(1).max(100),
  currency: z.string().regex(/^[A-Z]{3}$/),
  members: z.array(z.string().min(1).max(60)).max(100).default([]),
});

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
type Handlers = { [N in OpName]: (args: OpArgs<N>, ctx: Ctx) => OpResults[N] };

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

export class GroupDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private changed = false;
  private fx: FxRates;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.fx = new FxRates(env.FX_API);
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

  /**
   * Run one operation on behalf of the holder of `secret`. The result carries the version
   * of the group it reflects: for a read, the state it read; for a write, the state that
   * includes it; for a refused write, the state it was refused against (so a client acting
   * on old data learns that it is). Clients compare versions to tell whether what they show
   * is current. Only callers who authenticated get one.
   */
  async call(secret: string, opName: string, raw: unknown, opts: CallOptions = {}): Promise<Result> {
    let version: number | undefined;
    let snapshot: Snapshot | undefined;
    let authenticated = false;
    const r = await this.guard(async () => {
      if (!this.initialized) throw new ApiError(404, "Group not found");
      const token = await this.authenticate(secret);
      authenticated = true;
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
      // Handlers are synchronous, so nothing changes between a result and what this reads.
      const seen = () => {
        version = this.version();
        if (opts.snapshot) snapshot = this.handlers.get_snapshot({}, ctx);
      };
      if (!def.write) {
        const data = handler(args, ctx);
        seen();
        return data;
      }

      ctx.prepared = await this.preparers[opName]?.();
      const idemKey = opts.idempotencyKey ?? (args.idempotency_key as string | undefined);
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
            seen(); // the first run's changes are in this version too
            return JSON.parse(hit.response);
          }
        }
        const result = handler(args, ctx);
        if (idemKey) {
          this.sql.exec(
            "INSERT INTO idempotency (key, op, response, at) VALUES (?, ?, ?, ?)",
            idemKey,
            opName,
            JSON.stringify(redact(result, def.secretFields)),
            now(),
          );
        }
        seen();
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
    if (r.ok) return { ...r, version, snapshot };
    return authenticated ? { ...r, version: this.version() } : r;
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
        if (e instanceof NeedRate && attempt < 4) {
          await this.fx.load(e.from, e.to, e.date);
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
    // The version now, so the client can tell whether what it loaded before connecting is
    // current; every change after this is announced by broadcast().
    pair[1].send(JSON.stringify({ type: "version", version: this.version() }));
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

  /** The group's version: the seq of its latest log entry. Every change is logged, so it moves on every change. */
  private version(): number {
    return this.sql.exec<{ s: number }>("SELECT COALESCE(MAX(seq), 0) AS s FROM log").one().s;
  }

  private broadcast() {
    const msg = JSON.stringify({ type: "version", version: this.version() });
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

  private writeExpense(snap: ExpenseSnap) {
    assertValid(snap, this.members());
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


  /** What building an expense needs from the group, as it is now. */
  private writeContext(ctx: Ctx): WriteContext {
    return {
      base: this.base,
      members: this.members(),
      rate: (from, to, date) => this.fx.get(from, to, date),
      actor: ctx.actor,
      at: now(),
    };
  }

  private nameMap() {
    return new Map(this.members().map((m) => [m.id, m.name]));
  }

  private present(snap: ExpenseSnap, names = this.nameMap()) {
    return expenseOut(snap, this.base, names);
  }

  private describe(snap: ExpenseSnap) {
    return describeExpense(snap, this.nameMap());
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

    get_snapshot: (_, ctx) => ({
      group: this.handlers.get_group({}, ctx),
      balances: this.handlers.get_balances({}, ctx),
      settle_up: this.handlers.settle_up({}, ctx),
      expenses: this.handlers.list_expenses({ limit: Number.MAX_SAFE_INTEGER }, ctx).items,
    }),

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
      const before = resolveMember(args.member, this.members());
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
        const m = resolveMember(args.member, this.members());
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
        this.present(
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

    get_expense: (args) => this.present(this.mustLoadExpense(args.id)),

    add_expense: (args, ctx) => {
      const snap = buildExpense({ ...args, kind: "expense" }, this.writeContext(ctx));
      this.writeExpense(snap);
      this.log(ctx.actor, "add_expense", "expense", snap.row.id, `Added ${this.describe(snap)}`, null, snap);
      return this.present(snap);
    },

    update_expense: (args, ctx) => {
      const before = this.mustLoadExpense(args.id);
      if (before.row.deleted_at) throw new ApiError(409, "This expense is deleted; `undo` its deletion first");
      const after = buildExpense(args, this.writeContext(ctx), before);
      this.writeExpense(after);
      this.log(ctx.actor, "update_expense", "expense", after.row.id, `Edited ${this.describe(after)}`, before, after);
      return this.present(after);
    },

    delete_expense: (args, ctx) => {
      const before = this.mustLoadExpense(args.id);
      if (before.row.deleted_at) return { id: args.id, deleted: true };
      const after: ExpenseSnap = { ...before, row: { ...before.row, deleted_at: now() } };
      this.writeExpense(after);
      const seq = this.log(ctx.actor, "delete_expense", "expense", args.id, `Deleted ${this.describe(before)}`, before, after);
      return { id: args.id, deleted: true, undo_seq: seq };
    },

    add_transfer: (args, ctx) => {
      const all = this.members();
      const from = resolveMember(args.from, all);
      const to = resolveMember(args.to, all);
      if (args.expect_balances) {
        // Checked in the same transaction as the write: of two people paying the same
        // suggestion at once, only the first is recorded.
        const base = this.base;
        const current = new Map(this.balances().map((b) => [b.id, b.balance]));
        for (const [ref, expected] of Object.entries(args.expect_balances)) {
          const m = resolveMember(ref, all);
          const now = current.get(m.id) ?? 0;
          if (now !== parseAmount(expected, base)) {
            throw new ApiError(
              409,
              `${m.name}'s balance is now ${formatAmount(now, base)} ${base}, not ${expected}: the group changed since this was suggested (maybe someone already recorded it). Check settle_up again.`,
            );
          }
        }
      }
      const snap = buildExpense(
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
        this.writeContext(ctx),
      );
      this.writeExpense(snap);
      this.log(ctx.actor, "add_transfer", "expense", snap.row.id, `Recorded: ${this.describe(snap)} to ${to.name}`, null, snap);
      return this.present(snap);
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
      const balance = new Map(bal.map((b) => [b.id, formatAmount(b.balance, base)]));
      const transfers = settle(Object.fromEntries(bal.map((b) => [b.id, b.balance])));
      return {
        currency: base,
        transfers: transfers.map((t) => ({
          // settle() only returns ids from `bal`.
          from: { id: t.from, name: names.get(t.from)! },
          to: { id: t.to, name: names.get(t.to)! },
          amount: formatAmount(t.amount, base),
          expect_balances: { [t.from]: balance.get(t.from)!, [t.to]: balance.get(t.to)! },
        })),
        hint: transfers.length
          ? "Record each one with add_transfer once the money has been sent, passing its expect_balances so it can't be recorded twice."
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
        const current = resolveMember(entry.entity_id!, this.members());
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
