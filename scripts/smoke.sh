#!/usr/bin/env bash
# End-to-end check against a running server: `npm run dev` in one shell, `npm run smoke` in another.
# Usage: scripts/smoke.sh [base-url]   (needs curl, jq, node)
set -euo pipefail
BASE=${1:-http://localhost:8787}
pass=0
ok()   { pass=$((pass + 1)); echo "  ✓ $1"; }
fail() { echo "  ✗ $1"; echo "    got: ${2:-}"; exit 1; }
expect() { # expect <description> <jq expression that must be true> <json>
  if echo "$3" | jq -e "$2" >/dev/null 2>&1; then ok "$1"; else fail "$1" "$3"; fi
}
api() { # api <METHOD> <path> [json body] [extra curl args...]
  local m=$1 p=$2 b=${3:-}; shift 3 2>/dev/null || shift $#
  curl -s -X "$m" "$BASE$p" -H "Authorization: Bearer ${TOKEN:-}" -H "Content-Type: application/json" \
    -H "X-Actor: smoke" ${b:+--data "$b"} "$@"
}

echo "Group"
G=$(curl -s -X POST "$BASE/api/groups" -H "Content-Type: application/json" \
  --data '{"name":"Ski trip","currency":"EUR","members":["Alice","Bob","Chloé"]}')
expect "create group" '.token and .share_url' "$G"
TOKEN=$(echo "$G" | jq -r .token)
R=$(api GET /api/group)
expect "get group has 3 members" '.members | length == 3' "$R"
expect "no token is rejected" '.error' "$(TOKEN=bad api GET /api/group)"

echo "Expenses"
R=$(api POST /api/expenses '{"description":"Chalet","amount":"300","paid_by":"alice"}')
expect "equal split 300 / 3" '[.split.members[].owes] == ["100.00","100.00","100.00"]' "$R"
R=$(api POST /api/expenses '{"description":"Fondue","amount":"10.00","paid_by":"Bob","split":{"mode":"equal","members":["Alice","Bob","Chloé"]}}')
expect "remainder cent is assigned deterministically" '[.split.members[].owes] == ["3.34","3.33","3.33"]' "$R"
R=$(api POST /api/expenses '{"description":"Lift passes","amount":"150","paid_by":"Chloé","split":{"mode":"shares","shares":{"Alice":2,"Bob":1}}}')
expect "shares split 2:1" '[.split.members[].owes] == ["100.00","50.00"]' "$R"
R=$(api POST /api/expenses '{"description":"Taxi","amount":"40","paid_by":"Alice","split":{"mode":"exact","amounts":{"Bob":"25","Chloé":"15"}}}')
TAXI=$(echo "$R" | jq -r .id)
expect "exact split" '[.split.members[].owes] == ["25.00","15.00"]' "$R"
R=$(api POST /api/expenses '{"description":"Bad","amount":"40","paid_by":"Alice","split":{"mode":"exact","amounts":{"Bob":"25"}}}')
expect "exact split must add up" '.error | test("adds up")' "$R"
R=$(api POST /api/expenses '{"description":"Souvenir","amount":"20","currency":"CHF","fx_rate":1.05,"paid_by":"Bob"}')
expect "foreign currency converted with manual rate" '.amount_in_group_currency == "21.00" and .fx_source == "manual"' "$R"
R=$(api POST /api/expenses '{"description":"Who?","amount":"5","paid_by":"Zoe"}')
expect "unknown member gives a helpful error" '.error | test("Members: Alice, Bob, Chloé")' "$R"
R=$(api POST /api/expenses '{"description":"Too precise","amount":"1.234","paid_by":"Bob"}')
expect "too many decimals rejected" '.error | test("too many decimals")' "$R"

echo "Agent-safety features"
R=$(api POST /api/expenses '{"description":"Preview","amount":"9","paid_by":"Bob","dry_run":true}')
expect "dry_run returns a preview" '.dry_run == true' "$R"
R=$(api GET '/api/expenses?q=Preview')
expect "dry_run saved nothing" '.total == 0' "$R"
A=$(api POST /api/expenses '{"description":"Groceries","amount":"60","paid_by":"Bob"}' -H "Idempotency-Key: abc-1")
B=$(api POST /api/expenses '{"description":"Groceries","amount":"60","paid_by":"Bob"}' -H "Idempotency-Key: abc-1")
expect "idempotent retry returns the same expense" ".id == $(echo "$A" | jq .id)" "$B"
R=$(api GET '/api/expenses?q=Groceries')
expect "idempotent retry wrote once" '.total == 1' "$R"

echo "Balances"
R=$(api GET /api/balances)
expect "balances sum to zero" '([.members[].balance | tonumber] | add | . * 100 | round) == 0' "$R"
expect "Alice is owed money" '.members[] | select(.name=="Alice") | (.balance | tonumber) > 0' "$R"
S=$(api GET /api/settle-up)
expect "settle-up suggests at most n-1 transfers" '.transfers | length <= 2' "$S"
# Record every suggested transfer, then everyone should be at zero.
for row in $(echo "$S" | jq -c '.transfers[]'); do
  api POST /api/transfers "$(echo "$row" | jq -c '{from: .from.id, to: .to.id, amount}')" >/dev/null
done
R=$(api GET /api/balances)
expect "after recording transfers everyone is settled" '[.members[].balance] | all(. == "0.00")' "$R"
R=$(api GET '/api/expenses?kind=transfer')
expect "transfers are listed" '.total >= 1' "$R"

echo "Edit, delete, undo, log"
R=$(api PATCH "/api/expenses/$TAXI" '{"description":"Taxi to station"}')
expect "partial update keeps the split" '.description == "Taxi to station" and .split.mode == "exact"' "$R"
R=$(api PATCH "/api/expenses/$TAXI" '{"amount":"50"}')
expect "changing an exact amount without a new split is refused" '.error | test("adds up")' "$R"
R=$(api DELETE "/api/expenses/$TAXI")
SEQ=$(echo "$R" | jq .undo_seq)
expect "delete returns an undo seq" '.deleted == true and .undo_seq > 0' "$R"
R=$(api GET "/api/expenses?member=Chlo%C3%A9&q=Taxi")
expect "deleted expense is hidden" '.total == 0' "$R"
R=$(api POST /api/undo "{\"seq\":$SEQ}")
expect "undo restores it" '.undone > 0' "$R"
R=$(api GET "/api/expenses/$TAXI")
expect "restored expense is back" '.deleted_at == null and .description == "Taxi to station"' "$R"
R=$(api GET '/api/log?limit=3')
expect "log records actor" '.items[0].actor == "smoke" and (.items[0].summary | test("Undid"))' "$R"

echo "Agent keys"
K=$(api POST /api/keys '{"label":"claude"}')
expect "create agent key" '.key | startswith("qck_")' "$K"
KEY=$(echo "$K" | jq -r .key)
KID=$(echo "$K" | jq -r .id)
R=$(TOKEN=$KEY api POST /api/rpc/add_member '{"name":"Dan"}')
expect "agent key can write" '.name == "Dan"' "$R"
R=$(TOKEN=$KEY api GET '/api/log?limit=1')
expect "agent writes are attributed" '.items[0].actor == "claude (agent)"' "$R"
R=$(TOKEN=$KEY api POST /api/keys '{"label":"sneaky"}')
expect "agent key cannot mint keys" '.error | test("cannot manage keys")' "$R"

echo "MCP"
mcp() { curl -s "$BASE/mcp" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" --data "$1"; }
R=$(mcp '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}')
expect "initialize" '.result.serverInfo.name == "quadricount" and .result.protocolVersion == "2025-06-18"' "$R"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/mcp" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" --data '{"jsonrpc":"2.0","method":"notifications/initialized"}')
[ "$CODE" = 202 ] && ok "notification gets 202" || fail "notification gets 202" "$CODE"
R=$(mcp '{"jsonrpc":"2.0","id":2,"method":"tools/list"}')
expect "tools/list exposes ops but not key management" '(.result.tools | map(.name) | index("add_expense")) and ((.result.tools | map(.name) | index("create_key")) == null)' "$R"
R=$(mcp '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"add_expense","arguments":{"description":"Beers","amount":"18","paid_by":"Dan","split":{"mode":"equal","members":["Dan","Bob"]}}}}')
expect "tools/call add_expense" '.result.isError != true and (.result.content[0].text | fromjson | .split.members[0].owes == "9.00")' "$R"
R=$(mcp '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"add_expense","arguments":{"description":"x"}}}')
expect "tools/call validation error is a tool error" '.result.isError == true' "$R"
R=$(curl -s "$BASE/mcp/$KEY" -H "Content-Type: application/json" --data '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"get_balances","arguments":{}}}')
expect "key in URL path works" '.result.content[0].text | fromjson | .currency == "EUR"' "$R"

echo "Revocation & live updates"
node -e '
const [base, token] = process.argv.slice(1);
const ws = new WebSocket(base.replace(/^http/, "ws") + "/api/ws?token=" + token);
const t = setTimeout(() => { console.log("timeout"); process.exit(1); }, 5000);
ws.onopen = () => fetch(base + "/api/members", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Eve" }) });
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "changed") { clearTimeout(t); ws.close(); process.exit(0); } };
ws.onerror = () => { console.log("ws error"); process.exit(1); };
' "$BASE" "$TOKEN" && ok "websocket receives change notifications" || fail "websocket receives change notifications"
api DELETE "/api/keys/$KID" >/dev/null
R=$(TOKEN=$KEY api GET /api/group)
expect "revoked key is refused" '.error | test("revoked")' "$R"

echo "All $pass checks passed."
