// Live updates: while a group is open, a WebSocket tells us the group's version when it
// connects and after every change. A version newer than what views show refreshes them
// (versions.ts), so a change made before the socket connected is caught too.
import { useEffect } from "react";
import { groupOf } from "./api.ts";
import { sawVersion } from "./versions.ts";

export function useLiveUpdates(token: string) {
  useEffect(() => {
    let closed = false;
    let socket: WebSocket | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const retry = () => {
      if (!closed) timer = setTimeout(connect, 3000);
    };

    async function connect() {
      // Trade the token (sent in a header) for a single-use ticket, so it never appears in a URL.
      let ticket: string;
      try {
        const res = await fetch("/api/ws-ticket", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(res.statusText);
        ({ ticket } = await res.json());
      } catch {
        return retry();
      }
      if (closed) return;
      const proto = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${proto}://${location.host}/api/ws?ticket=${encodeURIComponent(ticket)}`);
      socket = ws;
      ws.onopen = () => {
        ping = setInterval(() => ws.send("ping"), 30_000);
      };
      ws.onmessage = (e) => {
        if (e.data === "pong") return;
        const m = JSON.parse(e.data);
        if (m.type === "version") sawVersion(groupOf(token), m.version);
      };
      ws.onclose = () => {
        clearInterval(ping);
        retry();
      };
    }

    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(ping);
      socket?.close();
    };
  }, [token]);
}
