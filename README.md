# @johnhenry/a2a-query-tanstack

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fa2a-query-tanstack.svg)](https://www.npmjs.com/package/@johnhenry/a2a-query-tanstack)
[![CI](https://github.com/johnhenry/a2a-query-tanstack/actions/workflows/test.yml/badge.svg)](https://github.com/johnhenry/a2a-query-tanstack/actions/workflows/test.yml)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fa2a-query-tanstack.svg)](LICENSE)

Full documentation: [opensource.johnhenry.me/agent-query/a2a-query-tanstack](https://opensource.johnhenry.me/agent-query/a2a-query-tanstack/)

TanStack Query bridge for [`@johnhenry/a2a-query`](https://github.com/johnhenry/a2a-query) — `queryOptions`/`mutationOptions` factories that delegate fetching to a2a-query while syncing its own reactive cache into TanStack Query's, without extra refetches for the queries it mirrors. ([Queries without a live subscription](#queries-without-a-live-subscription) do refetch.)

## Contents

- [Install](#install)
- [Usage](#usage)
- [The three factories](#the-three-factories)
- [Query keys and invalidation](#query-keys-and-invalidation)
- [How the sync bridge works](#how-the-sync-bridge-works)
- [Staleness and refetch traps](#staleness-and-refetch-traps)
- [Examples](#examples)
- [Honest limitations](#honest-limitations)
- [Family](#family)
- [License](#license)

## Install

```sh
npm install @johnhenry/a2a-query-tanstack @johnhenry/a2a-query @tanstack/react-query
```

### Without React

Nothing in this package imports React. Vue, Svelte, vanilla and notebook runtimes install
the TanStack core instead of `@tanstack/react-query`, and use the same factories from
the root or the explicit `./core` entry (identical exports):

```sh
npm install @johnhenry/a2a-query-tanstack @johnhenry/a2a-query @tanstack/query-core
```

```ts
import { QueryClient } from "@tanstack/query-core";
import { a2aqTaskQueryOptions } from "@johnhenry/a2a-query-tanstack/core";

const task = await new QueryClient().fetchQuery(a2aqTaskQueryOptions(client, "support", taskId));
```

`@tanstack/query-core` is a required peer; `@tanstack/react-query` and `react` are
optional peers (install them only if you use the React hooks). Adapters like
`@tanstack/vue-query` and `@tanstack/svelte-query` accept the same options objects.

Previously published as `@johnhenry/a2aq-tanstack`; versioning restarted at `0.0.0` under this scoped name as part of the agent-query family rename (see CHANGELOG).

## Usage

```tsx
import { QueryClient, useQuery, useMutation } from "@tanstack/react-query";
import { A2AQuery } from "@johnhenry/a2a-query";
import {
  a2aqTaskQueryOptions,
  a2aqCardQueryOptions,
  a2aqSendMessageMutationOptions,
} from "@johnhenry/a2a-query-tanstack";

const queryClient = new QueryClient();
const client = new A2AQuery({ agents: { support: { url: "https://support.example.com/a2a" } } });

function TaskView({ agent, taskId }: { agent: string; taskId: string }) {
  const { data: card } = useQuery(a2aqCardQueryOptions(client, agent, { staleTime: Infinity }));
  const { data: task } = useQuery(a2aqTaskQueryOptions(client, agent, taskId, { staleTime: Infinity }));
  const send = useMutation(a2aqSendMessageMutationOptions(client, queryClient, agent));

  return (
    <section>
      <h2>{card?.name}</h2>
      <p>{task?.status?.state}</p>
      <button onClick={() => send.mutate(makeMessage("continue"))}>Send</button>
    </section>
  );
}
```

## The three factories

### `a2aqTaskQueryOptions(client, agent, taskId, opts?)`

`queryOptions<Task>` under the key `["a2a-query", agent, "task", taskId]`. The `queryFn` registers the sync bridge for this key, then resolves `client.task(agent, taskId)` and returns the handle's cached task snapshot — the first fetch goes through a2a-query (deduped, cached, poll/push-maintained there), and every later update arrives via the bridge, not via TanStack refetching.

Only mount this for a `taskId` you actually hold — one returned by `sendMessage` or an existing `TaskHandle`. For an unknown id the snapshot is empty, the `queryFn` returns `undefined`, and TanStack surfaces its generic "query data cannot be undefined" error rather than anything 404-shaped.

### `a2aqCardQueryOptions(client, agent, opts?)`

`queryOptions<AgentCard>` under `["a2a-query", agent, "card"]`. `opts.refresh: true` forwards to `client.card(agent, { refresh: true })`, forcing a network re-fetch of the card **every time the queryFn runs** — combine it with a long `staleTime` or you've built a card-refetch-on-every-focus loop. Without `refresh`, refetches are served from a2a-query's cache.

### `a2aqSendMessageMutationOptions(client, queryClient, agent, opts?)`

`mutationOptions` whose `mutationFn` is `(message) => client.sendMessage(agent, message, opts)`. On success, if the reply is a `TaskHandle` (detected by its methods — a plain `Message` reply *also* carries a `taskId` field, so key presence alone can't distinguish them), it invalidates that task's own query key. A `Message` reply touches nothing. The factory takes the `QueryClient` explicitly because `onSuccess` isn't handed one.

## Query keys and invalidation

Keys are namespaced agent-first, and artifacts nest under their task, so prefix invalidation composes:

| Target | Key | Helper |
|---|---|---|
| One task | `["a2a-query", agent, "task", taskId]` | `taskQueryKey(agent, taskId)` |
| One artifact | `["a2a-query", agent, "task", taskId, "artifact", artifactId]` | `artifactQueryKey(agent, taskId, artifactId)` |
| An agent's card | `["a2a-query", agent, "card"]` | `cardQueryKey(agent)` |
| Everything for one agent | `["a2a-query", agent]` | — |
| The whole namespace | `["a2a-query"]` | `A2A_QUERY_NS` |

`tagToQueryKeyPrefix(tag)` maps a2a-query cache tags (`agent:`, `card:`, `task:`, `artifact:`) to these prefixes. The sync bridge uses it for queries that have no live subscription (see below).

## How the sync bridge works

Every `queryOptions()` factory lazily registers a listener on a2a-query's own cache the first time a query actually runs (`ensureSynced`, or call `attachA2aqSync(client, queryClient)` explicitly up front). From then on, task/card refetches, protocol push events folded via `ingestPush`, and optimistic `patch()`/rollback all mirror straight into TanStack Query's cache via `setQueryData` — no extra network round-trip. `client.cache` is a real `@johnhenry/agent-query-core` `QueryCache`, not a fork, so this bridge consumes its stable, public `subscribe`/`getSnapshot` API directly.

TanStack's own `staleTime`/`gcTime` still apply as a safety margin on top — but for an actively-rendered bridged query, a2a-query's cache is the source of truth. When TanStack garbage-collects a query nobody renders anymore (a `QueryCache` `'removed'` event), the bridge releases its a2a-query-side subscription too, so nothing leaks. If the same query mounts again later, the next `queryFn` run re-registers it.

### Queries without a live subscription

A query is mirrored once its `queryFn` has run. Until then (hydrated or restored data with a long `staleTime`), and for hand-written queries under these keys, the bridge uses a2a-query's `cache.onExternalInvalidate` hook instead: a push folded by `ingestPush` / `createWebhookHandler`, or a call to `client.cache.invalidateTags(tags)`, runs `invalidateQueries` on the matching prefix. An inactive query is marked stale and refetches when it mounts; an active one refetches at once. Every push does this again as long as the query has no live subscription, which for a hand-written query is always, so many pushes mean many refetches. Queries with a live subscription are skipped.

This starts with the first bridged query for the `(client, queryClient)` pair. If you hydrate, call `attachA2aqSync(client, queryClient)` at startup so pushes are heard before any query runs. Its teardown detaches this too. It needs `@johnhenry/a2a-query` 0.2.0 or newer.

## Staleness and refetch traps

- **Set a long `staleTime` on bridged queries.** Freshness is a2a-query's job (`taskPollMs` polling, streaming, push) and arrives through the bridge; TanStack's default `staleTime: 0` just makes every remount and window focus re-run the `queryFn`. Those re-runs are served from a2a-query's cache — cheap, but pointless, and with `refresh: true` on a card query they're real network calls. `staleTime: Infinity` is the honest setting.
- **You can't override `queryKey` or `queryFn` through `opts`.** The factories spread your `opts` *first*, then set both — a custom `queryFn` or key passed in is silently discarded. Everything else (`staleTime`, `gcTime`, `enabled`, `select`, …) passes through.
- **Optimistic updates belong on the a2a-query side.** Don't reimplement `onMutate`/rollback against TanStack's cache — call a2a-query's own optimistic/patch mechanism inside your own `mutationFn` and the sync bridge propagates both the patch and any rollback, exactly like a server-confirmed write.
- **`gcTime` bounds bridge teardown, not data freshness.** An aggressive `gcTime` means unmount → gc → bridge unsubscribed; a remount silently re-registers, at the cost of one `queryFn` pass through a2a-query's cache.

## Examples

Numbered, runnable, headless — plain Node against the in-process mock agent from `@johnhenry/a2a-query/testing`, no network, no DOM (`QueryClient`/`MutationObserver` are what `useQuery`/`useMutation` wrap):

```sh
npm run example:01   # task & card queries via queryOptions + fetchQuery
npm run example:02   # the live sync bridge mirroring poll/push updates, zero refetches
npm run example:03   # sendMessage mutation invalidating the reply task's queryKey
npm run examples     # all of them
```

## Honest limitations

- **Only reads and the one send mutation are wrapped.** `queryOptions`/`mutationOptions` factories exist for `task`, `card` (reads) and `sendMessage` (the one mutation) — that's the full surface. `respond`, `cancel`, and artifact fetches have no factory of their own; call `A2AQuery`/`TaskHandle` directly for those instead of going through this package. This gap is pending, not permanent — PRs welcome (no tracking issue is currently open).
- **Artifacts get a query-key helper, not a query.** `artifactQueryKey(agent, taskId, artifactId)` exists so a hand-written artifact query still lands under the right prefix for invalidation, but there is no `queryOptions`/`mutationOptions` factory that actually fetches an artifact for you — you write that `queryFn` yourself. Also pending.

- **A task push also invalidates hand-written artifact queries of that task**, because artifact keys nest under their task and every push carries the task tag.
- **`cache.invalidateTags()` and `invalidateKeys()` do not refetch mirrored queries.** They mark a2a-query's entry stale, and nothing refetches that entry until someone reads it, so a query with a live subscription keeps its data. Call `queryClient.invalidateQueries({ queryKey: tagToQueryKeyPrefix(tag) })` to refetch it. `invalidateKeys()` does not reach unsubscribed queries either.

## Family

`a2a-query-tanstack` isn't a standalone cache — it's the designed TanStack Query bridge for `@johnhenry/a2a-query`'s reactive cache, and its tag vocabulary comes directly from `@johnhenry/agent-query-core`.

- **[`@johnhenry/a2a-query`](https://github.com/johnhenry/a2a-query)** — a2a-query's `QueryCache` is the source of truth: its `subscribe`/`getSnapshot` API drives this package's sync bridge (`ensureSynced`, wired explicitly via `attachA2aqSync`), mirroring every task/card refetch, push-folded update, and optimistic `patch()`/rollback straight into TanStack Query's cache via `setQueryData` — a real dependency on `@johnhenry/a2a-query`'s cache, not a fork of it. See "How the sync bridge works" above for the full mechanism.
- **[`@johnhenry/agent-query-core`](https://github.com/johnhenry/agent-query-core)** — a2a-query's `QueryCache` is a real `@johnhenry/agent-query-core` `QueryCache` instance, and this package's `Tag` type (used by `tagToQueryKeyPrefix`) is imported directly from core rather than re-declared — a dependency on core's public cache/tag vocabulary, not on a2a-query's own reimplementation of it.

`@johnhenry/mcp-query-tanstack` solves the same problem one protocol over — the same `queryOptions`/`mutationOptions`-factory shape, but bridging `@johnhenry/mcp-query`'s cache instead of a2a-query's.

## License

MIT
