# Quadricount

A Tricount-style shared-expenses app on Cloudflare Workers, built for both people and agents:

- **PWA**: groups, expenses, balances, settle-up. Works offline, updates live across phones, installable.
- **REST API** and **MCP server** over the same operations, with per-agent API keys.
- **Agent-safe writes**: idempotency keys, an audit log of every change, and `undo`.

No accounts. Like Tricount, a group is a secret link: anyone with the link can edit. Agents get their own revocable keys.

## Architecture

```
Browser PWA (client/)  ─┐
REST /api/*            ─┼─▶ Worker (Hono, src/index.ts) ─▶ Durable Object per group (src/group.ts)
MCP  /mcp              ─┘                                   └─ SQLite: members, expenses, splits,
                                                               log, tokens, idempotency
```

- **One Durable Object per group**, using its built-in SQLite. The object also holds the WebSocket connections that push live updates.
- **Every write is one synchronous transaction.** A Durable Object only serializes requests between `await`s, so write handlers never await. The idempotency check, the change, the log entry and the stored response all commit together. A write that needs an exchange rate it hasn't cached throws `NeedRate`: the transaction rolls back, the rate is fetched, and the write runs again from scratch. (`transact` in `src/group.ts`).
- **Invariants are checked on every expense write**, including `undo`: splits sum to the amount, and a transfer has exactly one recipient who isn't the sender.
- **`src/ops.ts`** defines every operation once (zod schema + description). REST routes, `POST /api/rpc/<op>`, the MCP tool list and `GET /api` docs are all generated from it. **`src/api-types.ts`** gives each operation's result type: the handlers are checked against it, and the PWA's calls are typed by both files, so client and server can't drift apart.
- **The expense rules are pure functions** in `src/model.ts` (building an expense from its input, choosing its rate, normalizing its split, the invariants), unit-tested. `src/group.ts` is the Durable Object around them: auth, transactions, SQL, live updates. Exchange rates are fetched and cached in `src/fx.ts`.
- **Converted amounts and shares are stored, not recomputed.** They're calculated when an expense's amount, currency, rate or split is set. Editing anything else (the description, notes, date with the same rate) keeps the stored figures, so a change to the rounding rules can never rewrite past balances.
- **The PWA is React** (`client/`), bundled by esbuild into `public/app.js` as wrangler's build step before every `dev` and `deploy`. Everything the group screens show comes from one snapshot of the group (`get_snapshot`: the group, balances, settle-up suggestions and every expense, all as of one version), kept per group in `client/store.ts` and saved on the device for offline use. Search filters it in the browser. The history and agent keys are the only other reads, fetched again whenever the group's version moves. Forms are local component state, so a refetch never touches what you're typing. The expense form's logic (arguments, changed fields, rate reset, split preview) is plain functions in `client/expenseForm.ts`, unit-tested.
- **The PWA sends every write through one outbox, in order within each group.** Writes go into an IndexedDB store that all tabs share, one record per write under an auto-increment key, indexed by group, each with its own idempotency key. Each group's writes are sent in key order, one tab at a time (a Web Lock per group). Network errors, 408, 429 and 5xx leave a write queued and stop that group's drain, so a later change can never overtake an earlier one. Other groups keep syncing. Other errors drop the write and tell the user. Edits send only the fields the user changed, so an edit made while an earlier one is still queued doesn't revert it. Amount, currency, rate and exact split amounts go together: if any changed, all are sent.
- **Everything the PWA shows is versioned.** A group's version is the seq of its latest log entry. Every response carries the version it reflects (`X-Group-Version`), and the WebSocket sends the current version on connecting and after each change. Whenever the client hears a version newer than its snapshot, it fetches a new one (again, if a newer version was heard while that was on its way), so a failed refetch is retried at the next version heard. Writes ask for the snapshot that includes them in their own response (`X-Snapshot: 1`, read in the write's transaction), and the outbox shows it before the write leaves the queue, so a write is always visible as waiting or as done, never neither. So "is this current?" and "does this include my write?" are answered by comparing versions, never by timing.
- **A settle-up suggestion is recorded once**, even if two people act on it at once. Each suggestion comes with the two balances it's based on (`expect_balances`), and `add_transfer` checks them in the same transaction as the write: if either changed, it's refused with 409. The refusal carries the group version, so the refused device's view refreshes.
- **Money** is stored in integer minor units (cents). Currency conversion and splitting use exact decimal arithmetic (BigInt), with half-up rounding and largest-remainder allocation, so splits always add up exactly (`src/money.ts`). The PWA imports the same `src/money.ts`, so split previews match what the server saves. Foreign-currency expenses are converted with a rate saved on the expense: either one you pass, or the ECB rate for that date from frankfurter.dev. A rate you pass stays with the expense until you change the currency or the rate (`fx_rate: null` goes back to ECB). An ECB rate follows the expense's date. Only frankfurter.dev confirming it has no rate for the pair (a 404, or an answer without that currency) fails the write with 400, asking for `fx_rate`. Any other provider failure (down, 403, a cut-off or unreadable response, a rate that isn't a positive number) is a retryable 503, and nothing is saved.
- **Tokens** look like `<groupId>.<secret>` (share link) or `qck_<groupId>.<secret>` (agent key). Only SHA-256 hashes are stored.

## Develop

```sh
npm install
npm run dev          # http://localhost:8787
npm test             # unit tests: money logic, expense rules and the expense form
npm run smoke        # end-to-end checks against the dev server, including concurrency races
                     # (KEEP_GOING=1 npm run smoke -- <url> to see every failure)
npm run e2e          # the PWA in headless Chrome against the dev server: offline sync,
                     # live updates while typing, edits sending only what changed
                     # (HEADED=1 to watch it; CHROME=<path> if Chrome isn't installed in the usual place)
npm run typecheck    # worker and client
```

## Deploy

```sh
npx wrangler login
npm run deploy
```

Production is served at https://4count.terbium.io (a custom domain in `wrangler.jsonc`; workers.dev and preview URLs are disabled). Durable Objects with SQLite storage are available on the Workers free plan.

## Connect an agent

In the app: **Group → Agent keys → Create key**. The dialog shows the key once, plus a ready-to-paste command:

```sh
claude mcp add --transport http quadricount https://<your-worker>/mcp \
  --header "Authorization: Bearer qck_..."
```

Keys are only accepted in the `Authorization` header, never in the URL, because request URLs end up in logs.

Agent keys can do everything except manage keys. Their changes appear in the history as `<label> (agent)` and get an "agent" badge in the expense list.

**MCP tools:** `get_group`, `update_group`, `add_member`, `update_member`, `list_expenses`, `get_expense`, `add_expense`, `update_expense`, `delete_expense`, `add_transfer`, `get_balances`, `settle_up`, `get_log`, `undo`.

## REST

`GET /api` returns every operation with its JSON Schema. Send `Authorization: Bearer <token>` on every call.

| | |
|---|---|
| `POST /api/groups` | `{name, currency, members: [..]}` → `{token, share_url}` (no auth) |
| `POST /api/rpc/<op>` | any operation, arguments as the JSON body |
| `GET/PATCH /api/group` | |
| `POST /api/members`, `PATCH /api/members/:id` | |
| `GET /api/expenses?q=&member=&from=&to=&kind=&limit=&offset=` | |
| `POST /api/expenses`, `GET/PATCH/DELETE /api/expenses/:id` | |
| `POST /api/transfers` | `{from, to, amount}` |
| `GET /api/balances`, `GET /api/settle-up` | |
| `GET /api/log`, `POST /api/undo` | `{seq}` |
| `GET/POST /api/keys`, `DELETE /api/keys/:id` | share link only |
| `POST /api/ws-ticket` | single-use WebSocket ticket, valid 60s |
| `GET /api/ws?ticket=` | WebSocket; receives `{"type":"changed"}` |

How requests work:
- Members can be referenced by id or by name (case-insensitive).
- Amounts are decimal strings in major units (`"12.50"`). A JSON number is taken exactly as written, up to 15 significant digits (past that a number can't hold every decimal exactly, so send a string). Too many decimals is an error, never silent rounding.
- On writes, send an `Idempotency-Key` header or an `idempotency_key` field so retries don't create duplicates.

Example:

```sh
curl -X POST https://<worker>/api/expenses -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"description":"Dinner","amount":"84.20","paid_by":"Alice","split":{"mode":"shares","shares":{"Alice":2,"Bob":1}}}'
```

Split modes: `{"mode":"equal","members":[..]}` (defaults to everyone), `{"mode":"shares","shares":{name: weight}}`, `{"mode":"exact","amounts":{name: "12.50"}}`. Transfers have no split: edit `paid_by` (the sender) and `to` (the recipient).

Unknown fields are rejected rather than ignored, so a misspelled field is an error, not a silent default.

## Not done yet

- **OAuth for MCP**: needed for clients that can't send an `Authorization` header (claude.ai custom connectors, for example).
- **Abuse protection**: `POST /api/groups` has no auth. Before sharing the URL widely, add a [rate-limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) or Turnstile.
- **One key for several groups**: each agent key is scoped to one group. For one agent working across all your groups, add a small "account" Durable Object that holds several group tokens.
- **Missing features**: negative amounts (income or refunds), receipt photos (R2), CSV export, import from Tricount or Splitwise.
- **Share link rotation**: the share link can't be rotated yet (agent keys can be revoked).
