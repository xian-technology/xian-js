import { describe, expect, it, vi } from "vitest";

import { AbciError, XianClient, rewardsReceived } from "../src/index";

function indexedClient(...pages: unknown[]) {
  const fetchFn = vi.fn(async () => Response.json({
    result: { response: { code: 0, info: "dict", value: btoa(JSON.stringify(pages.shift())) } }
  }));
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
