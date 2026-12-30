import { describe, expect, it, vi } from "vitest";
import { AbciError, nameCalls, nameOffer, namePrice, nameStanding, ownedNames, ownedPicture, ownedPictures } from "../src/index.js";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const PNG = { mime_type: "image/png", encoding: "base64", content: "iVBORw0K", chunk_count: 1, content_locked: true, uri: "" };
const PNG_URL = "data:image/png;base64,iVBORw0K";

interface Name { owner: string; expires?: string | null; records?: Record<string, unknown> }
interface Event { contract?: string; event: string; fields: Record<string, unknown> }
interface Chain {
  names?: Record<string, Name>;
  primary?: string | null;
  tokens?: Record<string, Record<string, unknown>>;
  events?: Event[];
  sent?: string[];
  state?: Record<string, unknown>;
  index?: boolean;
  failure?: Error;
}

/** A node with the registry, a contract `currency` and the collection `con_pixels`. */
function node({ names = {}, primary = null, tokens = {}, events = [], sent = [], state = {}, index = true, failure }: Chain = {}) {
  let running = 0;
  const indexed = () => { if (!index) throw new AbciError("BDS service is not initialized"); };
  const answers: Record<string, (kwargs: Record<string, unknown>) => unknown> = {
    "con_nameservice.primary_name": () => primary,
    "con_nameservice.resolve": ({ name }) => names[name as string]?.owner ?? null,
    "con_nameservice.expiry_of": ({ name }) => names[name as string]!.expires ?? null,
    "con_nameservice.get_records": ({ name }) => names[name as string]!.records ?? {},
    "con_pixels.token_metadata": ({ token_id }) => {
      const token = tokens[token_id as string];
      if (!token) throw new Error("Token does not exist.");
      return token;
    }
  };
  const page = (matching: Event[]) => matching.map(({ contract, event, fields }) =>
    ({ contract: contract ?? "con_nameservice", event, dataIndexed: fields, data: {} }));
  return {
    call: vi.fn(async ({ contract, function: method, kwargs }: { contract: string; function: string; kwargs: Record<string, unknown> }) => {
      if (failure) throw failure;
      // A node answers only two of these at a time; the wallet has other questions too.
      if (++running > 1) throw new Error("Simulation capacity exceeded on this node; retry later");
      await Promise.resolve();
      running--;
      return answers[`${contract}.${method}`]!(kwargs);
    }),
    getContractMethods: vi.fn(async (contract: string) =>
      ({ currency: [{ name: "transfer" }], con_pixels: [{ name: "token_metadata" }], con_nameservice: [{ name: "resolve" }] })[contract] ?? []),
    getState: vi.fn(async (contract: string, variable: string, keys: string[] = []) => state[[contract, variable, ...keys].join(".")] ?? null),
    getEventPage: vi.fn(async (contract: string, event: string, filters: Record<string, string>, { afterId = 0 } = {}) => {
      indexed();
      // Two events are scanned at a time, matching or not.
      const all = events.filter((entry) => (entry.contract ?? "con_nameservice") === contract && entry.event === event);
      const scanned = all.slice(afterId, afterId + 2);
      return {
        items: page(scanned.filter(({ fields }) => Object.entries(filters).every(([key, value]) => fields[key] === value))),
        scannedId: afterId + scanned.length,
        full: scanned.length === 2
      };
    }),
    getRecentEvents: vi.fn(async () => { indexed(); return { items: page(events) }; }),
    listTxsBySender: vi.fn(async () => { indexed(); return sent.map((contract) => ({ contract })); })
  } as unknown as Parameters<typeof ownedPictures>[0] & Record<string, ReturnType<typeof vi.fn>>;
}

const registered = (name: string, owner = ALICE): Event => ({ event: "NameRegistered", fields: { name, owner } });

describe("ownedNames", () => {
  it("lists registered, received, chosen and remembered names once, in order", async () => {
    const chain = node({
      names: Object.fromEntries(["zoe", "bought", "alice", "typed"].map((name) => [name, { owner: ALICE }])),
      primary: "alice",
      events: [registered("other", BOB), registered("other2", BOB), registered("zoe"), registered("alice"),
        { event: "NameTransferred", fields: { name: "bought", from: BOB, to: ALICE } }]
    });
    const { names, complete } = await ownedNames(chain, ALICE, ["typed", "zoe"]);
    expect(names.map(({ name, primary }) => [name, primary])).toEqual([["alice", true], ["bought", false], ["typed", false], ["zoe", false]]);
    expect(complete).toBe(true);
  });

  it("leaves out names that expired or belong to somebody else now", async () => {
    const chain = node({ names: { sold: { owner: BOB } }, events: [registered("sold"), registered("expired")] });
    expect((await ownedNames(chain, ALICE)).names).toEqual([]);
  });

  it("reads the expiry as UTC, and none while the start time is not known", async () => {
    const chain = node({ names: {
      alice: { owner: ALICE, expires: "2027-12-23 17:25:23.274418" }, whole: { owner: ALICE, expires: "2027-12-23 17:25:23" }, fresh: { owner: ALICE }
    } });
    const { names } = await ownedNames(chain, ALICE, ["alice", "fresh", "whole"]);
    expect(names.map(({ expires }) => expires)).toEqual([new Date("2027-12-23T17:25:23Z"), null, new Date("2027-12-23T17:25:23Z")]);
  });

  it("tells a name bought forever from one whose start time is not known", async () => {
    const chain = node({ names: { alice: { owner: ALICE }, fresh: { owner: ALICE } }, state: { "con_nameservice.permanent.alice": true } });
    const { names } = await ownedNames(chain, ALICE, ["alice", "fresh"]);
    expect(names.map(({ expires }) => expires)).toEqual(["forever", null]);
  });

  it("refuses an expiry it cannot read instead of calling it a new name", async () => {
    await expect(ownedNames(node({ names: { alice: { owner: ALICE, expires: "soon" } } }), ALICE, ["alice"])).rejects.toThrow("con_nameservice");
  });

  it("tells a picture that shows from one that was set but does not", async () => {
    const chain = node({
      names: {
        one: { owner: ALICE, records: { avatar: "xsc005:con_pixels/7" } }, two: { owner: ALICE, records: { avatar: "xsc005:con_pixels/sold" } }, three: { owner: ALICE }
      },
      tokens: { 7: { ...PNG, owner: ALICE }, sold: { ...PNG, owner: BOB } }
    });
    const { names } = await ownedNames(chain, ALICE, ["one", "three", "two"]);
    expect(names.map(({ avatar, image }) => [avatar, image])).toEqual([
      ["xsc005:con_pixels/7", PNG_URL], [null, null], ["xsc005:con_pixels/sold", null]
    ]);
  });

  it("says that names may be missing when the node keeps no index", async () => {
    const chain = node({ names: { alice: { owner: ALICE }, typed: { owner: ALICE } }, primary: "alice", index: false });
    const { names, complete } = await ownedNames(chain, ALICE, ["typed"]);
    expect(names.map(({ name }) => name)).toEqual(["alice", "typed"]);
    expect(complete).toBe(false);
  });

  it("stops scanning a very long history and says so", async () => {
    const chain = node({ events: Array.from({ length: 200 }, (_, index) => registered(`name${index}`, BOB)) });
    expect((await ownedNames(chain, ALICE)).complete).toBe(false);
    // 20 pages of registrations and the one page without transfers.
    expect(chain.getEventPage!).toHaveBeenCalledTimes(21);
  });

  it("passes over an event it cannot read", async () => {
    const chain = node({ names: { alice: { owner: ALICE } } });
    chain.getEventPage!.mockResolvedValue({ items: [{ dataIndexed: null }, { dataIndexed: { name: 7 } }, { dataIndexed: { name: "alice" } }], scannedId: 3, full: false });
    expect((await ownedNames(chain, ALICE)).names).toHaveLength(1);
  });

  it("does not report an unreachable node as an account without names", async () => {
    const failure = new TypeError("fetch failed");
    await expect(ownedNames(node({ failure }), ALICE)).rejects.toBe(failure);
  });
});

describe("nameStanding", () => {
  const chain = () => node({ names: { alice: { owner: ALICE } } });

  it.each([["Alice", ALICE, "own"], ["alice", BOB, "taken"], ["nobody", ALICE, "free"], ["currency", ALICE, "contract"]])(
    "%s for %s is %s", async (name, account, standing) => {
      expect(await nameStanding(chain(), name, account)).toBe(standing);
    });

  it("does not call text free that can never be a name", async () => {
    expect(await nameStanding(chain(), "no dots.", ALICE)).toBe("invalid");
  });
});

describe("nameOffer", () => {
  const terms = {
    "con_nameservice.enabled": true, "con_nameservice.mint_price": 5, "con_nameservice.registration_period": 365,
    "con_nameservice.forever_price": 100,
    [`currency.approvals.${ALICE}.con_nameservice`]: { __fixed__: "2.5" }
  };

  it("tells the price, the period and what is approved already", async () => {
    expect(await nameOffer(node({ state: terms }), ALICE)).toEqual({ open: true, price: "5", days: 365, foreverPrice: "100", approved: "2.5" });
    expect(await nameOffer(node({ state: terms }), BOB)).toMatchObject({ approved: "0" });
  });

  it("knows a registry that is closed for registrations, and a network without one", async () => {
    expect(await nameOffer(node({ state: { ...terms, "con_nameservice.enabled": false } }), ALICE)).toMatchObject({ open: false });
    expect(await nameOffer(node(), ALICE)).toBeNull();
  });

  it("offers no name forever where the registry sells none", async () => {
    const offer = await nameOffer(node({ state: { ...terms, "con_nameservice.forever_price": null } }), ALICE);
    expect(offer).toMatchObject({ price: "5", foreverPrice: null });
    expect(() => namePrice(offer!, "forever")).toThrow("forever");
  });

  it("knows the price of each choice", async () => {
    const offer = await nameOffer(node({ state: terms }), ALICE);
    expect(namePrice(offer!, "period")).toBe("5");
    expect(namePrice(offer!, "forever")).toBe("100");
  });

  it("refuses terms it cannot read", async () => {
    await expect(nameOffer(node({ state: { ...terms, "con_nameservice.forever_price": "cheap" } }), ALICE)).rejects.toThrow("con_nameservice");
    await expect(nameOffer(node({ state: { ...terms, "con_nameservice.mint_price": "free" } }), ALICE)).rejects.toThrow("con_nameservice");
    await expect(nameOffer(node({ state: { ...terms, "con_nameservice.registration_period": null } }), ALICE)).rejects.toThrow("con_nameservice");
  });
});

describe("ownedPicture", () => {
  const chain = (token: Record<string, unknown>) => node({ tokens: { "frame/7": { ...PNG, owner: ALICE, name: "Snek", ...token } } });

  it("finds an NFT of the account by its collection and token", async () => {
    const picture = { avatar: "xsc005:con_pixels/frame/7", title: "Snek", image: PNG_URL };
    expect(await ownedPicture(chain({}), ALICE, " con_pixels/frame/7 ")).toEqual(picture);
    expect(await ownedPicture(chain({}), ALICE, "xsc005:con_pixels/frame/7")).toEqual(picture);
  });

  it("names a token without a title by its ID", async () => {
    expect(await ownedPicture(chain({ name: "" }), ALICE, "con_pixels/frame/7")).toMatchObject({ title: "frame/7" });
  });

  it("offers no picture that others would not see", async () => {
    expect(await ownedPicture(chain({ owner: BOB }), ALICE, "con_pixels/frame/7")).toBeNull();
    expect(await ownedPicture(chain({ content: "", uri: "https://example.com/7.png" }), ALICE, "con_pixels/frame/7")).toBeNull();
    expect(await ownedPicture(chain({}), ALICE, "con_pixels/8")).toBeNull();
    expect(await ownedPicture(chain({}), ALICE, "https://example.com/7.png")).toBeNull();
  });

  it("offers no token whose name does not fit into a record", async () => {
    const [fits, tooLong] = [256, 257].map((length) => "7".repeat(length - "xsc005:con_pixels/".length));
    const long = node({ tokens: { [fits!]: { ...PNG, owner: ALICE }, [tooLong!]: { ...PNG, owner: ALICE } } });
    expect(await ownedPicture(long, ALICE, `con_pixels/${fits}`)).not.toBeNull();
    expect(await ownedPicture(long, ALICE, `con_pixels/${tooLong}`)).toBeNull();
  });
});

describe("ownedPictures", () => {
  const transfer = (token_id: string | undefined, to: string, contract = "con_pixels"): Event =>
    ({ contract, event: "Transfer", fields: { from: BOB, to, ...(token_id ? { token_id } : {}) } });

  it("finds NFTs that were received or minted, the newest first and each once", async () => {
    const chain = node({
      tokens: { 1: { ...PNG, owner: ALICE }, 2: { ...PNG, owner: ALICE }, 3: { ...PNG, owner: BOB } },
      events: [transfer("1", ALICE), transfer("2", ALICE), transfer("3", ALICE), transfer("1", BOB), transfer("1", ALICE), transfer("9", BOB)]
    });
    expect((await ownedPictures(chain, ALICE)).map(({ avatar }) => avatar)).toEqual(["xsc005:con_pixels/1", "xsc005:con_pixels/2"]);
  });

  it("also looks into collections the account used itself, but not into tokens", async () => {
    const chain = node({ tokens: { 1: { ...PNG, owner: ALICE } }, events: [transfer("1", ALICE)], sent: ["currency", "con_pixels"] });
    chain.getRecentEvents!.mockResolvedValue({ items: [{ contract: "currency", event: "Transfer", dataIndexed: { to: ALICE }, data: {} }] });
    expect(await ownedPictures(chain, ALICE)).toHaveLength(1);
    expect(chain.getEventPage!.mock.calls.map(([contract]) => contract)).toEqual(["con_pixels"]);
  });

  it("stops after a page full of pictures", async () => {
    const ids = Array.from({ length: 40 }, (_, index) => String(index));
    const chain = node({ tokens: Object.fromEntries(ids.map((id) => [id, { ...PNG, owner: ALICE }])), events: ids.map((id) => transfer(id, ALICE)) });
    expect(await ownedPictures(chain, ALICE)).toHaveLength(24);
  });

  it("leaves out a collection whose history does not arrive", async () => {
    const chain = node({ sent: ["con_pixels"] });
    chain.getEventPage!.mockRejectedValue(new TypeError("fetch failed"));
    expect(await ownedPictures(chain, ALICE)).toEqual([]);
  });

  it("finds nothing on a node without an index", async () => {
    expect(await ownedPictures(node({ index: false }), ALICE)).toEqual([]);
  });
});

describe("nameCalls", () => {
  it("builds the calls of the registry", () => {
    const registry = { contract: "con_nameservice" };
    expect(nameCalls.approve("5")).toEqual({ contract: "currency", function: "approve", kwargs: { amount: { __fixed__: "5" }, to: "con_nameservice" } });
    expect(nameCalls.register("alice")).toEqual({ ...registry, function: "mint_name", kwargs: { name: "alice" } });
    expect(nameCalls.renew("alice")).toEqual({ ...registry, function: "renew_name", kwargs: { name: "alice" } });
    expect(nameCalls.register("alice", "forever")).toEqual({ ...registry, function: "mint_name", kwargs: { name: "alice", forever: true } });
    expect(nameCalls.renew("alice", "forever")).toEqual({ ...registry, function: "renew_name", kwargs: { name: "alice", forever: true } });
    // An older registry does not know the choice.
    expect(nameCalls.register("alice", "period").kwargs).toEqual({ name: "alice" });
    expect(nameCalls.choose("alice")).toEqual({ ...registry, function: "set_primary_name", kwargs: { name: "alice" } });
    expect(nameCalls.picture("alice", "xsc005:con_pixels/7")).toEqual({
      ...registry, function: "set_records", kwargs: { name: "alice", records: { avatar: "xsc005:con_pixels/7" } }
    });
    expect(nameCalls.picture("alice", null).kwargs).toEqual({ name: "alice", records: { avatar: "" } });
  });
});
