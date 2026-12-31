import { describe, expect, it, vi } from "vitest";

import { AbciError, XianClient, rewardsReceived } from "../src/index";

function indexedClient(...pages: unknown[]) {
  const fetchFn = vi.fn(async () => {
    const page = pages.shift();
    const info = Array.isArray(page) ? "list" : "dict";
    return Response.json({
      result: { response: { code: 0, info, value: btoa(JSON.stringify(page)) } }
    });
  });
  return new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });
}

describe("filtered event pages", () => {
  it("includes the first event when it is also the end of the scan", async () => {
    const client = indexedClient({ items: [{ id: 1 }], scanned_id: 1, full: false });
    await expect(client.getEventPage("currency", "Transfer", {})).resolves.toMatchObject({
      items: [{ id: 1 }], scannedId: 1, full: false
    });
  });

  it("does not count the same reward twice when the next page repeats it", async () => {
    const claim = { id: 5, data_indexed: { recipient: "alice" }, data: { amount: 7 } };
    const client = indexedClient(
      { items: [claim], scanned_id: 7, full: true },
      { items: [claim], scanned_id: 8, full: false }
    );
    await expect(rewardsReceived(client, "alice")).resolves.toBeNull();
  });

  it("advances past nonmatches and accepts an empty final page", async () => {
    const client = indexedClient(
      { items: [], scanned_id: 4, full: true },
      { items: [{ id: 5, data_indexed: { recipient: "alice" }, data: { amount: 7 } }], scanned_id: 7, full: true },
      { items: [], scanned_id: 7, full: false }
    );
    await expect(rewardsReceived(client, "alice")).resolves.toBe("7");
  });

  it.each([
    { items: null, scanned_id: 5, full: false },
    { items: [], scanned_id: "5", full: false },
    { items: [], scanned_id: 5 },
    { items: [], scanned_id: 5, full: "false" },
    { items: [], scanned_id: 4, full: true },
    { items: [], scanned_id: 3, full: false },
    { items: [], scanned_id: 4.5, full: true },
    { items: [], scanned_id: Number.MAX_SAFE_INTEGER + 1, full: false },
    { items: [null], scanned_id: 8, full: true },
    { items: [{}], scanned_id: 8, full: true },
    { items: [{ id: 5 }, { id: 5 }], scanned_id: 8, full: false },
    { items: [{ id: 7 }, { id: 6 }], scanned_id: 8, full: false },
    { items: [{ id: 9 }], scanned_id: 8, full: false }
  ])("rejects inconsistent page %j", async (page) => {
    const client = indexedClient();
    vi.spyOn(client, "abciValue").mockResolvedValue(page);
    await expect(client.getEventPage("currency", "Transfer", {}, { afterId: 4 })).rejects.toThrow(AbciError);
  });
});

describe("resuming unfiltered event history", () => {
  it("does not mistake a malformed result for the end of the stream", async () => {
    const client = indexedClient({ items: [{ id: 5 }] });
    await expect(client.listEvents("currency", "Transfer", { afterId: 4 })).rejects.toThrow(AbciError);
  });

  it.each([
    [4, 5], [5, 5], [6, 5], [5, null], [5, true], [5, { __big_int__: "9007199254740992" }]
  ])("rejects a page with IDs %s and %s after 4", async (first, second) => {
    const client = indexedClient([{ id: first }, { id: second }]);
    await expect(client.listEvents("currency", "Transfer", { afterId: 4 })).rejects.toThrow(AbciError);
  });

  it("accepts gaps, an empty end and newest-first offset reads", async () => {
    const client = indexedClient([{ id: 5 }, { id: 9 }], [], [{ id: 9 }, { id: 5 }]);
    const list = (afterId?: number) => client.listEvents("currency", "Transfer", { afterId });
    expect((await list(4)).map(row => row.id)).toEqual([5, 9]);
    expect(await list(9)).toEqual([]);
    expect((await list()).map(row => row.id)).toEqual([9, 5]);
  });

  it.each([NaN, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "never replaces an invalid cursor %s with a newest-first read", async (afterId) => {
      const client = indexedClient([{ id: 8 }]);
      const read = vi.spyOn(client, "abciValue");
      await expect(client.listEvents("currency", "Transfer", { afterId })).rejects.toThrow(/afterId/);
      await expect(client.getEventPage("currency", "Transfer", {}, { afterId })).rejects.toThrow(/afterId/);
      expect(read).not.toHaveBeenCalled();
    }
  );
});
