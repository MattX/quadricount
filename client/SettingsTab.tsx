import { useState, type FormEvent } from "react";
import { rpc } from "./api.ts";
import { TabError } from "./Group.tsx";
import { forgetGroup, groupEntry, saveGroup, useGroupEntry } from "./groups.ts";
import { useAction } from "./hooks.ts";
import { KeySheet } from "./KeySheet.tsx";
import { write } from "./outbox.ts";
import { invalidateGroup, useRead } from "./queries.ts";
import { toast } from "./toast.tsx";
import type { AgentKey, Group, LogEntry, NewKey } from "./types.ts";
import { ago } from "./util.ts";

const UNDOABLE = new Set([
  "add_expense",
  "update_expense",
  "delete_expense",
  "add_transfer",
  "add_member",
  "update_member",
  "update_group",
  "undo",
]);

/** Submit handler for a one-field form: reads the field, runs the action once at a time. */
function useFieldForm(field: string, action: (value: string) => Promise<unknown>, reset = true) {
  const [busy, run] = useAction();
  const onSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const value = String(new FormData(form).get(field)).trim();
    run(async () => {
      await action(value);
      if (reset) form.reset();
    });
  };
  return [busy, onSubmit] as const;
}

export function SettingsTab({ token, g }: { token: string; g: Group }) {
  const entry = useGroupEntry(token);
  const log = useRead<{ items: LogEntry[] }>(token, "get_log", { limit: 40 });
  // Agent keys can't list keys: show none rather than an error.
  const keys = useRead<{ items: AgentKey[] }>(token, "list_keys");
  const [newKey, setNewKey] = useState<NewKey | null>(null);
  const [busy, run] = useAction();
  const shareUrl = `${location.origin}/#/g/${token}`;

  const [addingMember, addMember] = useFieldForm("name", (name) => write(token, "add_member", { name }, `Add ${name}`));
  const [renaming, renameGroup] = useFieldForm("name", (name) => write(token, "update_group", { name }, "Rename group"), false);
  const [creatingKey, createKey] = useFieldForm("label", async (label) => {
    setNewKey(await rpc<NewKey>(token, "create_key", { label }));
    invalidateGroup(token);
  });

  const renameMember = (id: string, current: string) =>
    run(async () => {
      const name = prompt("New name", current)?.trim();
      if (!name) return;
      await write(token, "update_member", { member: id, name }, "Rename");
      if (groupEntry(token)?.meId === id) saveGroup(token, { meName: name });
    });

  const archiveMember = (id: string, archived: boolean) =>
    run(() => write(token, "update_member", { member: id, archived: !archived }, "Archive"));

  const revokeKey = (k: AgentKey) =>
    run(async () => {
      if (!confirm(`Revoke "${k.label}"? Agents using it will stop working.`)) return;
      await rpc(token, "revoke_key", { id: k.id });
      invalidateGroup(token);
    });

  const undo = (seq: number) =>
    run(async () => {
      const r = await write<{ warning?: string }>(token, "undo", { seq }, "Undo");
      if (r) toast(r.warning ?? "Undone");
    });

  const share = () =>
    run(async () => {
      if (navigator.share) return navigator.share({ title: g.name, url: shareUrl }).catch(() => {});
      await navigator.clipboard.writeText(shareUrl);
      toast("Copied");
    });

  const forgetMe = () => {
    saveGroup(token, { meId: null, meName: null });
    location.hash = `#/g/${token}`;
  };

  const forget = () => {
    if (!confirm("Remove this group from this device? Anyone with the link can still open it.")) return;
    forgetGroup(token);
    location.hash = "#/";
  };

  return (
    <>
      <TabError error={log.error} token={token} />
      <div className="card">
        <h2>Share</h2>
        <p className="muted">Anyone with this link can view and edit the group.</p>
        <div className="copy">
          <input readOnly value={shareUrl} />
          <button onClick={share}>Share</button>
        </div>
      </div>
      <div className="card">
        <h2>People</h2>
        <ul className="members">
          {g.members.map((m) => (
            <li key={m.id} className={m.archived ? "archived" : ""}>
              <span>
                {m.name}
                {m.id === entry?.meId && (
                  <>
                    {" "}
                    <span className="tag">you</span>
                  </>
                )}
                {m.archived && (
                  <>
                    {" "}
                    <span className="tag">archived</span>
                  </>
                )}
              </span>
              <span>
                <button className="link" disabled={busy} onClick={() => renameMember(m.id, m.name)}>
                  Rename
                </button>
                <button className="link" disabled={busy} onClick={() => archiveMember(m.id, m.archived)}>
                  {m.archived ? "Restore" : "Archive"}
                </button>
              </span>
            </li>
          ))}
        </ul>
        <form className="inline" onSubmit={addMember}>
          <input name="name" placeholder="Add a person" required maxLength={60} />
          <button disabled={addingMember}>Add</button>
        </form>
        <p className="muted small">
          You are <strong>{entry?.meName ?? "not set"}</strong>.{" "}
          <button className="link" onClick={forgetMe}>
            Change
          </button>
        </p>
      </div>
      <div className="card">
        <h2>Agent keys</h2>
        <p className="muted">
          Give an AI agent its own key. Its changes are labelled in the history, and you can revoke it any time.
        </p>
        <ul className="members">
          {(keys.data?.items ?? []).map((k) => (
            <li key={k.id} className={k.revoked_at ? "archived" : ""}>
              <span>
                {k.label}{" "}
                <small className="muted">
                  {k.revoked_at ? "revoked" : k.last_used_at ? `used ${ago(k.last_used_at)}` : "never used"}
                </small>
              </span>
              {!k.revoked_at && (
                <button className="link danger" disabled={busy} onClick={() => revokeKey(k)}>
                  Revoke
                </button>
              )}
            </li>
          ))}
        </ul>
        <form className="inline" onSubmit={createKey}>
          <input name="label" placeholder="Label, e.g. claude" required maxLength={60} />
          <button disabled={creatingKey}>Create key</button>
        </form>
      </div>
      <div className="card">
        <h2>History</h2>
        <ul className="log">
          {(log.data?.items ?? []).map((l) => (
            <li key={l.seq}>
              <span>
                <span className="summary">{l.summary}</span>
                <small className="muted">
                  {l.actor} · {ago(l.at)}
                </small>
              </span>
              {UNDOABLE.has(l.op) && (
                <button className="link" disabled={busy} onClick={() => undo(l.seq)}>
                  Undo
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>
      <div className="card">
        <h2>Settings</h2>
        {/* Keyed by name: a rename (here or elsewhere) shows the new name. */}
        <form key={g.name} className="inline" onSubmit={renameGroup}>
          <input name="name" defaultValue={g.name} required maxLength={100} />
          <button disabled={renaming}>Rename</button>
        </form>
        <button className="link danger" onClick={forget}>
          Remove from this device
        </button>
      </div>
      {newKey && <KeySheet k={newKey} onClose={() => setNewKey(null)} />}
    </>
  );
}
