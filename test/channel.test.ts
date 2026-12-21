import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelBridge, pollIntervalMs, type CallRemote, type Notify } from "../src/channel/bridge.js";
import { connect, signIn, testInstance } from "./helpers.js";

const reference = "example";
const index = { project: { name: "Survey" }, title: "Notes", documents: [], cursor: "1" };
const changes = { cursor: "2", events: [{ type: "brain.updated", clientName: "Writer" }] };
const ok = (body: unknown) => ({ ok: true as const, body });
const closed = { ok: false as const, error: { code: "brain_closed", message: "Closed" } };
const request = (id: string) => ({ id, reference, title: "Check " + id, to: "Reader", status: "open", createdBy: {} });

function failedSend() {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = new Error("Connection interrupted");
  const notify = vi.fn<Notify>().mockResolvedValue(undefined);
  const rejectNext = () => notify.mockRejectedValueOnce(failure);
  return { logged, failure, notify, rejectNext };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("channel poll interval", () => {
  it("uses ten seconds when the setting is absent, blank, malformed or non-finite", () => {
    for (const value of [undefined, "", "  ", "10s", "2 0", "NaN", "Infinity", "-Infinity", "1e400"]) {
      expect(pollIntervalMs(value), String(value)).toBe(10_000);
    }
  });

  it("keeps the two-second floor and supports fractional seconds", () => {
    for (const value of ["-90", "0", "0.5", "2"]) expect(pollIntervalMs(value)).toBe(2_000);
    expect(pollIntervalMs(" 2.75 ")).toBe(2_750);
    expect(pollIntervalMs("12.3456")).toBe(12_345);
    expect(pollIntervalMs("90")).toBe(90_000);
  });

  it("stays within Node’s timer range even when converting seconds would overflow", () => {
    expect(pollIntervalMs("2147483")).toBe(2_147_483_000);
    for (const value of ["2147483.647", "2147483.648", "2147484", "1e307"]) {
      expect(pollIntervalMs(value), value).toBe(2_147_483_647);
    }
  });
});

describe("channel delivery", () => {
  it("counts compact pages and fetches announcement metadata without result text on later polls", async () => {
    const notify = vi.fn<Notify>();
    const pages: Record<string, unknown>[] = [];
    const bridge = new ChannelBridge(async (name, args) => {
      if (name === "read_index") {
        expect(args).toEqual({ reference, compact: true });
        return ok(index);
      }
      if (name === "get_changes") return ok({ cursor: "1", events: [] });
      pages.push(args);
      const older = !!args.cursor;
      const id = older ? "earlier" : "recent";
      const requests = args.compact ? [{ id }] : [request(id), {
        ...request("new-" + id), createdBy: { clientName: "Surveyor" }, deliverTo: "Field notebook", hasResult: true,
      }];
      return ok({ requests, hasMore: !older, nextCursor: older ? null : "older" });
    }, notify);
    await bridge.watch(reference);
    expect(await bridge.watchRequests("Reader")).toEqual({ ok: true, to: "Reader", waiting: 2 });
    await bridge.poll();
    expect(await bridge.watchRequests("Reader")).toMatchObject({ waiting: 2 });
    const count = [{ to: "Reader", compact: true }, { to: "Reader", compact: true, cursor: "older" }];
    expect(pages).toEqual([...count, { to: "Reader", omit_results: true }, { to: "Reader", omit_results: true, cursor: "older" }, ...count]);
    expect(notify.mock.calls.map(([, meta]) => meta.request_id)).toEqual(["new-earlier", "new-recent"]);
    expect(notify.mock.calls[0]![0]).toMatch(/Surveyor asked Reader:.*Deliver to: Field notebook/);
  });

  it("never announces a compact page returned after another call has started the same watch", async () => {
    const notify = vi.fn<Notify>();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const bridge = new ChannelBridge(async (_, args) => {
      calls++;
      if (calls === 1) return { ok: false, error: { code: "unauthorized", message: "Sign in." } };
      if (calls === 2) {
        await pending;
        return ok({ requests: [{ id: "new" }] });
      }
      return ok({ requests: args.compact ? [] : [request("new")] });
    }, notify);
    await bridge.watchRequests("Reader");
    const polling = bridge.poll();
    expect(await bridge.watchRequests("Reader")).toMatchObject({ waiting: 0 });
    release();
    await polling;
    expect(notify).not.toHaveBeenCalled();
    await bridge.poll();
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Check new"), expect.objectContaining({ request_id: "new" }));
  });

  it("reads every request page before announcing arrivals and retries an interrupted page", async () => {
    const notify = vi.fn<Notify>();
    let watching = false;
    let busy = true;
    const bridge = new ChannelBridge(async (_, args) => {
      expect(args.to).toBe("Reader");
      if (!args.cursor) return ok({ requests: [request(watching ? "second" : "old")], hasMore: true, nextCursor: "older" });
      expect(args.cursor).toBe("older");
      if (watching && busy) {
        busy = false;
        return { ok: false, error: { code: "unavailable", message: "Retry later" } };
      }
      return ok({ requests: (watching ? ["first", "old", "older"] : ["older"]).map(request), hasMore: false });
    }, notify);
    expect(await bridge.watchRequests("Reader")).toEqual({ ok: true, to: "Reader", waiting: 2 });
    watching = true;
    await bridge.poll();
    expect(notify).not.toHaveBeenCalled();
    await bridge.poll();
    await bridge.poll();
    expect(notify.mock.calls.map(([, meta]) => meta.request_id)).toEqual(["first", "second"]);
  });

  it("refuses repeated request cursors without treating a partial page as a new watch", async () => {
    let attempts = 0;
    const bridge = new ChannelBridge(async () => {
      if (++attempts > 2) throw new Error("The bridge requested the same page twice.");
      return ok({ requests: [request("old")], hasMore: true, nextCursor: "same" });
    }, vi.fn());
    expect(await bridge.watchRequests("Reader")).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(attempts).toBe(2);
  });

  it.each([
    ["change", ok(changes), { reference, cursor: "2", events: "1" }],
    ["resync", ok({ cursor: "3", resyncRequired: true }), { reference, cursor: "3", resync: "true" }],
    ["closure", closed, { reference, closed: "true" }],
  ] as const)("retries a failed %s notice, then stops repeating it", async (_, pending, meta) => {
    const { logged, failure, notify, rejectNext } = failedSend();
    const bridge = new ChannelBridge(async (name, args) => {
      if (name === "read_index") return ok(index);
      return args.cursor === "1" ? pending : ok({ cursor: args.cursor, events: [] });
    }, notify);
    await bridge.watch(reference);
    rejectNext();
    await bridge.poll();
    expect(logged).toHaveBeenCalledWith(expect.any(String), failure);
    expect(bridge.watched()).toMatchObject([{ cursor: "1" }]);
    await bridge.poll();
    await bridge.poll();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(expect.any(String), meta);
    if ("closed" in meta) expect(bridge.watched()).toEqual([]);
    else expect(bridge.watched()).toMatchObject([{ cursor: meta.cursor }]);
  });

  it("retries only the requests it could not announce, oldest first", async () => {
    const { notify, rejectNext } = failedSend();
    const requests = [request("existing")];
    const bridge = new ChannelBridge(async () => ok({ requests }), notify);
    await bridge.watchRequests("Reader");
    requests.unshift(request("third"), request("second"), request("first"));
    notify.mockResolvedValueOnce(undefined);
    rejectNext();
    await bridge.poll();
    await bridge.poll();
    await bridge.poll();
    expect(notify.mock.calls.map(([, meta]) => meta.request_id)).toEqual(["first", "second", "second", "third"]);
  });

  it("does not acknowledge new requests when the user repeats a watch", async () => {
    const requests = [request("existing")];
    const notify = vi.fn<Notify>();
    const bridge = new ChannelBridge(async () => ok({ requests }), notify);
    await bridge.watchRequests("Reader");
    requests.unshift(request("new"));
    expect(await bridge.watchRequests(" reader ")).toMatchObject({ ok: true, waiting: 2 });
    await bridge.poll();
    await bridge.poll();
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ request_id: "new" }));
  });

  it("retries watch confirmations after sign-in without losing changes received during the retry", async () => {
    const { notify, rejectNext } = failedSend();
    let signedIn = false;
    const requests = [request("existing")];
    const bridge = new ChannelBridge(async (name, args) => {
      if (!signedIn) return { ok: false, error: { code: "unauthorized", message: "Sign in." } };
      if (name === "list_requests") return ok({ requests });
      if (name === "read_index") return ok(index);
      return args.cursor === "1" ? ok(changes) : ok({ cursor: "2", events: [] });
    }, notify);
    await bridge.watch(reference);
    await bridge.watchRequests("Reader");
    signedIn = true;
    rejectNext();
    rejectNext();
    await bridge.poll();
    requests.unshift(request("new"));
    await bridge.poll();
    await bridge.poll();
    await bridge.poll();
    const delivered = notify.mock.calls.slice(2).map(([, meta]) => meta);
    expect(delivered).toHaveLength(4);
    expect(delivered).toContainEqual({ reference, cursor: "1" });
    expect(delivered).toContainEqual({ kind: "request", to: "Reader" });
    expect(delivered).toContainEqual({ reference, cursor: "2", events: "1" });
    expect(delivered).toContainEqual(expect.objectContaining({ request_id: "new" }));
  });

  it("ignores a late closure for a watch the user stopped and replaced", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const notify = vi.fn<Notify>();
    const call: CallRemote = async (name) => {
      if (name === "read_index") return ok(index);
      await pending;
      return closed;
    };
    const bridge = new ChannelBridge(call, notify);
    await bridge.watch(reference);
    const polling = bridge.poll();
    expect(bridge.unwatch(reference)).toBe(true);
    await bridge.watch(reference);
    release();
    await polling;
    expect(notify).not.toHaveBeenCalled();
    expect(bridge.watched()).toMatchObject([{ reference, cursor: "1" }]);
  });

  it("drops pending request notifications when the user stops watching", async () => {
    const notify = vi.fn<Notify>();
    const requests = [request("existing")];
    const bridge = new ChannelBridge(async () => ok({ requests }), notify);
    await bridge.watchRequests("Reader");
    requests.unshift(request("new"));
    const polling = bridge.poll();
    expect(bridge.unwatchRequests("Reader")).toBe(true);
    await polling;
    expect(notify).not.toHaveBeenCalled();
  });

  it("keeps the cursor when the new index is temporarily unavailable", async () => {
    const notify = vi.fn<Notify>();
    let reads = 0;
    const bridge = new ChannelBridge(async (name, args) => {
      if (name === "get_changes") return args.cursor === "1" ? ok(changes) : ok({ events: [], cursor: "2" });
      if (++reads === 1) return ok(index);
      if (reads === 2) return { ok: false, error: { code: "unavailable", message: "Offline" } };
      return ok({ ...index, title: "New name", cursor: "2" });
    }, notify);
    await bridge.watch(reference);
    await bridge.poll();
    expect(notify).not.toHaveBeenCalled();
    expect(bridge.watched()).toMatchObject([{ cursor: "1" }]);
    await bridge.poll();
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Survey / New name"), { reference, events: "1", cursor: "2" });
    expect(bridge.watched()).toMatchObject([{ cursor: "2" }]);
  });

  it("refreshes task and request titles from real metadata-only changes", async () => {
    const t = testInstance();
    const writer = await connect(t.fetch, (await signIn(t.fetch, "Writer")).access_token);
    const reader = await connect(t.fetch, (await signIn(t.fetch, "Channel", "brain:read")).access_token);
    const notes: string[] = [];
    const bridge = new ChannelBridge(async (name, args) => {
      const r = await reader.call(name, args);
      return r.isError ? { ok: false, error: r.body.error } : ok(r.body);
    }, async (text) => { notes.push(text); });
    const { reference } = (await writer.call("create_brain", { project: "Survey", title: "Original" })).body;
    const { request } = (await writer.call("create_request", { reference, to: "Reader", title: "First title" })).body;
    await bridge.watch(reference);
    await writer.call("update_brain", { reference, title: "Research", description: "Private description" });
    await bridge.poll();
    expect(bridge.watched()[0]?.title).toBe("Research");
    expect(notes[0]).toContain("Survey / Research");
    expect(notes[0]).not.toContain("Private description");
    await writer.call("update_request", { reference, request_id: request.id, base_revision: 1, title: "Check the figures", details: "Private details" });
    await bridge.poll();
    expect(notes[1]).toContain('updated request "Check the figures"');
    expect(notes[1]).not.toContain("Private details");
    await writer.client.close();
    await reader.client.close();
  });
});
