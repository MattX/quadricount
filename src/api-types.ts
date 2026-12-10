// What each operation returns: the handlers in src/group.ts are typed against these, and the
// PWA reads them. Types only, so the client imports them without any server code.
import type { OpName } from "./ops.ts";

export interface Ref {
  id: string;
  name: string;
}

export interface MemberInfo extends Ref {
  archived: boolean;
}

export interface Member extends MemberInfo {
  balance: string;
}

export interface Group {
  id: string;
  name: string;
  currency: string;
  created_at: string;
  members: Member[];
  expense_count: number;
  total_spent: string;
}

export type SplitMode = "equal" | "shares" | "exact";

export interface SplitMember extends Ref {
  shares?: number;
  amount?: string;
  owes: string;
}

export interface Expense {
  id: string;
  kind: "expense" | "transfer";
  description: string;
  amount: string;
  currency: string;
  /** Present when `currency` isn't the group currency. */
  fx_rate?: number;
  fx_source?: string;
  amount_in_group_currency?: string;
  paid_by: Ref;
  split: { mode: SplitMode; members: SplitMember[] };
  date: string;
  category: string | null;
  notes: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  deleted_at?: string;
}

export interface ExpenseList {
  total: number;
  offset: number;
  items: Expense[];
}

export interface Balances {
  currency: string;
  members: (Ref & { balance: string; paid_for_expenses: string; share_of_expenses: string })[];
}

export interface SettleUp {
  currency: string;
  transfers: {
    from: Ref;
    to: Ref;
    amount: string;
    /** The two members' balances this suggestion is based on: pass them to add_transfer. */
    expect_balances: Record<string, string>;
  }[];
  hint: string;
}

export interface LogEntry {
  seq: number;
  at: string;
  actor: string;
  op: string;
  entity: string;
  entity_id: string | null;
  summary: string;
  /** With `verbose` only. */
  before?: unknown;
  after?: unknown;
}

export interface AgentKey {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface NewKey {
  id: string;
  label: string;
  key: string;
  mcp_url: string;
  note: string;
}

/**
 * The whole group as of one version: everything the PWA shows except the log and keys.
 * Writes can return it too (see `X-Snapshot` in src/index.ts), read in the same
 * transaction, so a client goes straight from "waiting to sync" to showing the write.
 */
export interface Snapshot {
  group: Group;
  balances: Balances;
  settle_up: SettleUp;
  /** Every expense and transfer that isn't deleted, newest first. */
  expenses: Expense[];
}

/** Every operation's result. */
export interface OpResults {
  get_group: Group;
  get_snapshot: Snapshot;
  update_group: Group;
  add_member: MemberInfo;
  update_member: MemberInfo;
  list_expenses: ExpenseList;
  get_expense: Expense;
  add_expense: Expense;
  update_expense: Expense;
  delete_expense: { id: string; deleted: true; undo_seq?: number };
  add_transfer: Expense;
  get_balances: Balances;
  settle_up: SettleUp;
  get_log: { items: LogEntry[] };
  undo: { undone: number; seq: number; warning?: string };
  list_keys: { items: AgentKey[] };
  create_key: NewKey;
  revoke_key: { id: string; revoked: true };
}

export type OpResult<N extends OpName> = OpResults[N];
