// Every operation the app supports, defined once. REST routes, the generic
// /api/rpc endpoint, the MCP tool list and the PWA all go through these.
import { z } from "zod";

const amount = z
  .union([z.string(), z.number()])
  .describe(
    'Decimal amount in major units, e.g. "12.50". A number is taken exactly as written, up to 15 significant digits; send longer amounts as strings.',
  );
const currency = z
  .string()
  .regex(/^[A-Z]{3}$/, "ISO 4217 code, e.g. EUR")
  .describe("ISO 4217 currency code, e.g. EUR");
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
  .describe("Date as YYYY-MM-DD");
const memberRef = z.string().min(1).describe("Member id or member name (case-insensitive)");
const idempotencyKey = z
  .string()
  .max(200)
  .optional()
  .describe("Optional. Retrying with the same key returns the first result instead of writing twice.");

export const split = z
  .discriminatedUnion("mode", [
    z.strictObject({
      mode: z.literal("equal"),
      members: z
        .array(memberRef)
        .min(1)
        .optional()
        .describe("Who shares the cost equally. Omit for all active members."),
    }),
    z.strictObject({
      mode: z.literal("shares"),
      shares: z
        .record(z.string(), z.number().nonnegative())
        .describe('Member (id or name) -> weight, e.g. {"Alice": 2, "Bob": 1}'),
    }),
    z.strictObject({
      mode: z.literal("exact"),
      amounts: z
        .record(z.string(), amount)
        .describe("Member (id or name) -> amount in the expense currency. Must sum to the total."),
    }),
  ])
  .describe("How the cost is shared. Defaults to equal between all active members.");

export type SplitInput = z.infer<typeof split>;

const expenseFields = {
  description: z.string().min(1).max(200),
  amount,
  currency: currency.optional().describe("Defaults to the group currency"),
  fx_rate: z
    .number()
    .positive()
    .optional()
    .describe(
      "Units of group currency per 1 unit of `currency`. Omit to fetch the ECB rate for the expense date.",
    ),
  paid_by: memberRef.describe("Who paid (member id or name)"),
  split: split.optional(),
  date: date.optional().describe("Defaults to today (UTC)"),
  category: z.string().max(50).optional(),
  notes: z.string().max(1000).optional(),
};

const listParams = {
  limit: z.number().int().min(1).max(500).optional().describe("Default 50"),
  offset: z.number().int().min(0).optional(),
};

export interface OpDef<S extends z.ZodObject = z.ZodObject> {
  description: string;
  input: S;
  write: boolean;
  /** Only the group's share link (the people) can do this, not agent keys. */
  ownerOnly?: boolean;
  /** Response fields holding credentials: never stored, so idempotent replays return null. */
  secretFields?: readonly string[];
}

function op<S extends z.ZodObject>(def: OpDef<S>): OpDef<S> {
  return def;
}

export const OPS = {
  get_group: op({
    description: "Group name, currency, members and totals. Start here to learn member ids and names.",
    input: z.strictObject({}),
    write: false,
  }),
  get_snapshot: op({
    description:
      "Everything at once, as of one version: the group, balances, settle-up suggestions and every expense that isn't deleted.",
    input: z.strictObject({}),
    write: false,
  }),
  update_group: op({
    description: "Rename the group, or change its currency (only while it has no expenses).",
    input: z.strictObject({
      name: z.string().min(1).max(100).optional(),
      currency: currency.optional(),
      idempotency_key: idempotencyKey,
    }),
    write: true,
  }),
  add_member: op({
    description: "Add a person to the group.",
    input: z.strictObject({ name: z.string().min(1).max(60), idempotency_key: idempotencyKey }),
    write: true,
  }),
  update_member: op({
    description:
      "Rename a member, or archive one so they no longer appear in default splits (history is kept).",
    input: z.strictObject({
      member: memberRef,
      name: z.string().min(1).max(60).optional(),
      archived: z.boolean().optional(),
      idempotency_key: idempotencyKey,
    }),
    write: true,
  }),
  list_expenses: op({
    description:
      "Search expenses and transfers, newest first. Filter by text, member involved, date range or kind.",
    input: z.strictObject({
      q: z.string().optional().describe("Text to match in description, category or notes"),
      member: memberRef.optional().describe("Only items this member paid for or shares in"),
      from: date.optional().describe("On or after this date"),
      to: date.optional().describe("On or before this date"),
      kind: z.enum(["expense", "transfer"]).optional(),
      include_deleted: z.boolean().optional(),
      ...listParams,
    }),
    write: false,
  }),
  get_expense: op({
    description: "One expense or transfer with its full split.",
    input: z.strictObject({ id: z.string() }),
    write: false,
  }),
  add_expense: op({
    description:
      "Record an expense: who paid, how much, and how it is shared. Amounts can be in any currency; they are converted to the group currency.",
    input: z.strictObject({ ...expenseFields, idempotency_key: idempotencyKey }),
    write: true,
  }),
  update_expense: op({
    description:
      "Change any fields of an expense or transfer. Fields you omit stay as they are. Give `split` again if you change the amount of an exact split.",
    input: z.strictObject({
      id: z.string(),
      description: expenseFields.description.optional(),
      amount: amount.optional(),
      currency: expenseFields.currency,
      fx_rate: z
        .number()
        .positive()
        .nullable()
        .optional()
        .describe(
          "Units of group currency per 1 unit of `currency`. Omitted: a rate you set earlier is kept while the currency stays the same, and an ECB rate follows the expense date. null: use the ECB rate for the expense date.",
        ),
      paid_by: memberRef.optional().describe("Who paid; for a transfer, who sent the money"),
      to: memberRef.optional().describe("Transfers only: who received the money"),
      split: split.optional().describe("Expenses only. How the cost is shared."),
      date: date.optional(),
      category: z.string().max(50).nullable().optional(),
      notes: z.string().max(1000).nullable().optional(),
      idempotency_key: idempotencyKey,
    }),
    write: true,
  }),
  delete_expense: op({
    description: "Delete an expense or transfer. It can be restored with `undo`.",
    input: z.strictObject({ id: z.string(), idempotency_key: idempotencyKey }),
    write: true,
  }),
  add_transfer: op({
    description: "Record money one member gave another to pay back (a settlement).",
    input: z.strictObject({
      from: memberRef.describe("Who sent the money"),
      to: memberRef.describe("Who received it"),
      amount,
      currency: expenseFields.currency,
      fx_rate: expenseFields.fx_rate,
      date: date.optional(),
      description: z.string().max(200).optional(),
      expect_balances: z
        .record(z.string(), amount)
        .optional()
        .describe(
          "Only record it if these members' balances (member id or name -> amount in the group currency) are still exactly these; otherwise fail with 409. Each settle_up suggestion comes with its own, so a suggestion acted on twice (by two people, say) is recorded once.",
        ),
      idempotency_key: idempotencyKey,
    }),
    write: true,
  }),
  get_balances: op({
    description:
      "Each member's balance in the group currency. Positive: the group owes them; negative: they owe the group.",
    input: z.strictObject({}),
    write: false,
  }),
  settle_up: op({
    description: "The fewest transfers that would bring every balance to zero.",
    input: z.strictObject({}),
    write: false,
  }),
  get_log: op({
    description: "History of every change, newest first, with who made it. Use a `seq` with `undo`.",
    input: z.strictObject({
      before: z.number().int().optional().describe("Only entries with seq lower than this"),
      verbose: z.boolean().optional().describe("Include before/after snapshots"),
      ...listParams,
    }),
    write: false,
  }),
  undo: op({
    description:
      "Revert one change from the log (restores the expense, member or group to how it was before). Undo is itself logged, so it can be undone.",
    input: z.strictObject({ seq: z.number().int(), idempotency_key: idempotencyKey }),
    write: true,
  }),
  list_keys: op({
    description: "List agent API keys for this group.",
    input: z.strictObject({}),
    write: false,
    ownerOnly: true,
  }),
  create_key: op({
    description: "Create an agent API key. The key is shown once.",
    input: z.strictObject({ label: z.string().min(1).max(60) }),
    write: true,
    ownerOnly: true,
    secretFields: ["key"],
  }),
  revoke_key: op({
    description: "Revoke an agent API key.",
    input: z.strictObject({ id: z.string() }),
    write: true,
    ownerOnly: true,
  }),
} as const;

export type OpName = keyof typeof OPS;
/** An op's arguments after validation, defaults applied: what a handler gets. */
export type OpArgs<N extends OpName> = z.infer<(typeof OPS)[N]["input"]>;
/** An op's arguments as a caller sends them. */
export type OpInput<N extends OpName> = z.input<(typeof OPS)[N]["input"]>;

export function isOp(name: string): name is OpName {
  return Object.hasOwn(OPS, name);
}

/** JSON Schema for an op's input, for MCP tools/list and /api docs. */
export function jsonSchema(name: OpName): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(OPS[name].input, { io: "input" }) as Record<
    string,
    unknown
  >;
  return rest;
}
