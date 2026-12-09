// Server data, through TanStack Query. Every key starts with ["g", <group id>], and every
// result carries the group version it reflects (versions.ts). Whenever a version is heard
// (a response, a live update, a write going through), the group's queries holding data older
// than the newest known version refetch, including ones whose last refetch failed; a
// response that arrives older than the newest known version is fetched again.
import { QueryClient, useQuery, type UseQueryOptions } from "@tanstack/react-query";
import type { OpResult } from "../src/api-types.ts";
import type { OpInput, OpName } from "../src/ops.ts";
import { groupOf, read, type Versioned } from "./api.ts";
import { knownVersion, onVersion, useKnownVersion } from "./versions.ts";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // read() itself falls back to the saved copy when offline, so always let it run.
      networkMode: "always",
      retry: false,
    },
  },
});

onVersion((group, version) =>
  queryClient.invalidateQueries({
    queryKey: ["g", group],
    // A query that is fetching checks its own answer against the newest version (below);
    // invalidating it would cancel a request that may well be current.
    predicate: (q) =>
      q.state.fetchStatus !== "fetching" && ((q.state.data as Versioned<unknown> | undefined)?.version ?? -1) < version,
  }),
);

export function useRead<N extends OpName>(
  token: string,
  op: N,
  args: OpInput<N>,
  options: Omit<UseQueryOptions<Versioned<OpResult<N>>>, "queryKey" | "queryFn"> = {},
) {
  const group = groupOf(token);
  const known = useKnownVersion(group);
  const q = useQuery<Versioned<OpResult<N>>>({
    queryKey: ["g", group, token, op, args],
    queryFn: async () => {
      let r = await read(token, op, args);
      // A request sent before a change we have since heard of can answer with the state from
      // before it (TanStack shares one request between everyone asking): ask again.
      for (let i = 0; i < 3 && !r.cached && r.version < knownVersion(group); i++) {
        r = await read(token, op, args);
      }
      return r;
    },
    ...options,
  });
  return {
    ...q,
    data: q.data?.data,
    /** The group version the data reflects. */
    version: q.data?.version,
    /** A newer version of the group is known: the data is out of date and being refetched. */
    behind: q.data !== undefined && q.data.version < known,
  };
}
