import { Sheet } from "./Sheet.tsx";
import { toast } from "./toast.tsx";
import type { NewKey } from "../src/api-types.ts";

function Copy({ text, multiline }: { text: string; multiline?: boolean }) {
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => toast("Copied"),
      () => toast("Couldn't copy"),
    );
  return (
    <div className="copy">
      {multiline ? <textarea readOnly rows={3} value={text} /> : <input readOnly value={text} />}
      <button type="button" onClick={copy}>
        Copy
      </button>
    </div>
  );
}

/** The new agent key, shown once, with what to paste into an MCP client. */
export function KeySheet({ k, onClose }: { k: NewKey; onClose: () => void }) {
  const cmd = `claude mcp add --transport http quadricount ${k.mcp_url} --header "Authorization: Bearer ${k.key}"`;
  return (
    <Sheet onClose={onClose}>
      <div className="sheet">
        <header>
          <span />
          <strong>Key for “{k.label}”</strong>
          <button className="link strong" onClick={onClose}>
            Done
          </button>
        </header>
        <p>Copy it now. It won't be shown again.</p>
        <Copy text={k.key} />
        <h3>Claude Code</h3>
        <Copy text={cmd} multiline />
        <h3>Other MCP clients</h3>
        <p className="muted small">
          Server URL <code>{k.mcp_url}</code> with header <code>Authorization: Bearer &lt;key&gt;</code>.
        </p>
        <h3>REST</h3>
        <p className="muted small">
          <code>GET {location.origin}/api</code> describes every operation.
        </p>
      </div>
    </Sheet>
  );
}
