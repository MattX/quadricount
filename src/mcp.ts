// Minimal stateless MCP server (Streamable HTTP transport, JSON responses only).
// Each tool is one operation from ops.ts, so MCP and REST can never drift apart.
import { OPS, jsonSchema, type OpName } from "./ops.ts";
import type { GroupDO, Result } from "./group.ts";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = `Quadricount: a shared-expenses ledger (like Tricount) for one group.
- Call get_group first to learn the members and the group currency.
- Refer to members by name or id. Money is a decimal string in major units ("12.50").
- Balances: positive means the group owes that member; negative means they owe.
- For writes, pass an idempotency_key you generate, so a retry never records twice.
- Use dry_run on add_expense/update_expense to preview a split before saving.
- Every change is logged with your key's label. Fix a mistake with get_log + undo.`;

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

type Rpc = { jsonrpc: "2.0"; id: string | number | null } & (
  | { result: unknown }
  | { error: { code: number; message: string } }
);

export async function handleMcp(
  request: Request,
  stub: DurableObjectStub<GroupDO>,
  secret: string,
  origin: string,
): Promise<Response> {
  if (request.method === "GET") {
    return new Response("This server does not offer an SSE stream", {
      status: 405,
      headers: { Allow: "POST" },
    });
  }
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const messages = Array.isArray(body) ? body : [body];
  const replies: Rpc[] = [];
  for (const msg of messages as RpcRequest[]) {
    const reply = await handleMessage(msg, stub, secret, origin);
    if (reply) replies.push(reply);
  }
  if (replies.length === 0) return new Response(null, { status: 202 });
  return json(Array.isArray(body) ? replies : replies[0]);
}

async function handleMessage(
  msg: RpcRequest,
  stub: DurableObjectStub<GroupDO>,
  secret: string,
  origin: string,
): Promise<Rpc | null> {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid request" } };
  }
  // Notifications (no id) get no reply.
  if (msg.id === undefined || msg.id === null) return null;
  const id = msg.id;
  const ok = (result: unknown): Rpc => ({ jsonrpc: "2.0", id, result });

  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "quadricount", version: "0.1.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({
        tools: (Object.keys(OPS) as OpName[])
          .filter((name) => !OPS[name].ownerOnly)
          .map((name) => ({
            name,
            description: OPS[name].description,
            inputSchema: jsonSchema(name),
            annotations: {
              readOnlyHint: !OPS[name].write,
              destructiveHint: name === "delete_expense" || name === "undo",
              idempotentHint: !OPS[name].write,
              openWorldHint: false,
            },
          })),
      });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const args = msg.params?.arguments ?? {};
      if (!Object.hasOwn(OPS, name) || OPS[name as OpName].ownerOnly) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool "${name}"` } };
      }
      const r = (await stub.call(secret, name, args, { origin })) as unknown as Result;
      return ok(
        r.ok
          ? { content: [{ type: "text", text: JSON.stringify(r.data, null, 2) }] }
          : {
              isError: true,
              content: [{ type: "text", text: `Error ${r.status}: ${r.error}` }],
            },
      );
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
