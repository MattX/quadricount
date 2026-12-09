// Server data, through TanStack Query. Every key starts with ["g", <group id>], so a write
// or a live update refetches everything shown for that group, and a response can only ever
// land in the view that asked for it.
import { QueryClient, useQuery, type UseQueryOptions } from "@tanstack/react-query";
import { groupOf, read } from "./api.ts";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // read() itself falls back to the saved copy when offline, so always let it run.
      networkMode: "always",
      retry: false,
    },
  },
});

export const invalidateGroup = (token: string) =>
  queryClient.invalidateQueries({ queryKey: ["g", groupOf(token)] });

export function useRead<T>(
  token: string,
  op: string,
  args: object = {},
  options: Omit<UseQueryOptions<T>, "queryKey" | "queryFn"> = {},
) {
  return useQuery<T>({
    queryKey: ["g", groupOf(token), token, op, args],
    queryFn: () => read<T>(token, op, args),
    ...options,
  });
}
