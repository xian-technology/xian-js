import { describe, expect, it, vi } from "vitest";

import {
  base64ToBytes,
  base64ToUtf8,
  bytesToUtf8,
  hexToBytes
} from "../src/encoding";
import {
  AbciError,
  Ed25519Signer,
  RpcError,
  XianClient,
  fixed
} from "../src/index";
import { BlockReceiptLookup } from "../src/block-receipt";
import type { XianWebSocketLike } from "../src/types";
import { hashSubmittedTransaction, decodeSubmittedTransaction, prepareTransaction } from "../src/transaction";

function encodeBase64Utf8(value: string): string {
  return btoa(value);
}

function jsonResponse(value: Record<string, unknown>): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

describe("@xian-tech/client", () => {
  it("reads chain id and nonce through RPC surfaces", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        return jsonResponse({ result: { node_info: { network: "xian-local" } } });
      }
      if (url.includes("/abci_query") && url.includes("get_next_nonce")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("7")
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    await expect(client.getChainId()).resolves.toBe("xian-local");
    await expect(client.getNonce("a".repeat(64))).resolves.toBe(7);
  });

  it.each([null, "AA=="])("reads an absent nonce answer %j as zero", async (value) => {
    const fetchFn = vi.fn(async () => jsonResponse({
      result: { response: { code: 0, value } }
    })) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });
    await expect(client.getNonce("a".repeat(64))).resolves.toBe(0);
  });

  it.each([
    ...["-5", "0x10", " 7 ", "1.5", "07", "", "1e3"].map(encodeBase64Utf8), "!!!", 7
  ])(
    "refuses the noncanonical nonce answer %j",
    async (value) => {
      const fetchFn = vi.fn(async () => jsonResponse({
        result: { response: { code: 0, value } }
      })) as typeof fetch;
      const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });
      await expect(client.getNonce("a".repeat(64))).rejects.toThrow(AbciError);
    }
  );

  it("reads and caches the chain ID from /status", async () => {
    const requests: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = String(input);
      requests.push(new URL(url).pathname);
      if (url.endsWith("/status")) {
        return jsonResponse({ result: { node_info: { network: "xian-launch-1" } } });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;

    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });

    await expect(client.getChainId()).resolves.toBe("xian-launch-1");
    await expect(client.getChainId()).resolves.toBe("xian-launch-1");
    expect(requests).toEqual(["/status"]);
  });

  it("builds, signs, and broadcasts a checktx transaction", async () => {
    const signer = new Ed25519Signer("2".repeat(64));
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        return jsonResponse({ result: { node_info: { network: "xian-local" } } });
      }
      if (new URL(url).pathname === "/") {
        return jsonResponse({
          result: {
            code: 0
          }
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    const tx = await client.buildTx({
      sender: signer.address,
      contract: "currency",
      function: "transfer",
      kwargs: { to: "bob", amount: "5" },
      nonce: 1,
      chi: 50_000
    });
    const signedTx = await client.signTx(tx, signer);
    const submission = await client.broadcastTx(signedTx, { mode: "checktx" });

    expect(submission.submitted).toBe(true);
    expect(submission.admission).toBe("accepted");
    expect(submission.txHash).toBe(prepareTransaction(signedTx).txHash);
  });

  it("submits contract source", async () => {
    const signer = new Ed25519Signer("2".repeat(64));
    let submittedHash = "";
    let signedPayload: Record<string, unknown> | null = null;
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/") {
        const { params } = JSON.parse(String(init?.body));
        submittedHash = hashSubmittedTransaction(base64ToBytes(params.tx));
        const signed = decodeSubmittedTransaction(base64ToBytes(params.tx), "xian_vm_v2") as Record<string, unknown>;
        signedPayload = signed?.payload as Record<string, unknown>;
        return jsonResponse({
          result: {
            hash: submittedHash,
            code: 0
          }
        });
      }
      throw new Error(`unexpected URL: ${String(input)}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn,
      chainId: "xian-local"
    });

    const submission = await client.submitContract({
      name: "con_counter",
      source: "counter = Variable()\n",
      args: { initial: 7 },
      signer,
      nonce: 1,
      chi: 50_000,
      mode: "checktx"
    });

    expect(submission.txHash).toBe(submittedHash);
    expect(signedPayload).toMatchObject({
      chain_id: "xian-local",
      contract: "submission",
      function: "submit_contract",
      nonce: 1,
      sender: signer.address,
      chi_supplied: 50_000,
      kwargs: {
        name: "con_counter",
        constructor_args: { initial: 7 },
        code: "counter = Variable()\n"
      }
    });
  });

  it("deploys contract source without submitting client IR", async () => {
    const signer = new Ed25519Signer("2".repeat(64));
    let submittedHash = "";
    let signedPayload: Record<string, unknown> | null = null;
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/") {
        const { params } = JSON.parse(String(init?.body));
        submittedHash = hashSubmittedTransaction(base64ToBytes(params.tx));
        const signed = decodeSubmittedTransaction(base64ToBytes(params.tx), "xian_vm_v2") as Record<string, unknown>;
        signedPayload = signed?.payload as Record<string, unknown>;
        return jsonResponse({
          result: {
            hash: submittedHash,
            code: 0
          }
        });
      }
      throw new Error(`unexpected URL: ${String(input)}`);
    }) as typeof fetch;
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn,
      chainId: "xian-local"
    });

    const submission = await client.deployContract({
      name: "con_counter",
      source: "@export\ndef get():\n    return 1\n",
      signer,
      nonce: 1,
      chi: 50_000,
      mode: "checktx"
    });

    expect(submission.txHash).toBe(submittedHash);
    expect(signedPayload).toMatchObject({
      function: "submit_contract",
      kwargs: {
        name: "con_counter",
        code: "@export\ndef get():\n    return 1\n"
      }
    });
  });

  it("rejects missing contract source", async () => {
    const signer = new Ed25519Signer("2".repeat(64));
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn: vi.fn() as unknown as typeof fetch,
      chainId: "xian-local"
    });

    await expect(
      client.submitContract({
        name: "con_counter",
        source: "",
        signer,
        nonce: 1,
        chi: 50_000
      })
    ).rejects.toThrow(/source must be a non-empty string/);
  });

  it("supplies the simulated chi when building without manual chi", async () => {
    const signer = new Ed25519Signer("2".repeat(64));
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/abci_query") && url.includes("simulate_tx")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(
                JSON.stringify({
                  status: 0,
                  result: "ok",
                  chi_used: 12_000
                })
              )
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn,
      chainId: "xian-local"
    });

    const tx = await client.buildTx({
      sender: signer.address,
      contract: "currency",
      function: "transfer",
      kwargs: { to: "bob", amount: 1 },
      nonce: 1
    });

    expect(tx.payload.chi_supplied).toBe(12_002);
  });

  it("rejects transaction kwargs floats before signing", async () => {
    const signer = new Ed25519Signer("2".repeat(64));
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn: vi.fn() as unknown as typeof fetch,
      chainId: "xian-local"
    });

    await expect(
      client.buildTx({
        sender: signer.address,
        contract: "currency",
        function: "transfer",
        kwargs: { to: "bob", amount: 1.5 },
        nonce: 1,
        chi: 50_000
      })
    ).rejects.toThrow(/fixed\(text\)/);
  });

  it("rejects non-object transaction kwargs before signing", async () => {
    const signer = new Ed25519Signer("2".repeat(64));
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn: vi.fn() as unknown as typeof fetch,
      chainId: "xian-local"
    });

    await expect(
      client.buildTx({
        sender: signer.address,
        contract: "currency",
        function: "transfer",
        kwargs: [] as unknown as Record<string, unknown>,
        nonce: 1,
        chi: 50_000
      })
    ).rejects.toThrow(/kwargs must be an object/);
  });

  it("rejects unsafe transaction integer fields", async () => {
    const signer = new Ed25519Signer("2".repeat(64));
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn: vi.fn() as unknown as typeof fetch,
      chainId: "xian-local"
    });

    await expect(
      client.buildTx({
        sender: signer.address,
        contract: "currency",
        function: "transfer",
        kwargs: { to: "bob", amount: 1 },
        nonce: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
        chi: 50_000
      })
    ).rejects.toThrow(/nonce/);
  });

  it("subscribes to state changes over websocket", async () => {
    const sentMessages: string[] = [];
    const sockets: FakeSocket[] = [];
    const webSocketFactory = vi.fn((url: string) => {
      const socket = new FakeSocket(url, sentMessages);
      sockets.push(socket);
      return socket;
    });

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      dashboardUrl: "http://127.0.0.1:8080",
      fetchFn: vi.fn() as unknown as typeof fetch,
      webSocketFactory
    });

    const listener = vi.fn();
    const subscription = client.watch.state("currency.balances:*", listener);

    expect(sockets[0]?.url).toBe("ws://127.0.0.1:8080/ws");
    sockets[0]?.open();
    expect(sentMessages).toEqual([
      '{"action":"subscribe","type":"state","key":"currency.balances:*"}'
    ]);

    await sockets[0]?.message(
      JSON.stringify({
        type: "state_change",
        key: "currency.balances:alice",
        value: "10"
      })
    );

    expect(listener).toHaveBeenCalledWith({
      type: "state_change",
      key: "currency.balances:alice",
      value: "10"
    });

    await subscription.unsubscribe();
    expect(sockets[0]?.closeCalls).toBe(1);
  });

  it("watches exact receipt state or a literal prefix without accepting legacy changes", async () => {
    const sent: string[] = [];
    const socket = new FakeSocket("ws://127.0.0.1:8080/ws", sent);
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      dashboardUrl: "http://127.0.0.1:8080",
      webSocketFactory: () => socket
    });
    const listener = vi.fn();
    const onError = vi.fn();
    const watch = client.watch.stateV2("con_token.rows:[item]", listener, { match: "prefix", onError });
    socket.open();
    expect(sent.map((message) => JSON.parse(message))).toEqual([
      { action: "subscribe", type: "state_v2", key: "con_token.rows:[item]", match: "prefix" }
    ]);
    const change = {
      type: "state_change_v2", key: "con_token.rows:[item]:a_b", value: { __big_int__: "9007199254740993" }
    };
    await socket.message(JSON.stringify({ ...change, type: "state_change" }));
    await socket.message(JSON.stringify({ type: change.type, key: change.key }));
    await socket.message(JSON.stringify({ ...change, key: 1 }));
    await socket.message("null");
    await socket.message(JSON.stringify(change));
    await socket.message(JSON.stringify({ status: "error", message: "unknown type: state_v2" }));
    expect(listener.mock.calls).toEqual([[change]]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "unknown type: state_v2" }));
    await watch.unsubscribe();
  });

  it("does not deliver a pending message after watch unsubscribe", async () => {
    const socket = new FakeSocket("ws://127.0.0.1:8080/ws", []);
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      dashboardUrl: "http://127.0.0.1:8080",
      webSocketFactory: () => socket
    });
    const listener = vi.fn();
    const subscription = client.watch.blocks(listener);

    const pendingMessage = socket.message('{"type":"new_block"}');
    await subscription.unsubscribe();
    await pendingMessage;

    expect(listener).not.toHaveBeenCalled();
  });

  it("drops a delayed dashboard frame from the socket it replaced", async () => {
    const sockets: FakeSocket[] = [];
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      dashboardUrl: "http://127.0.0.1:8080",
      webSocketFactory: (url) => {
        const socket = new FakeSocket(url, []);
        sockets.push(socket);
        return socket;
      }
    });
    let decode!: (value: string) => void;
    const message = new Blob();
    vi.spyOn(message, "text").mockReturnValue(new Promise((resolve) => { decode = resolve; }));
    const listener = vi.fn();
    vi.useFakeTimers();
    const subscription = client.watch.blocks(listener);
    try {
      const old = sockets[0]!;
      old.onmessage?.({ data: message } as MessageEvent<unknown>);
      old.onclose?.({} as CloseEvent);
      await vi.advanceTimersByTimeAsync(500);
      await sockets[1]!.message('{"type":"new_block","height":14}');
      decode('{"type":"new_block","height":13}');
      await vi.advanceTimersByTimeAsync(0);

      expect(listener.mock.calls).toEqual([[{ type: "new_block", height: 14 }]]);
    } finally {
      await subscription.unsubscribe();
      vi.useRealTimers();
    }
  });

  it("reads RPC status without a WebSocket implementation", async () => {
    vi.stubGlobal("WebSocket", undefined);
    try {
      const client = new XianClient({
        rpcUrl: "http://127.0.0.1:26657",
        dashboardUrl: "http://127.0.0.1:8080",
        fetchFn: async () => jsonResponse({ result: { ready: true } })
      });

      await expect(client.getStatus()).resolves.toEqual({ result: { ready: true } });
      expect(() => client.watch.blocks(vi.fn())).toThrow("global WebSocket is not available");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("converts https dashboard URLs to secure websocket URLs", async () => {
    const sockets: FakeSocket[] = [];
    const webSocketFactory = vi.fn((url: string) => {
      const socket = new FakeSocket(url, []);
      sockets.push(socket);
      return socket;
    });

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      dashboardUrl: "https://dashboard.example/",
      fetchFn: vi.fn() as unknown as typeof fetch,
      webSocketFactory
    });

    const subscription = client.watch.blocks(() => {});

    expect(sockets[0]?.url).toBe("wss://dashboard.example/ws");
    await subscription.unsubscribe();
  });

  it.each(["", "#overview"])("preserves dashboard query parameters with fragment %j", async (fragment) => {
    const webSocketFactory = vi.fn((url: string) => new FakeSocket(url, []));
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      dashboardUrl: `https://dashboard.example/xian/?route=node/${fragment}`,
      webSocketFactory
    });

    const subscription = client.watch.blocks(vi.fn());

    expect(webSocketFactory).toHaveBeenCalledWith("wss://dashboard.example/xian/ws?route=node/");
    await subscription.unsubscribe();
  });

  it.each([
    ["int", btoa("500"), 500],
    ["decimal", btoa("500.000000000000000000000000000001"), { __fixed__: "500.000000000000000000000000000001" }],
    ["", "AA==", 0]
  ])("reads committed native balances without simulating a fee (%s)", async (info, value, expected) => {
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const response = String(input).includes("simulate_tx")
        ? { value: btoa('{"status":0,"result":{"__fixed__":"484.9"}}') }
        : { info, value };
      return jsonResponse({ result: { response } });
    });
    const client = new XianClient({ rpcUrl: "http://localhost", fetchFn });
    await expect(client.token().balanceOf("alice")).resolves.toEqual(expected);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const path = new URL(String(fetchFn.mock.calls[0][0])).searchParams.get("path");
    expect(path).toBe('"/get/currency.balances:alice"');
  });

  it.each(["a\\nb", 'a"b', "a\nb"])("queries the exact balance key for %j", async (account) => {
    const fetchFn = vi.fn(async (_input: string | URL | Request) =>
      jsonResponse({ result: { response: { info: "int", value: btoa("5") } } })
    );
    const client = new XianClient({ rpcUrl: "http://localhost", fetchFn });
    await expect(client.token().balanceOf(account)).resolves.toBe(5);
    const path = new URL(String(fetchFn.mock.calls[0][0])).searchParams.get("path");
    expect(JSON.parse(path ?? "")).toBe("/get/currency.balances:" + account);
  });

  it("keeps computed balances for custom tokens", async () => {
    const client = new XianClient({
      rpcUrl: "http://localhost",
      fetchFn: async () => jsonResponse({ result: { response: { value: btoa('{"status":0,"result":42}') } } })
    });
    await expect(client.token("con_rewards").balanceOf("alice")).resolves.toBe(42);
  });

  it("falls back to direct state reads when balance simulation fails", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/abci_query") && url.includes("simulate_tx")) {
        return jsonResponse({
          result: {
            response: {
              code: 1,
              log: "simulation failed"
            }
          }
        });
      }
      if (url.includes("/abci_query") && url.includes("con_rewards.balances")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("12")
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    await expect(client.getBalance("a".repeat(64), { contract: "con_rewards" })).resolves.toBe(12);
  });

  it("reads token metadata and chi rate through state lookups", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.searchParams.get("path") ?? "");
      if (url.pathname.endsWith("/abci_query") && path.includes("con_token.metadata:token_name")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("Demo Token")
            }
          }
        });
      }
      if (url.pathname.endsWith("/abci_query") && path.includes("con_token.metadata:token_symbol")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("DMT")
            }
          }
        });
      }
      if (url.pathname.endsWith("/abci_query") && path.includes("con_token.metadata:token_logo_url")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("https://example.com/token.png")
            }
          }
        });
      }
      if (url.pathname.endsWith("/abci_query") && path.includes("chi_cost.S:value")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("25")
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${String(input)}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    await expect(client.getTokenMetadata("con_token")).resolves.toEqual({
      contract: "con_token",
      name: "Demo Token",
      symbol: "DMT",
      logoUrl: "https://example.com/token.png",
      logoSvg: null
    });
    await expect(client.token("con_token").metadata()).resolves.toEqual({
      contract: "con_token",
      name: "Demo Token",
      symbol: "DMT",
      logoUrl: "https://example.com/token.png",
      logoSvg: null
    });
    await expect(client.getChiRate()).resolves.toBe(25);
  });

  it("falls back to on-chain SVG metadata when no logo URL is configured", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.searchParams.get("path") ?? "");
      if (url.pathname.endsWith("/abci_query") && path.includes("con_svg.metadata:token_name")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("SVG Token")
            }
          }
        });
      }
      if (url.pathname.endsWith("/abci_query") && path.includes("con_svg.metadata:token_symbol")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("SVG")
            }
          }
        });
      }
      if (url.pathname.endsWith("/abci_query") && path.includes("con_svg.metadata:token_logo_url")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("")
            }
          }
        });
      }
      if (url.pathname.endsWith("/abci_query") && path.includes("con_svg.metadata:token_logo_svg")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1'></svg>")
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${String(input)}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    await expect(client.getTokenMetadata("con_svg")).resolves.toEqual({
      contract: "con_svg",
      name: "SVG Token",
      symbol: "SVG",
      logoUrl: null,
      logoSvg: "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1'></svg>"
    });
  });

  it.each([
    ["alice", false, ""],
    ["alice", true, "/include_zero=true"],
    ["team/include_zero=true", false, "/include_zero=false"],
    ["team/offset=9", false, "/include_zero=false"],
    ["/team//treasury/", false, "/include_zero=false"],
    ["team/include_zero=false", true, "/include_zero=true"]
  ] as const)("separates balance account %s from includeZero=%s", async (address, includeZero, suffix) => {
    let path: string | null = null;
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn: async (input) => {
        path = new URL(String(input)).searchParams.get("path");
        return jsonResponse({ result: { response: { value: encodeBase64Utf8('{"items":[]}') } } });
      }
    });
    await client.getTokenBalances(address, { limit: 3, offset: 2, includeZero });
    expect(path).toBe(JSON.stringify(`/token_balances/${address}/limit=3/offset=2${suffix}`));
  });

  it("reads indexed token balances through the BDS portfolio query", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.searchParams.get("path") ?? "");
      if (url.pathname.endsWith("/abci_query") && path.includes("/token_balances/")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(
                JSON.stringify({
                  available: true,
                  address: "alice",
                  items: [
                    {
                      contract: "currency",
                      balance: "12.5",
                      name: "Xian",
                      symbol: "XIAN",
                      logo_url: "https://example.com/xian.svg",
                      last_tx_hash: "TX-1",
                      last_block_height: 12,
                      updated_at: "2026-04-02T12:00:00Z"
                    }
                  ],
                  total: 1,
                  limit: 50,
                  offset: 10
                })
              )
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${String(input)}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    await expect(
      client.getTokenBalances("alice", { limit: 50, offset: 10, includeZero: true })
    ).resolves.toEqual({
      available: true,
      address: "alice",
      items: [
        {
          contract: "currency",
          balance: "12.5",
          name: "Xian",
          symbol: "XIAN",
          logoUrl: "https://example.com/xian.svg",
          lastTxHash: "TX-1",
          lastBlockHeight: 12,
          updatedAt: "2026-04-02T12:00:00Z"
        }
      ],
      total: 1,
      limit: 50,
      offset: 10
    });
  });

  it("uses default balance options for an empty portfolio with a slash account", async () => {
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657" });
    const read = vi.spyOn(client, "abciQuery").mockResolvedValue({
      result: { response: { value: encodeBase64Utf8('{"available":false}') } }
    });
    expect(await client.getTokenBalances("team/treasury")).toEqual({
      address: "team/treasury", limit: 100, offset: 0, items: [], available: false, total: 0
    });
    expect(read).toHaveBeenCalledWith("/token_balances/team/treasury/limit=100/offset=0/include_zero=false");
  });

  it("exposes raw ABCI values and contract variable metadata", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.searchParams.get("path") ?? "");
      if (url.pathname.endsWith("/abci_query") && path.includes("/get/currency.balances:alice")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8("\"12.5\"")
            }
          }
        });
      }
      if (url.pathname.endsWith("/abci_query") && path.includes("/contract_vars/currency")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(
                JSON.stringify({
                  variables: ["balances"],
                  hashes: ["metadata"]
                })
              )
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${String(input)}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    await expect(client.abciValue("/get/currency.balances:alice")).resolves.toBe("12.5");
    await expect(client.getStateKey("currency.balances:alice")).resolves.toBe("12.5");
    await expect(client.getContractVars("currency")).resolves.toEqual({
      variables: ["balances"],
      hashes: ["metadata"]
    });
  });

  it("reads indexed transactions and events through BDS query helpers", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.searchParams.get("path") ?? "");
      if (
        url.pathname.endsWith("/abci_query") &&
        [
          "/txs_by_contract/governance/limit=10/offset=0",
          "/txs_by_sender/alice/limit=10/offset=0",
          "/txs_for_block/12"
        ].some((route) => path.includes(route))
      ) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(
                JSON.stringify([
                  {
                    tx_hash: "TX-1",
                    block_height: 12,
                    tx_index: 0,
                    sender: "alice",
                    nonce: 7,
                    contract: "governance",
                    function: "vote",
                    success: true,
                    status_code: 0,
                    chi_used: "123",
                    payload: { function: "vote" },
                    created_at: "2026-04-10T12:00:00Z"
                  }
                ])
              )
            }
          }
        });
      }
      const selector = Buffer.from('["governance","ProposalVoted",{"voter":"alice"}]').toString("hex");
      if (path.includes(`/event_page/${selector}/limit=5/after_id=4`)) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(JSON.stringify({
                items: [{ id: 5, event: "ProposalVoted", data_indexed: '{"proposal_id": 1, "voter": "alice"}', data: "{}" }],
                scanned_id: 9,
                full: true
              }))
            }
          }
        });
      }
      if (
        url.pathname.endsWith("/abci_query") &&
        path.includes("/events/governance/ProposalVoted/after_id=4/limit=5")
      ) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(
                JSON.stringify([
                  {
                    id: 5,
                    block_height: 12,
                    tx_hash: "TX-1",
                    tx_index: 0,
                    event_index: 1,
                    contract: "governance",
                    event: "ProposalVoted",
                    signer: "alice",
                    caller: "alice",
                    data_indexed: { proposal_id: 1, voter: "alice" },
                    data: { vote: "yes" },
                    created_at: "2026-04-10T12:00:00Z"
                  }
                ])
              )
            }
          }
        });
      }
      if (
        url.pathname.endsWith("/abci_query") &&
        path.includes("/recent_events/limit=3/offset=0")
      ) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(
                JSON.stringify({
                  available: true,
                  items: [
                    {
                      id: 5,
                      block_height: 12,
                      tx_hash: "TX-1",
                      event: "ProposalVoted",
                      contract: "governance"
                    }
                  ],
                  limit: 3,
                  offset: 0
                })
              )
            }
          }
        });
      }
      if (
        url.pathname.endsWith("/abci_query") &&
        path.includes(
          "/dex_candles/7/interval=5m/limit=25/source=xian_pairs_v1/start=1767225600/end=1767225900"
        )
      ) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(
                JSON.stringify({
                  available: true,
                  pair_id: 7,
                  source: "xian_pairs_v1",
                  market_id: "7",
                  interval_seconds: 300,
                  items: [
                    {
                      pair_id: 7,
                      source: "xian_pairs_v1",
                      market_id: "7",
                      bucket_start: "2026-01-01T00:00:00Z",
                      bucket_end: "2026-01-01T00:05:00Z",
                      open: { __fixed__: "1.000000000000000000000000000001" },
                      high: { __fixed__: "1.5" },
                      low: { __fixed__: "0.9" },
                      close: { __fixed__: "1.4" },
                      volume_token0: { __fixed__: "12.5" },
                      volume_token1: "17.5",
                      trade_count: 2,
                      first_block_height: 100,
                      last_block_height: 101,
                      first_event_id: 40,
                      last_event_id: 41
                    }
                  ]
                })
              )
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${String(input)}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    const indexedTransactions = await client.listTxsByContract("governance", { limit: 10 });
    expect(indexedTransactions).toMatchObject([
      {
        txHash: "TX-1",
        blockHeight: 12,
        sender: "alice",
        contract: "governance",
        functionName: "vote",
        success: true,
        chiUsed: 123,
        payload: { function: "vote" }
      }
    ]);
    expect(indexedTransactions[0]?.raw).not.toHaveProperty("hash");
    await expect(client.listTxsBySender("alice", { limit: 10 })).resolves.toEqual(indexedTransactions);
    await expect(client.listTxsForBlock(12)).resolves.toEqual(indexedTransactions);
    await expect(
      client.listEvents("governance", "ProposalVoted", { afterId: 4, limit: 5 })
    ).resolves.toMatchObject([
      {
        id: 5,
        txHash: "TX-1",
        event: "ProposalVoted",
        dataIndexed: { proposal_id: 1, voter: "alice" },
        data: { vote: "yes" }
      }
    ]);
    await expect(
      client.getEventPage("governance", "ProposalVoted", { voter: "alice" }, { afterId: 4, limit: 5 })
    ).resolves.toMatchObject({
      items: [{ id: 5, event: "ProposalVoted", dataIndexed: { proposal_id: 1, voter: "alice" } }],
      scannedId: 9,
      full: true
    });
    await expect(client.getRecentEvents({ limit: 3 })).resolves.toMatchObject({
      available: true,
      items: [{ id: 5, contract: "governance", event: "ProposalVoted" }],
      limit: 3,
      offset: 0
    });
    await expect(
      client.listDexCandles(7, {
        source: "xian_pairs_v1",
        interval: "5m",
        limit: 25,
        offset: 0,
        start: new Date("2026-01-01T00:00:00Z"),
        end: 1767225900
      })
    ).resolves.toMatchObject([
      {
        source: "xian_pairs_v1",
        marketId: "7",
        pairId: 7,
        bucketStart: "2026-01-01T00:00:00Z",
        bucketEnd: "2026-01-01T00:05:00Z",
        open: "1.000000000000000000000000000001",
        high: "1.5",
        low: "0.9",
        close: "1.4",
        volumeToken0: "12.5",
        volumeToken1: "17.5",
        tradeCount: 2,
        firstBlockHeight: 100,
        lastBlockHeight: 101,
        firstEventId: 40,
        lastEventId: 41
      }
    ]);
  });

  it.each([1, -1, NaN])("rejects candle offset %s before requesting data", async (offset) => {
    const fetchFn = vi.fn();
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });

    await expect(client.getDexCandlePage(7, { offset })).rejects.toThrow(/nextBefore/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("uses the server cursor as the end of the next candle request", async () => {
    const before = "2026-01-01T00:00:00+00:00";
    const paths: (string | null)[] = [];
    const fetchFn = vi.fn(async (input: string | URL) => {
      paths.push(new URL(String(input)).searchParams.get("path"));
      return jsonResponse({
        result: {
          response: {
            code: 0,
            info: "dict",
            value: encodeBase64Utf8(JSON.stringify({
              items: [],
              indexed_height: 12,
              next_before: paths.length === 1 ? before : null
            }))
          }
        }
      });
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });

    const first = await client.getDexCandlePage(7);
    expect(first).toEqual({ items: [], indexedHeight: 12, nextBefore: before });
    const older = await client.getDexCandlePage(7, { end: first.nextBefore! });
    expect(older.nextBefore).toBeNull();
    expect(paths).toEqual([
      '"/dex_candles/7/interval=1m/limit=100"',
      '"/dex_candles/7/interval=1m/limit=100/end=2026-01-01T00:00:00Z"'
    ]);
  });

  it("preserves millisecond bounds when requesting a candle page", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const path = new URL(String(input)).searchParams.get("path");
      expect(path).toContain("/start=2026-01-01T00:00:00.123Z/end=2026-01-01T00:00:00.987Z");
      return jsonResponse({
        result: {
          response: {
            code: 0,
            value: encodeBase64Utf8('{"items":[]}')
          }
        }
      });
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });

    await expect(client.getDexCandlePage(7, {
      start: new Date("2026-01-01T00:00:00.123Z"),
      end: new Date("2026-01-01T00:00:00.987Z")
    })).resolves.toMatchObject({ items: [] });
  });

  it("falls back to Buffer decoding when atob is unavailable", () => {
    const originalAtob = globalThis.atob;
    Object.defineProperty(globalThis, "atob", {
      value: undefined,
      configurable: true,
      writable: true
    });

    try {
      const payload = Buffer.from("hello from buffer", "utf-8").toString("base64");
      expect(base64ToUtf8(payload)).toBe("hello from buffer");
    } finally {
      Object.defineProperty(globalThis, "atob", {
        value: originalAtob,
        configurable: true,
        writable: true
      });
    }
  });

  it("rejects oversized chi estimates instead of truncating them", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/abci_query") && url.includes("simulate_tx")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(
                JSON.stringify({
                  status: 0,
                  result: "ok",
                  chi_used: "9007199254740993"
                })
              )
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    await expect(
      client.estimateChi({
        sender: "a".repeat(64),
        contract: "currency",
        function: "transfer",
        kwargs: { to: "bob", amount: 1 }
      })
    ).rejects.toThrow(/Number\.MAX_SAFE_INTEGER/);
  });

  it("asks again when the node has no room for a simulation, and only then", async () => {
    vi.useFakeTimers();
    try {
      const full = { status: 1, chi_used: 0, result: "Simulation capacity exceeded on this node; retry later" };
      const answers: object[] = [];
      const fetchFn = vi.fn(async () =>
        jsonResponse({ result: { response: { code: 0, value: encodeBase64Utf8(JSON.stringify(answers.shift())) } } })
      ) as unknown as typeof fetch;
      const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });
      const ask = async (...next: object[]) => {
        answers.splice(0, answers.length, ...next);
        const answer = client.call({ sender: "a".repeat(64), contract: "con_x", function: "f", kwargs: {} }).catch((error) => error.message);
        await vi.runAllTimersAsync();
        return answer;
      };

      await expect(ask(full, full, full, { status: 0, chi_used: 1, result: "ok" })).resolves.toBe("ok");
      await expect(ask(full, full, full, full, { status: 0, result: "too late" })).resolves.toBe(full.result);
      await expect(ask({ status: 1, chi_used: 9, result: "Name is taken" }, { status: 0, result: "ok" })).resolves.toBe("Name is taken");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects simulation responses without a chi estimate", async () => {
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/abci_query") && url.includes("simulate_tx")) {
        return jsonResponse({
          result: {
            response: {
              code: 0,
              value: encodeBase64Utf8(
                JSON.stringify({
                  status: 0,
                  result: "ok"
                })
              )
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    await expect(
      client.estimateChi({
        sender: "a".repeat(64),
        contract: "currency",
        function: "transfer",
        kwargs: { to: "b".repeat(64), amount: 1 }
      })
    ).rejects.toThrow(/missing chi_used/);
  });

  it("waits until a transaction lookup stops returning a pending error", async () => {
    let attempts = 0;
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/tx?hash=0xABC123")) {
        attempts += 1;
        if (attempts === 1) {
          return jsonResponse({
            error: {
              message: "not found"
            }
          });
        }
        return jsonResponse({
          result: {
            hash: "ABC123",
            height: "17",
            tx_result: {
              code: 0,
              data: encodeBase64Utf8('{"result":"ok"}')
            }
          }
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn
    });

    const receipt = await client.waitForTx("ABC123", {
      timeoutMs: 1_000,
      pollIntervalMs: 1
    });

    expect(receipt.success).toBe(true);
    expect(receipt.txHash).toBe("ABC123");
    expect(attempts).toBe(2);
  });

  it.each([
    { height: "17", tx_result: { code: 0 } },
    { hash: "ABC123", height: "17", tx_result: {} },
    { hash: "ABC123", height: "0", tx_result: { code: 0 } },
    { hash: "DEF456", height: "17", tx_result: { code: 0 } },
  ])("rejects an indexed response without receipt evidence: %j", async (result) => {
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn: async () => jsonResponse({ result })
    });

    await expect(client.getTx("ABC123")).rejects.toThrow(RpcError);
  });

  it("rejects indexed transaction bytes belonging to a different transfer", async () => {
    const tx = prepareTransaction({
      payload: {
        chain_id: "local", sender: "a".repeat(64), nonce: 0, chi_supplied: 100,
        contract: "currency", function: "transfer", kwargs: { to: "bob", amount: 1 }
      },
      metadata: { signature: "b".repeat(128) }
    });
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn: async () => jsonResponse({ result: {
        hash: "A".repeat(64), height: "17", tx: tx.rpcBase64, tx_result: { code: 0 }
      } })
    });
    await expect(client.getTx("A".repeat(64))).rejects.toThrow(RpcError);
  });

  it.each([{}, { txs: [1] }, { txs: [""] }])("reports unreadable block transactions: %j", async (data) => {
    const lookup = new BlockReceiptLookup(async (path) => path === "/status"
      ? { result: { sync_info: { latest_block_height: "1" } } }
      : { result: { block: { header: { height: "1" }, data } } }, "A".repeat(64));
    await expect(lookup.find()).rejects.toMatchObject({ name: "RpcError", details: { height: 1 } });
  });

  it.each([
    { first: 10, retained: 10, expected: [10, 12, 12], incompleteIndex: false, stale: "missing" },
    { first: 10, retained: 10, expected: [10, 12, 12], incompleteIndex: false, stale: "entry" },
    { first: 10, retained: 10, expected: [10, 12, 12], incompleteIndex: true, stale: "results" },
    { first: 10, retained: 1, expected: [3, 4, 5, 6, 7, 8, 9, 10, 12], incompleteIndex: false },
    { first: 5, retained: undefined, expected: [1, 2, 3, 4, 5, 12, 12], incompleteIndex: false, stale: "header" },
  ])("finds a receipt above the retention floor $retained when the index cannot confirm it", async ({
    first, retained, expected, incompleteIndex, stale
  }) => {
    const tx = prepareTransaction({
      payload: {
        chain_id: "local", sender: "a".repeat(64), nonce: 0, chi_supplied: 100,
        contract: "currency", function: "transfer", kwargs: { to: "bob", amount: 1 }
      },
      metadata: { signature: "b".repeat(128) }
    });
    const requestedBlocks: number[] = [];
    let statusPolls = 0;
    let returnedStale = false;
    let retainedHeight = retained;
    const fetchFn: typeof fetch = async (input) => {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === "/tx") {
        return jsonResponse(incompleteIndex
          ? { result: { hash: tx.txHash } }
          : { error: { message: "transaction indexing is disabled" } });
      }
      if (pathname === "/status") {
        const height = statusPolls++ === 0 ? first : 12;
        if (height === 12) retainedHeight = 12;
        return jsonResponse({ result: { sync_info: {
          earliest_block_height: retainedHeight?.toString(), latest_block_height: String(height)
        } } });
      }
      if (pathname === "/block") {
        const height = Number(searchParams.get("height"));
        requestedBlocks.push(height);
        if (retainedHeight !== undefined && height < retainedHeight) {
          return jsonResponse({ error: { message: "height was pruned" } });
        }
        if (height === 12 && !returnedStale && (stale === "missing" || stale === "entry")) {
          returnedStale = true;
          return jsonResponse({ result: { block: {
            header: { height: String(height) },
            data: stale === "missing" ? {} : { txs: [null] }
          } } });
        }
        const staleHeader = height === 12 && stale === "header" && !returnedStale;
        if (staleHeader) returnedStale = true;
        return jsonResponse({ result: { block: {
          header: { height: String(staleHeader ? 11 : height) },
          data: { txs: height === 12 ? [tx.rpcBase64] : [] }
        } } });
      }
      if (pathname === "/block_results") {
        if (stale === "results" && !returnedStale) {
          returnedStale = true;
          return jsonResponse({ result: { height: "11", txs_results: [{ code: 1 }] } });
        }
        return jsonResponse({ result: { height: searchParams.get("height"), txs_results: [{ code: 0 }] } });
      }
      throw new Error(`unexpected path: ${pathname}`);
    };
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });

    vi.useFakeTimers();
    try {
      await Promise.all([
        expect(client.waitForTx(tx.txHash, { timeoutMs: 200, pollIntervalMs: 1 }))
          .resolves.toMatchObject({ success: true, txHash: tx.txHash }),
        vi.advanceTimersByTimeAsync(200)
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(requestedBlocks).toEqual(expected);
  });

  it("surfaces malformed websocket payloads through onError", async () => {
    const sentMessages: string[] = [];
    const sockets: FakeSocket[] = [];
    const webSocketFactory = vi.fn((url: string) => {
      const socket = new FakeSocket(url, sentMessages);
      sockets.push(socket);
      return socket;
    });
    const onError = vi.fn();

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      dashboardUrl: "http://127.0.0.1:8080",
      fetchFn: vi.fn() as unknown as typeof fetch,
      webSocketFactory
    });

    const subscription = client.watch.state(
      "currency.balances:*",
      () => {},
      { onError }
    );

    sockets[0]?.open();
    await sockets[0]?.message("not json");

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain("non-JSON");

    await subscription.unsubscribe();
  });

  it("surfaces async watch listener failures through onError", async () => {
    const sentMessages: string[] = [];
    const sockets: FakeSocket[] = [];
    const webSocketFactory = vi.fn((url: string) => {
      const socket = new FakeSocket(url, sentMessages);
      sockets.push(socket);
      return socket;
    });
    const onError = vi.fn();
    const listener = vi.fn(async () => {
      throw new Error("listener failed");
    });

    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      dashboardUrl: "http://127.0.0.1:8080",
      fetchFn: vi.fn() as unknown as typeof fetch,
      webSocketFactory
    });

    const subscription = client.watch.state(
      "currency.balances:*",
      listener,
      { onError }
    );

    sockets[0]?.open();
    await sockets[0]?.message(
      JSON.stringify({
        type: "state_change",
        key: "currency.balances:alice",
        value: "10"
      })
    );
    await Promise.resolve();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain(
      "listener failed"
    );

    await subscription.unsubscribe();
  });
});

class FakeSocket implements XianWebSocketLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  closeCalls = 0;

  constructor(
    readonly url: string,
    private readonly sentMessages: string[]
  ) {}

  send(data: string): void {
    this.sentMessages.push(data);
  }

  close(): void {
    this.closeCalls += 1;
  }

  open(): void {
    this.onopen?.(new Event("open"));
  }

  async message(data: string): Promise<void> {
    this.onmessage?.({ data } as MessageEvent<unknown>);
    await Promise.resolve();
  }
}

it("preserves V2 simulated and persisted decimals through public reads", async () => {
  const amount = "9007199254740993.123456789012345678901234567891";
  let captured = "";
  const client = new XianClient({
    rpcUrl: "http://localhost",
    fetchFn: (async (input: string | URL) => {
      const path = new URL(String(input)).searchParams.get("path")!;
      if (path.includes("/simulate_tx/")) {
        captured = bytesToUtf8(hexToBytes(path.split("/simulate_tx/")[1]!.slice(0,-1)));
        return jsonResponse({result:{response:{value:btoa(JSON.stringify({status:0,result:{ __fixed__:amount }}))}}});
      }
      return jsonResponse({result:{response:{info:"decimal",value:btoa("9007199254740993")}}});
    }) as typeof fetch,
  });
  await expect(client.call({sender:"alice",contract:"token",function:"get",kwargs:{amount:{__fixed__:amount}}})).resolves.toEqual({__fixed__:amount});
  expect(JSON.parse(captured).kwargs.amount).toEqual({__fixed__:amount});
  await expect(client.getState("token","amount")).resolves.toEqual({__fixed__:"9007199254740993"});
});

it("reads operator telemetry as ordinary JSON on V2", async () => {
  const client = new XianClient({
    rpcUrl: "http://localhost",
    fetchFn: async () => jsonResponse({
      result: { response: { info: "json", value: btoa('{"queue_ratio":0.125}') } }
    })
  });
  await expect(client.getBdsStatus()).resolves.toEqual({ queue_ratio: 0.125 });
});

it.each([
  [{ value: "AA==", info: "str" }, "\0"],
  [{ value: "AA==" }, null],
  [{ value: null, info: "str" }, null],
])("interprets the legacy missing-state marker according to its value type", async (response, expected) => {
  const client = new XianClient({
    rpcUrl: "http://localhost",
    fetchFn: async () => jsonResponse({ result: { response } })
  });
  await expect(client.getState("con_demo", "label")).resolves.toBe(expected);
});

it("uses exact storage balance after a contract-level balance_of error", async () => {
  const balance = "9007199254740993.125";
  const client = new XianClient({
    rpcUrl: "http://localhost",
    fetchFn: async (input) => {
      const response = String(input).includes("simulate_tx")
        ? { value: btoa('{"status":1,"result":"function missing"}') }
        : { info: "decimal", value: btoa(balance) };
      return jsonResponse({ result: { response } });
    }
  });
  await expect(client.getBalance("alice", { contract: "con_rewards" })).resolves.toEqual({__fixed__:balance});
});

it("decodes nested V2 contract numbers in a committed receipt", async () => {
  const amount = "9007199254740993.000000000000000000000000000001";
  const data = btoa(JSON.stringify({
    result: [{ __big_int__: "9007199254740993" }, { __fixed__: amount }, "001.2"]
  }));
  const client = new XianClient({
    rpcUrl: "http://localhost",
    fetchFn: async () => jsonResponse({ result: { hash: "A", height: "17", tx_result: { code: 0, data } } })
  });
  const receipt = await client.getTx("A");
  expect(receipt.execution).toEqual({ result: [9007199254740993n, { __fixed__: amount }, "001.2"] });
});

it("keeps the node's execution data and presents its error as a string", async () => {
  const execution = { status: 1, error: "Out of chi.", chi_used: 500 };
  const client = new XianClient({
    rpcUrl: "http://localhost",
    fetchFn: async () => jsonResponse({ result: { hash: "ABC123", height: "17", tx_result: {
      code: 1, log: "execution failed", data: btoa(JSON.stringify(execution))
    } } })
  });
  await expect(client.getTx("ABC123")).resolves.toMatchObject({
    success: false, execution, message: "Out of chi."
  });
});

describe("native indexed event subscriptions", () => {
  function fixture() {
    const sent: string[] = [];
    const sockets: FakeSocket[] = [];
    const webSocketFactory = vi.fn((url: string) => {
      const socket = new FakeSocket(url, sent);
      sockets.push(socket);
      return socket;
    });
    const client = new XianClient({
      rpcUrl: "https://node.example/rpc/",
      dashboardUrl: "http://dashboard.example",
      webSocketFactory
    });
    return { client, sockets, sent, webSocketFactory };
  }

  it("recovers if the socket factory fails during a reconnect", async () => {
    vi.useFakeTimers();
    try {
      const { client, sockets, sent, webSocketFactory } = fixture();
      const onError = vi.fn(() => { throw new Error("failed reporting"); });
      const sub = client.watch.state("currency.balances:tip", vi.fn(), { onError });
      sockets[0]!.open();
      sockets[0]!.onclose?.({} as CloseEvent);
      sockets[0]!.open();
      expect(sent).toHaveLength(1);
      const offline = new Error("offline");
      webSocketFactory.mockImplementationOnce(() => { throw offline; });
      vi.advanceTimersByTime(499);
      expect(webSocketFactory).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(onError).toHaveBeenCalledExactlyOnceWith(offline);
      vi.advanceTimersByTime(500);
      sockets[1]!.open();
      expect(sent).toEqual([sent[0], sent[0]]);
      await sub.unsubscribe();
      vi.advanceTimersByTime(1000);
      expect(webSocketFactory).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces a socket that cannot send the subscription and ignores its late close", async () => {
    vi.useFakeTimers();
    try {
      const { client, sockets, sent } = fixture();
      const onError = vi.fn();
      const sub = client.watch.events(
        { contract: "currency", event: "Transfer", filters: { to: "tip" } }, vi.fn(), { onError }
      );
      const failed = sockets[0]!;
      failed.send = () => { throw new Error("connection lost"); };
      failed.open();
      expect(onError).toHaveBeenCalledExactlyOnceWith(new Error("connection lost"));
      expect(failed.closeCalls).toBe(1);
      vi.advanceTimersByTime(500);
      sockets[1]!.open();
      expect(sent).toHaveLength(1);
      expect(JSON.parse(sent[0]!).params.query).toContain("Transfer.to='tip'");
      failed.onclose?.({} as CloseEvent);
      vi.advanceTimersByTime(1000);
      expect(sockets).toHaveLength(2);
      await sub.unsubscribe();
      expect(sockets[1]!.closeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("respects unsubscribe from an error handler during reconnect", async () => {
    vi.useFakeTimers();
    try {
      const { client, sockets, webSocketFactory } = fixture();
      const onError = vi.fn(() => { void sub.unsubscribe(); });
      const sub = client.watch.blocks(vi.fn(), { onError });
      sockets[0]!.onclose?.({} as CloseEvent);
      webSocketFactory.mockImplementationOnce(() => { throw new Error("offline"); });
      vi.advanceTimersByTime(500);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the pending retry after a close during send", async () => {
    vi.useFakeTimers();
    try {
      const { client, sockets } = fixture();
      const sub = client.watch.state("currency.balances:tip", vi.fn());
      const socket = sockets[0]!;
      socket.send = () => {
        socket.onclose?.({} as CloseEvent);
        throw new Error("already closed");
      };
      socket.open();
      expect(vi.getTimerCount()).toBe(1);
      await sub.unsubscribe();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains dashboard wildcards and uses the node for exact events without a dashboard", async () => {
    const { client, sockets, sent } = fixture();
    const dashboard = client.watch.events({ contract: "con_*" }, vi.fn());
    sockets[0]!.open();
    expect(sockets[0]!.url).toBe("ws://dashboard.example/ws");
    expect(JSON.parse(sent[0]!)).toEqual({ action: "subscribe", type: "event", contract: "con_*" });
    await dashboard.unsubscribe();
    const node = new XianClient({
      rpcUrl: "http://node.example",
      webSocketFactory(url) {
        const socket = new FakeSocket(url, sent);
        sockets.push(socket);
        return socket;
      }
    });
    const direct = node.watch.events({ contract: "currency", event: "Transfer" }, vi.fn());
    sockets[1]!.open();
    expect(sockets[1]!.url).toBe("ws://node.example/websocket");
    expect(JSON.parse(sent[1]!).params.query).toBe(
      "xian.event='Tx' AND Transfer.contract='currency'"
    );
    await direct.unsubscribe();
  });

  it("requests exact matches from RPC and emits only the selected receipt events", async () => {
    const { client, sockets, sent } = fixture();
    const listener = vi.fn();
    const onError = vi.fn();
    const sub = client.watch.events(
      { contract: "currency", event: "Transfer", filters: { to: "bob" } },
      listener,
      { onError }
    );
    const socket = sockets[0]!;
    expect(socket.url).toBe("wss://node.example/rpc/websocket");
    socket.open();
    const request = JSON.parse(sent[0]!);
    expect(request).toMatchObject({
      jsonrpc: "2.0",
      method: "subscribe",
      params: {
        query: "xian.event='Tx' AND Transfer.contract='currency' AND Transfer.to='bob'"
      }
    });
    const reply = (result: unknown) => socket.message(JSON.stringify({ id: request.id, result }));
    await reply({});
    const events = [
      { type: "StateChange", attributes: [] },
      ...["bob", "eve", "bob"].map((to) => ({
        type: "Transfer",
        attributes: [
          { key: "contract", value: "currency", index: true },
          { key: "signer", value: "alice", index: true },
          { key: "caller", value: "alice", index: true },
          { key: "to", value: to, index: true },
          { key: "amount", value: "1", index: false }
        ]
      }))
    ];
    const transaction = (matchedEventIndexes?: unknown) => ({
      data: {
        type: "xian/event/Tx",
        value: {
          TxResult: { matchedEventIndexes, result: { events } }
        }
      }
    });
    await reply(transaction([0, 2]));
    const hit = {
      type: "contract_event",
      contract: "currency",
      event: "Transfer",
      caller: "alice",
      signer: "alice",
      data: { to: "bob", amount: "1" }
    };
    expect(listener.mock.calls).toEqual([[hit], [hit]]);
    expect(onError).not.toHaveBeenCalled();
    await reply(transaction());
    await reply(transaction([3]));
    await reply(transaction([0, 0]));
    await reply(transaction([2, 0]));
    await socket.message(JSON.stringify({ id: request.id, error: { message: "invalid query" } }));
    expect(listener).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(5));
    await sub.unsubscribe();
    expect(socket.closeCalls).toBe(1);
  });

  it("preserves exact quoted values, custom field names, booleans and integers on reconnect", async () => {
    vi.useFakeTimers();
    try {
      const { client, sockets, sent } = fixture();
      const sub = client.watch.events(
        {
          contract: "demo",
          event: "New Order",
          filters: { contract: "a' AND x\\b", "a.b": true, code: 42n }
        },
        vi.fn()
      );
      sockets[0]!.open();
      sockets[0]!.onclose?.({} as CloseEvent);
      vi.advanceTimersByTime(501);
      sockets[1]!.open();
      expect(sent[1]).toBe(sent[0]);
      expect(JSON.parse(sent[0]!).params.query).toBe(
        "xian.event='Tx' AND 'New Order'.contract='demo' AND 'New Order'.'contract'='a\\' AND x\\\\b' AND 'New Order'.'a.b'='True' AND 'New Order'.code='42'"
      );
      await sub.unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches indexed decimals by their canonical text, like xian-py", () => {
    const { client, sockets, sent } = fixture();
    const sub = client.watch.events(
      { contract: "demo", event: "Fill", filters: { price: fixed("1.50"), size: fixed("2E+3") } },
      vi.fn()
    );
    sockets[0]!.open();
    expect(JSON.parse(sent[0]!).params.query).toBe(
      "xian.event='Tx' AND Fill.contract='demo' AND Fill.price='1.5' AND Fill.size='2000'"
    );
    void sub.unsubscribe();
  });

  it("rejects ambiguous or invalid filters before connecting", () => {
    const { client, sockets } = fixture();
    for (const filters of [
      { "": 1 },
      { a: 1, b: 2, c: 3, d: 4 },
      { v: 1.2 },
      { v: Number.MAX_SAFE_INTEGER + 1 },
      { v: null },
      { v: { __fixed__: "1.5", extra: true } },
      [],
      { v: "a".repeat(33000) }
    ]) {
      expect(() =>
        client.watch.events({ contract: "demo", event: "Test", filters: filters as never }, vi.fn())
      ).toThrow();
    }
    expect(() =>
      client.watch.events({ contract: "demo", filters: { to: "alice" } }, vi.fn())
    ).toThrow();
    expect(sockets).toHaveLength(0);
  });
});

describe("contract source and IR", () => {
  it.each([
    ["getContractSource", "/contract_source/con_demo"],
    ["getContractIr", "/contract_ir/con_demo"]
  ] as const)("%s decodes the text and reads a missing contract as null", async (method, path) => {
    let value: string | null = encodeBase64Utf8("text of con_demo");
    const queried: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL) => {
      queried.push(decodeURIComponent(String(input)));
      return jsonResponse({ result: { response: { code: 0, value } } });
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn });

    await expect(client[method]("con_demo")).resolves.toBe("text of con_demo");
    expect(queried[0]).toContain(`"${path}"`);
    for (value of [null, "AA=="]) {
      await expect(client[method]("con_demo")).resolves.toBeNull();
    }
  });
});

describe("token transfer and approve", () => {
  const signer = { getAddress: async () => "alice" } as unknown as Ed25519Signer;
  const bob = "b0".repeat(32);
  const sending = {
    mode: "commit", waitForTx: true, timeoutMs: 1, pollIntervalMs: 2, chi: 3, nonce: 4, chainId: "chain-a"
  } as const;

  it.each([
    ["xian_vm_v2", "1.5", fixed("1.5")],
    ["xian_vm_v2", 2, 2],
    ["xian_vm_v1", "1.5", "1.5"]
  ] as const)("on %s sends amount %j with every option", async (vmProfile, amount, sent) => {
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657", vmProfile });
    const send = vi.spyOn(client, "sendTx").mockResolvedValue({} as never);
    const token = client.token("con_token");
    const call = { sender: "alice", contract: "con_token", signer, ...sending };

    await token.transfer({ signer, to: bob, amount, ...sending });
    await token.approve({ signer, spender: "con_dex", amount, ...sending });

    expect(send.mock.calls).toEqual([
      [{ ...call, function: "transfer", kwargs: { to: bob, amount: sent } }],
      [{ ...call, function: "approve", kwargs: { to: "con_dex", amount: sent } }]
    ]);
  });

  it.each(["ab".repeat(31), `0x${"ab".repeat(32)}`, "AB".repeat(32), "", "con_missing"])(
    "does not transfer to %j, which nobody can spend from", async (to) => {
      const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657" });
      const send = vi.spyOn(client, "sendTx").mockResolvedValue({} as never);
      vi.spyOn(client, "getContractSource").mockResolvedValue(null);

      await expect(client.token().transfer({ signer, to, amount: 1 })).rejects.toThrow("invalid recipient");
      expect(send).not.toHaveBeenCalled();
    });

  it("transfers to a deployed contract", async () => {
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657" });
    const send = vi.spyOn(client, "sendTx").mockResolvedValue({} as never);
    vi.spyOn(client, "getContractSource").mockResolvedValue("x = Variable()");

    await client.token().transfer({ signer, to: "con_vault", amount: 1 });
    expect(send.mock.calls[0]?.[0].kwargs).toMatchObject({ to: "con_vault" });
  });

  it("names the call that needs an address", async () => {
    const token = new XianClient({ rpcUrl: "http://127.0.0.1:26657" }).token();
    const nameless = {} as unknown as Ed25519Signer;

    await expect(token.transfer({ signer: nameless, to: bob, amount: 1 }))
      .rejects.toThrow("signer.getAddress() is required for token transfer");
    await expect(token.approve({ signer: nameless, spender: "bob", amount: 1 }))
      .rejects.toThrow("signer.getAddress() is required for token approve");
  });
});
