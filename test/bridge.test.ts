import { describe, it, expect } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { QueryObserver } from "@tanstack/query-core";
import { A2AQuery, agentTag, cardTag } from "@johnhenry/a2a-query";
import { MockA2AAgent, echoExecutor } from "@johnhenry/a2a-query/testing";
import { attachA2aqSync, ensureSynced } from "../src/bridge.js";
import { artifactQueryKey, cardQueryKey, taskQueryKey } from "../src/keys.js";
import { a2aqTaskQueryOptions } from "../src/queryOptions.js";
import { TaskState, type Message, type StreamResponse } from "@a2a-js/sdk";

const msg = (text: string): Message =>
  ({ messageId: `m-${Math.random()}`, role: "user", parts: [{ content: { $case: "text", value: text } }] }) as never;

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("ensureSynced (live sync bridge, real agent-query-core QueryCache)", () => {
  it("mirrors cache writes into TanStack via setQueryData, without an extra client read", async () => {
    const mock = new MockA2AAgent(echoExecutor());
    const client = new A2AQuery({ agents: { a1: { url: mock.url, fetchImpl: mock.fetchImpl } }, taskPollMs: 15 });
    const sent = (await client.sendMessage("a1", msg("hi"))) as { taskId: string };
    const qc = new QueryClient();

    const cacheKey = { kind: "task" as const, agent: "a1", taskId: sent.taskId };
    const queryKey = taskQueryKey("a1", sent.taskId);
    ensureSynced(client, qc, cacheKey, queryKey);

    // Drive a real write on the SAME QueryCache instance a2a-query uses internally —
    // no mock/fake, this is agent-query-core's real class.
    client.cache.write(cacheKey, { id: sent.taskId, status: { state: 99 } } as never, { tags: [] });
    await tick();

    expect(qc.getQueryData(queryKey as unknown[])).toMatchObject({ id: sent.taskId });
  });

  it("registering the same (client, queryClient, queryKey) twice only subscribes once", async () => {
    const mock = new MockA2AAgent(echoExecutor());
    const client = new A2AQuery({ agents: { a1: { url: mock.url, fetchImpl: mock.fetchImpl } }, taskPollMs: 15 });
    const sent = (await client.sendMessage("a1", msg("hi"))) as { taskId: string };
    const qc = new QueryClient();
    const cacheKey = { kind: "task" as const, agent: "a1", taskId: sent.taskId };
    const queryKey = taskQueryKey("a1", sent.taskId);

    ensureSynced(client, qc, cacheKey, queryKey);
    const subscribersBefore = client.cache.getSnapshot(cacheKey)?.subscribers;
    ensureSynced(client, qc, cacheKey, queryKey);
    expect(client.cache.getSnapshot(cacheKey)?.subscribers).toBe(subscribersBefore);
  });

  it("releases the a2a-query-side subscription when TanStack removes the query (gc)", async () => {
    const mock = new MockA2AAgent(echoExecutor());
    const client = new A2AQuery({ agents: { a1: { url: mock.url, fetchImpl: mock.fetchImpl } }, taskPollMs: 15 });
    const sent = (await client.sendMessage("a1", msg("hi"))) as { taskId: string };
    const qc = new QueryClient();
    const cacheKey = { kind: "task" as const, agent: "a1", taskId: sent.taskId };
    const queryKey = taskQueryKey("a1", sent.taskId);

    ensureSynced(client, qc, cacheKey, queryKey);
    expect(client.cache.getSnapshot(cacheKey)?.subscribers).toBeGreaterThan(0);

    qc.setQueryData(queryKey as unknown[], { seed: true });
    qc.getQueryCache().remove(qc.getQueryCache().find({ queryKey: queryKey as unknown[] })!);

    expect(client.cache.getSnapshot(cacheKey)?.subscribers).toBe(0);
  });
});

describe("tag-wide fallback for queries without a live subscription", () => {
  const setup = () => {
    const mock = new MockA2AAgent(echoExecutor());
    const client = new A2AQuery({ agents: { a1: { url: mock.url, fetchImpl: mock.fetchImpl } }, taskPollMs: 15 });
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    const seed = (key: readonly unknown[]) => qc.setQueryData(key as unknown[], { seeded: true });
    const invalidated = (key: readonly unknown[]) => qc.getQueryState(key as unknown[])?.isInvalidated;
    return { client, qc, seed, invalidated };
  };
  const statusPush = (taskId: string): StreamResponse =>
    ({ payload: { $case: "statusUpdate", value: { taskId, status: { state: TaskState.TASK_STATE_WORKING } } } }) as never;
  const artifactPush = (taskId: string, artifactId: string): StreamResponse =>
    ({ payload: { $case: "artifactUpdate", value: { taskId, artifact: { artifactId, parts: [] }, append: false } } }) as never;

  it("a push invalidates an unobserved query, and leaves other tasks and agents alone", () => {
    const { client, qc, seed, invalidated } = setup();
    const keys = [taskQueryKey("a1", "t1"), taskQueryKey("a1", "t2"), taskQueryKey("a2", "t1"), cardQueryKey("a1")];
    keys.forEach(seed);
    attachA2aqSync(client, qc);

    client.ingestPush("a1", statusPush("t1"));

    expect(keys.map(invalidated)).toEqual([true, false, false, false]);
  });

  it("a push reaches a hand-written artifact query, also when the task id contains colons", () => {
    const { client, qc, seed, invalidated } = setup();
    const key = artifactQueryKey("a1", "urn:task:1", "out");
    seed(key);
    attachA2aqSync(client, qc);

    client.ingestPush("a1", artifactPush("urn:task:1", "out"));

    expect(invalidated(key)).toBe(true);
  });

  it("app-called invalidateTags covers card and agent-wide tags", () => {
    const { client, qc, seed, invalidated } = setup();
    const [card, task] = [cardQueryKey("a1"), taskQueryKey("a1", "t1")];
    [card, task].forEach(seed);
    attachA2aqSync(client, qc);

    client.cache.invalidateTags([cardTag("a1")]);
    expect([invalidated(card), invalidated(task)]).toEqual([true, false]);
    client.cache.invalidateTags([agentTag("a1")]);
    expect(invalidated(task)).toBe(true);
  });

  it("an active but not yet mirrored query refetches through its queryFn and is mirrored from then on", async () => {
    const { client, qc, seed } = setup();
    const { taskId } = (await client.sendMessage("a1", msg("hi"))) as { taskId: string };
    const options = a2aqTaskQueryOptions(client, "a1", taskId, { staleTime: Infinity });
    seed(options.queryKey);
    attachA2aqSync(client, qc);
    const stop = new QueryObserver(qc, options as never).subscribe(() => {});

    client.ingestPush("a1", statusPush(taskId));

    await expect.poll(() => qc.getQueryData(options.queryKey)).toMatchObject({ id: taskId });
    expect(client.cache.getSnapshot({ kind: "task", agent: "a1", taskId })?.subscribers).toBe(1);
    stop();
  });

  it("mirrors, but does not invalidate, a query with a live subscription", () => {
    const { client, qc, seed, invalidated } = setup();
    const key = taskQueryKey("a1", "t1");
    seed(key);
    ensureSynced(client, qc, { kind: "task", agent: "a1", taskId: "t1" }, key);

    client.ingestPush("a1", statusPush("t1"));

    expect(qc.getQueryData(key as unknown[])).toMatchObject({ id: "t1" });
    expect(invalidated(key)).toBe(false);
  });

  it("listens once per pair, stops at teardown, and starts again with the next attach", () => {
    const { client, qc, seed } = setup();
    seed(taskQueryKey("a1", "t1"));
    let calls = 0;
    const original = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = ((...args: Parameters<typeof original>) => (calls++, original(...args))) as typeof original;

    attachA2aqSync(client, qc);
    const teardown = attachA2aqSync(client, qc);
    client.ingestPush("a1", statusPush("t1"));
    expect(calls).toBe(1);
    teardown();
    client.ingestPush("a1", statusPush("t1"));
    expect(calls).toBe(1);
    attachA2aqSync(client, qc);
    client.ingestPush("a1", statusPush("t1"));
    expect(calls).toBe(2);
  });
});
