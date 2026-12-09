// Worker entry: routes REST, MCP and WebSocket requests to the group's Durable Object.
// Static PWA files in /public are served by Workers Static Assets before this runs.
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { handleMcp } from "./mcp.ts";
import { OPS, jsonSchema, type OpName } from "./ops.ts";
import { newGroupId, parseToken } from "./tokens.ts";
import type { Result } from "./group.ts";

export { GroupDO } from "./group.ts";

type C = Context<{ Bindings: Env }>;

const app = new Hono<{ Bindings: Env }>();

const corsMw = cors({
  origin: "*",
  allowHeaders: ["Authorization", "Content-Type", "Idempotency-Key", "X-Actor", "Mcp-Session-Id", "Mcp-Protocol-Version"],
  allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
});
app.use("/api/*", corsMw);
app.use("/mcp", corsMw);
app.use("/mcp/*", corsMw);

const stubFor = (env: Env, gid: string) => env.GROUP.get(env.GROUP.idFromName(gid));
const bearer = (c: C) => c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");

/** Run an operation for the token in the Authorization header and reply with JSON. */
async function run(c: C, op: OpName, args: unknown): Promise<Response> {
  const token = parseToken(bearer(c));
  if (!token) {
    return c.json({ error: "Send `Authorization: Bearer <group token or agent key>`" }, 401);
  }
  // RPC types flatten `unknown`; the DO returns a plain Result object.
  const r = (await stubFor(c.env, token.gid).call(token.secret, op, args, {
    idempotencyKey: c.req.header("Idempotency-Key"),
    actor: decodeActor(c.req.header("X-Actor")),
    origin: new URL(c.req.url).origin,
  })) as unknown as Result;
  return r.ok
    ? c.json(r.data as object)
    : c.json({ error: r.error, details: r.details }, r.status as ContentfulStatusCode);
}

/** The PWA URI-encodes X-Actor so names like "Chloé" survive HTTP headers. */
function decodeActor(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

const body = async (c: C) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

/** Query strings are all strings; coerce the few numeric/boolean params. */
function query(c: C): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(c.req.query())) {
    if (v === undefined) continue;
    if (["limit", "offset", "before"].includes(k)) out[k] = Number(v);
    else if (["include_deleted", "verbose"].includes(k)) out[k] = v === "true" || v === "1";
    else out[k] = v;
  }
  return out;
}

// Self-describing API, so an agent can discover everything from one GET.
app.get("/api", (c) =>
  c.json({
    name: "quadricount",
    auth: "Authorization: Bearer <group token or agent key (qck_...)>",
    idempotency: "Send an Idempotency-Key header (or idempotency_key field) on writes",
    mcp: `${new URL(c.req.url).origin}/mcp`,
    generic_endpoint: "POST /api/rpc/<operation> with the arguments as a JSON body",
    operations: Object.fromEntries(
      (Object.keys(OPS) as OpName[]).map((n) => [
        n,
        { description: OPS[n].description, write: OPS[n].write, input: jsonSchema(n) },
      ]),
    ),
  }),
);

app.post("/api/groups", async (c) => {
  const gid = newGroupId();
  const r = (await stubFor(c.env, gid).init(gid, await body(c))) as unknown as Result<{ secret: string }>;
  if (!r.ok) return c.json({ error: r.error }, r.status as ContentfulStatusCode);
  const token = `${gid}.${r.data.secret}`;
  const origin = new URL(c.req.url).origin;
  return c.json({ id: gid, token, share_url: `${origin}/#/g/${token}` }, 201);
});

app.post("/api/rpc/:op", async (c) => {
  const op = c.req.param("op");
  if (!Object.hasOwn(OPS, op)) return c.json({ error: `Unknown operation "${op}"` }, 404);
  return run(c, op as OpName, await body(c));
});

app.get("/api/group", (c) => run(c, "get_group", {}));
app.patch("/api/group", async (c) => run(c, "update_group", await body(c)));
app.post("/api/members", async (c) => run(c, "add_member", await body(c)));
app.patch("/api/members/:id", async (c) => run(c, "update_member", { ...(await body(c)), member: c.req.param("id") }));
app.get("/api/expenses", (c) => run(c, "list_expenses", query(c)));
app.post("/api/expenses", async (c) => run(c, "add_expense", await body(c)));
app.get("/api/expenses/:id", (c) => run(c, "get_expense", { id: c.req.param("id") }));
app.patch("/api/expenses/:id", async (c) => run(c, "update_expense", { ...(await body(c)), id: c.req.param("id") }));
app.delete("/api/expenses/:id", (c) => run(c, "delete_expense", { id: c.req.param("id") }));
app.post("/api/transfers", async (c) => run(c, "add_transfer", await body(c)));
app.get("/api/balances", (c) => run(c, "get_balances", {}));
app.get("/api/settle-up", (c) => run(c, "settle_up", {}));
app.get("/api/log", (c) => run(c, "get_log", query(c)));
app.post("/api/undo", async (c) => run(c, "undo", await body(c)));
app.get("/api/keys", (c) => run(c, "list_keys", {}));
app.post("/api/keys", async (c) => run(c, "create_key", await body(c)));
app.delete("/api/keys/:id", (c) => run(c, "revoke_key", { id: c.req.param("id") }));

// Live updates. Browsers can't set headers on WebSockets, so the token is a query param.
app.get("/api/ws", async (c) => {
  const token = parseToken(c.req.query("token"));
  if (!token) return c.text("Missing token", 401);
  const url = `https://group/ws?secret=${encodeURIComponent(token.secret)}`;
  return stubFor(c.env, token.gid).fetch(new Request(url, c.req.raw));
});

// MCP: token in the Authorization header, or in the path for clients that can't set headers.
app.all("/mcp/:token?", async (c) => {
  const token = parseToken(c.req.param("token") ?? bearer(c));
  if (!token) {
    return c.json({ error: "Send `Authorization: Bearer <agent key>` or use /mcp/<agent key>" }, 401, {
      "WWW-Authenticate": 'Bearer realm="quadricount"',
    });
  }
  return handleMcp(c.req.raw, stubFor(c.env, token.gid), token.secret, new URL(c.req.url).origin);
});

app.all("/api/*", (c) => c.json({ error: "Not found. GET /api lists every operation." }, 404));

export default app satisfies ExportedHandler<Env>;
