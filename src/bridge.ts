// Live sync bridge: mirrors a2a-query's OWN cache writes — task/card refetches,
// push-folded updates, optimistic patch()/rollback — straight into TanStack
// Query's cache via `setQueryData`. No extra refetch: for an actively-bridged
// query, a2a-query's cache (a real @johnhenry/agent-query-core QueryCache — a2a-query
// doesn't fork it) is the source of truth and TanStack Query is a
// reactively-synced mirror.
//
// Registration is lazy and memoized per (A2AQuery, QueryClient, queryKey) —
// `ensureSynced` is called from inside each queryOptions() factory's queryFn.
// Teardown is driven by TanStack's OWN lifecycle: a global
// `queryClient.getQueryCache()` listener (registered once per QueryClient)
// releases the a2a-query-side `cache.subscribe()` ref when TanStack
// garbage-collects the bridged query.
//
// Queries with NO live per-key subscription (hydrated or restored data that has
// not run its queryFn yet, hand-written queries under this package's keys) are
// covered by a tag-wide fallback: pushes and `cache.invalidateTags()` reach them
// as `invalidateQueries` on the matching key prefix.

import type { QueryClient } from "@tanstack/query-core";
import type { A2AKey, A2AQuery } from "@johnhenry/a2a-query";
import { tagToQueryKeyPrefix } from "./keys.js";

interface SyncState {
  unsubs: Map<string, () => void>;
  /** Detaches the tag-wide fallback; undefined while it is not attached. */
  offInvalidate?: () => void;
}

const syncState = new WeakMap<A2AQuery, WeakMap<QueryClient, SyncState>>();

function keyOf(queryKey: readonly unknown[]): string {
  return JSON.stringify(queryKey);
}

function stateFor(client: A2AQuery, queryClient: QueryClient): SyncState {
  let perQueryClient = syncState.get(client);
  if (!perQueryClient) syncState.set(client, (perQueryClient = new WeakMap()));
  let state = perQueryClient.get(queryClient);
  if (!state) {
    state = { unsubs: new Map() };
    perQueryClient.set(queryClient, state);
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "removed") return;
      const k = keyOf(event.query.queryKey);
      const unsubscribe = state!.unsubs.get(k);
      if (unsubscribe) {
        unsubscribe();
        state!.unsubs.delete(k);
      }
    });
  }
  state.offInvalidate ??= listenForInvalidations(client, new WeakRef(queryClient), state.unsubs);
  return state;
}

/**
 * The tag-wide fallback. The client may outlive many QueryClients (one per
 * request on a server), so its listener holds this one weakly.
 */
function listenForInvalidations(client: A2AQuery, ref: WeakRef<QueryClient>, unsubs: SyncState["unsubs"]): () => void {
  const off = client.cache.onExternalInvalidate(({ tags }) => {
    const queryClient = ref.deref();
    if (!queryClient) return off();
    for (const tag of tags ?? []) {
      void queryClient.invalidateQueries({
        queryKey: tagToQueryKeyPrefix(tag) as unknown[],
        // A live per-key subscription already mirrors the write itself.
        predicate: (query) => !unsubs.has(keyOf(query.queryKey)),
      });
    }
  });
  return off;
}

/**
 * Register the live sync for one bridged query, once. Called internally by
 * every `queryOptions()` factory in this package — most consumers never call
 * this directly.
 */
export function ensureSynced(client: A2AQuery, queryClient: QueryClient, cacheKey: A2AKey, queryKey: readonly unknown[]): void {
  const state = stateFor(client, queryClient);
  const k = keyOf(queryKey);
  if (state.unsubs.has(k)) return;
  const unsubscribe = client.cache.subscribe(cacheKey, () => {
    const entry = client.cache.getSnapshot(cacheKey);
    if (entry?.status === "success") queryClient.setQueryData(queryKey as unknown[], entry.data);
  });
  state.unsubs.set(k, unsubscribe);
}

/**
 * Explicitly wire the sync bridge for a `(client, queryClient)` pair ahead of
 * any query running (idempotent). From here on, pushes and tag invalidations
 * also reach TanStack queries that never ran their queryFn. Returns a teardown
 * releasing every currently-bridged subscription and that fallback; individual
 * queries still self-register lazily via `queryOptions()` regardless of
 * whether this was called.
 */
export function attachA2aqSync(client: A2AQuery, queryClient: QueryClient): () => void {
  const state = stateFor(client, queryClient);
  return () => {
    for (const unsubscribe of state.unsubs.values()) unsubscribe();
    state.unsubs.clear();
    state.offInvalidate?.();
    state.offInvalidate = undefined;
  };
}
