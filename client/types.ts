// Shapes of the API responses the app reads (see src/group.ts for the source of truth).

export interface Ref {
  id: string;
  name: string;
}

export interface Member extends Ref {
  archived: boolean;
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
  members: (Ref & { balance: string })[];
}

export interface SettleUp {
  currency: string;
  transfers: { from: Ref; to: Ref; amount: string }[];
}

export interface LogEntry {
  seq: number;
  at: string;
  actor: string;
  op: string;
  summary: string;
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
}
