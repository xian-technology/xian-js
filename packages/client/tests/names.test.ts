import { crc32, inflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SimulationError, accountName, lookupAccount, nameAvatar, resolveName, xianName } from "../src/index.js";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const PIXELS = {
  owner: ALICE, chunk_count: 1, content_locked: true, content: "0112", mime_type: "application/x.xian.pixelgrid",
  render_schema: "xian.pixelgrid.v2", encoding: "palette-index-64", palette: "00000000ffcc00ff10203080", width: 2, height: 2, uri: ""
};
const SVG = "<svg xmlns='http://www.w3.org/2000/svg'/>";

interface Chain {
  avatar?: unknown;
  token?: Record<string, unknown>;
  chunks?: Record<string, unknown>;
  registry?: boolean;
  failure?: Error;
}

/** A node with the registry `con_nameservice` and the collection `con_pixels`. */
function node({ avatar, token, chunks = {}, registry = true, failure }: Chain = {}) {
  const answers: Record<string, (kwargs: Record<string, unknown>) => unknown> = {
    "con_nameservice.resolve": ({ name }) => (name === "alice" ? ALICE : null),
    "con_nameservice.primary_name": ({ address }) => (address === ALICE ? "alice" : null),
    "con_nameservice.get_records": () => (avatar === undefined ? {} : { avatar }),
    "con_pixels.token_metadata": () => {
      if (!token) throw new SimulationError("AssertionError('Token does not exist.')");
      return token;
    }
  };
  return {
    call: vi.fn(async (request: { contract: string; function: string; kwargs: Record<string, unknown> }) => {
      if (failure) throw failure;
      return answers[`${request.contract}.${request.function}`]!(request.kwargs);
    }),
    getContractMethods: vi.fn(async () => (registry ? [{ name: "resolve", arguments: [] }] : [])),
    getState: vi.fn(async (_contract: string, _variable: string, keys: string[] = []) => chunks[keys.join(":")] ?? null)
  };
}

function decodePng(url: string) {
  const bytes = Buffer.from(url.replace("data:image/png;base64,", ""), "base64");
  const chunks: Record<string, Buffer> = {};
  for (let at = 8; at < bytes.length; ) {
    const length = bytes.readUInt32BE(at);
    expect(bytes.readUInt32BE(at + 8 + length)).toBe(crc32(bytes.subarray(at + 4, at + 8 + length)));
    chunks[bytes.toString("latin1", at + 4, at + 8)] = bytes.subarray(at + 8, at + 8 + length);
    at += length + 12;
  }
  const width = chunks.IHDR!.readUInt32BE(0);
  const height = chunks.IHDR!.readUInt32BE(4);
  // 8 bits per pixel, palette, and nothing compressed, filtered or interlaced in another way.
  expect([...chunks.IHDR!.subarray(8)]).toEqual([8, 3, 0, 0, 0]);
  const rows = inflateSync(chunks.IDAT!);
  expect(rows.length).toBe((width + 1) * height);
  for (let y = 0; y < height; y++) expect(rows[y * (width + 1)]).toBe(0);
  const color = (x: number, y: number) => {
    const index = rows[y * (width + 1) + 1 + x]!;
    return [...chunks.PLTE!.subarray(index * 3, index * 3 + 3), chunks.tRNS![index]];
  };
  return { width, height, color };
}

describe("xianName", () => {
  it("lowercases what can be a name", () => {
    expect(xianName(" Alice7 ")).toBe("alice7");
    expect(xianName("abc")).toBe("abc");
    expect(xianName("a".repeat(32))).toBe("a".repeat(32));
  });

  it.each(["", "ab", "a".repeat(33), ALICE, "con_dex", "al ice", "al.ice", "аlice", "\u212aevin"])("refuses %j", (text) => {
    expect(xianName(text)).toBeNull();
  });
});

describe("resolveName", () => {
  it("returns the account of a name in any letter case", async () => {
    const client = node();
    expect(await resolveName(client, "Alice")).toBe(ALICE);
    expect(client.call).toHaveBeenCalledWith(expect.objectContaining({
      contract: "con_nameservice", function: "resolve", kwargs: { name: "alice" }
    }));
  });

  it("finds nothing for an unknown name and does not ask about other text", async () => {
    const client = node();
    expect(await resolveName(client, "nobody")).toBeNull();
    client.call.mockClear();
    expect(await resolveName(client, "con_dex")).toBeNull();
    expect(client.call).not.toHaveBeenCalled();
  });

  it("finds nothing on a network without a registry", async () => {
    const client = node({ registry: false, failure: new SimulationError("no such contract") });
    expect(await resolveName(client, "alice")).toBeNull();
  });

  it.each([new SimulationError("Simulation capacity exceeded on this node; retry later"), new TypeError("fetch failed")])(
    "does not report a failed question as a free name",
    async (failure) => {
      await expect(resolveName(node({ failure }), "alice")).rejects.toBe(failure);
    }
  );

  it("refuses an answer that is not an account", async () => {
    const client = node();
    client.call.mockResolvedValue({ unexpected: true });
    await expect(resolveName(client, "alice")).rejects.toThrow("con_nameservice");
  });
});

describe("accountName", () => {
  it("returns the name an account chose, if any", async () => {
    expect(await accountName(node(), ALICE)).toBe("alice");
    expect(await accountName(node(), BOB)).toBeNull();
  });
});

describe("nameAvatar", () => {
  const avatarOf = (chain: Chain, account = ALICE) => nameAvatar(node(chain), "alice", account);
  const nft = (token: Record<string, unknown>, avatar = "xsc005:con_pixels/frame/7") => avatarOf({ avatar, token });

  it("draws pixel art of the account's own token, enlarged without blur", async () => {
    const image = decodePng((await nft(PIXELS))!);
    expect([image.width, image.height]).toEqual([256, 256]);
    expect(image.color(0, 0)).toEqual([0, 0, 0, 0]);
    expect(image.color(127, 127)).toEqual([0, 0, 0, 0]);
    expect(image.color(128, 0)).toEqual([0xff, 0xcc, 0, 0xff]);
    expect(image.color(0, 128)).toEqual([0xff, 0xcc, 0, 0xff]);
    expect(image.color(255, 255)).toEqual([0x10, 0x20, 0x30, 0x80]);
  });

  it("draws the first frame of an animation and a wide picture", async () => {
    const image = decodePng((await nft({ ...PIXELS, width: 300, height: 300, content: "1".repeat(90_000) + "0".repeat(90_000), frame_count: 2 }))!);
    expect([image.width, image.height]).toEqual([300, 300]);
    expect(image.color(299, 299)).toEqual([0xff, 0xcc, 0, 0xff]);
  });

  it.each([[1, 1, 256, 256], [512, 1, 512, 1], [1, 512, 1, 512], [256, 255, 256, 255]])(
    "draws a picture of %i by %i pixels",
    async (width, height, drawnWidth, drawnHeight) => {
      const url = (await nft({ ...PIXELS, width, height, content: "1".repeat(width * height) }))!;
      const image = decodePng(url);
      expect([image.width, image.height]).toEqual([drawnWidth, drawnHeight]);
      expect(image.color(drawnWidth - 1, drawnHeight - 1)).toEqual([0xff, 0xcc, 0, 0xff]);
    }
  );

  it("asks the collection for the whole text after the first slash", async () => {
    const client = node({ avatar: "xsc005:con_pixels/frame/7", token: PIXELS });
    await nameAvatar(client, "alice", ALICE);
    expect(client.call).toHaveBeenLastCalledWith(expect.objectContaining({
      contract: "con_pixels", function: "token_metadata", kwargs: { token_id: "frame/7" }
    }));
  });

  it("shows nothing when somebody else owns the token or it is gone", async () => {
    expect(await avatarOf({ avatar: "xsc005:con_pixels/1", token: PIXELS }, BOB)).toBeNull();
    expect(await avatarOf({ avatar: "xsc005:con_pixels/1" })).toBeNull();
  });

  it("returns stored images as data and never as markup", async () => {
    const svg = { ...PIXELS, mime_type: "image/svg+xml", encoding: "utf8", content: SVG };
    expect(await nft(svg)).toBe(`data:image/svg+xml,${encodeURIComponent(SVG)}`);
    expect(await nft({ ...svg, mime_type: "image/png", encoding: "base64", content: "iVBORw0K" })).toBe("data:image/png;base64,iVBORw0K");
  });

  it("puts the parts of a large file together", async () => {
    const token = { ...PIXELS, mime_type: "image/png", encoding: "base64", content: "", chunk_count: 2 };
    const chunks = { "7:0": "iVBO", "7:1": "Rw0K" };
    const avatar = "xsc005:con_pixels/7";
    expect(await avatarOf({ avatar, token, chunks })).toBe("data:image/png;base64,iVBORw0K");
    expect(await avatarOf({ avatar, token, chunks: { "7:0": "iVBO" } })).toBeNull();
    expect(await avatarOf({ avatar, token, chunks: { ...chunks, "7:1": "" } })).toBeNull();
    expect(await avatarOf({ avatar, token: { ...token, content_locked: false }, chunks })).toBeNull();
    const many = (count: number) => avatarOf({
      avatar, token: { ...token, chunk_count: count },
      chunks: Object.fromEntries(Array.from({ length: count }, (_, index) => [`7:${index}`, "AAAA"]))
    });
    expect(await many(10)).toBe(`data:image/png;base64,${"AAAA".repeat(10)}`);
    expect(await many(11)).toBeNull();
  });

  it("returns web addresses, so that the caller decides about loading them", async () => {
    expect(await avatarOf({ avatar: "https://example.com/me.png" })).toBe("https://example.com/me.png");
    expect(await nft({ ...PIXELS, mime_type: "image/png", content: "", uri: "https://example.com/7.png" })).toBe("https://example.com/7.png");
  });

  it.each([
    undefined, "", 7, "http://example.com/me.png", "javascript:alert(1)", "data:image/png;base64,AAAA",
    "xsc005:", "xsc005:con_pixels", "xsc005:con_pixels/", "xsc005:/7", "xsc005:con pixels/7"
  ])("ignores the record %j", async (avatar) => {
    expect(await avatarOf({ avatar, token: PIXELS })).toBeNull();
  });

  it.each([
    { width: 0 }, { width: 513 }, { width: "2" }, { height: 3 }, { content: "0113" }, { content: "01!2" },
    { palette: "ffcc00" }, { palette: "zz000000" }, { palette: "" }, { palette: "ffcc00ff".repeat(65) },
    { render_schema: "xian.pixelgrid.v1" }, { encoding: "utf8" },
    { mime_type: "text/html", content: "<b>" }, { mime_type: "image/png", encoding: "base64", content: "a\"b" },
    { mime_type: "image/png", encoding: "utf8", content: "x" }, { mime_type: "image/png", content: "", uri: "http://a.example" }
  ])("ignores a token that cannot be drawn: %j", async (change) => {
    expect(await nft({ ...PIXELS, ...change })).toBeNull();
  });

  it("shows nothing when the node does not answer", async () => {
    expect(await avatarOf({ failure: new TypeError("fetch failed") })).toBeNull();
  });
});

describe("lookupAccount", () => {
  const avatar = "https://example.com/me.png";
  afterEach(() => vi.useRealTimers());

  it("finds the same account by its name and by its address", async () => {
    const alice = { account: ALICE, name: "alice", image: avatar };
    expect(await lookupAccount(node({ avatar }), "Alice")).toEqual(alice);
    expect(await lookupAccount(node({ avatar }), ALICE)).toEqual(alice);
  });

  it("keeps an account without a name and finds nothing for an unknown name", async () => {
    expect(await lookupAccount(node(), BOB)).toEqual({ account: BOB, name: null, image: null });
    expect(await lookupAccount(node(), "nobody")).toBeNull();
  });

  it("needs the answer about a name but not the one about an address", async () => {
    const failure = new TypeError("fetch failed");
    await expect(lookupAccount(node({ failure }), "alice")).rejects.toBe(failure);
    expect(await lookupAccount(node({ failure }), ALICE)).toEqual({ account: ALICE, name: null, image: null });
  });

  it("does not wait long for the picture", async () => {
    vi.useFakeTimers();
    const client = node({ avatar });
    const answer = client.call.getMockImplementation()!;
    client.call.mockImplementation((request) =>
      request.function === "get_records" ? new Promise(() => {}) : answer(request));
    const found = lookupAccount(client, "alice");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await found).toEqual({ account: ALICE, name: "alice", image: null });
  });
});
