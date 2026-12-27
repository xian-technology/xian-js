import { describe, expect, it } from "vitest";

import { SimulationError, TokenNotFoundError, TransportError, XianClient } from "../src/index";

interface Node {
  /** What the node answers to the simulated `con_token.balance_of`. */
  simulation: Record<string, unknown> | "unreachable";
  /** The account's entry in `balances`. */
  stored?: string | "unreachable";
  methods?: string[];
  hashes?: string[];
  exists?: boolean;
}

function readBalance(node: Node): Promise<unknown> {
  const { exists = true, methods = [], hashes = [] } = node;
  const answer = (data: unknown, info = "") => {
    if (data === "unreachable") return new Response("busy", { status: 503 });
    const text = typeof data === "string" ? data : JSON.stringify(data);
    const value = data === null ? null : Buffer.from(text).toString("base64");
    return new Response(JSON.stringify({ result: { response: { code: 0, value, info } } }));
  };
  const client = new XianClient({
    rpcUrl: "http://localhost",
    fetchFn: async (input) => {
      const path: string = JSON.parse(new URL(String(input)).searchParams.get("path") ?? "");
      if (path.startsWith("/simulate_tx/")) return answer(node.simulation);
      if (path === "/get/con_token.balances:alice") return answer(node.stored ?? null, "int");
      if (path === "/contract_methods/con_token") {
        return answer(exists ? { methods: methods.map((name) => ({ name, arguments: [] })) } : null, "dict");
      }
      if (path === "/contract_vars/con_token") return answer(exists ? { variables: [], hashes } : null, "dict");
      throw new Error(`unexpected path: ${path}`);
    }
  });
  return client.token("con_token").balanceOf("alice");
}

const NO_FUNCTION = { status: 1, result: "function missing" };
const NODE_IS_FULL = { status: 1, result: "Simulation capacity exceeded on this node; retry later" };

// The same table is in xian-py, tests/unit/test_xian_clients.py.
describe("balance of a token", () => {
  it.each<[string, Node, number]>([
    ["computed", { simulation: { status: 0, result: 42 } }, 42],
    ["no entry", { simulation: { status: 0, result: null } }, 0],
    ["stored", { simulation: NO_FUNCTION, stored: "7", hashes: ["balances"] }, 7],
    ["stored, no entry", { simulation: NO_FUNCTION, methods: ["transfer"], hashes: ["balances"] }, 0],
    ["full node with an entry", { simulation: NODE_IS_FULL, stored: "7", methods: ["balance_of"] }, 7]
  ])("reads the number (%s)", async (_name, node, expected) => {
    await expect(readBalance(node)).resolves.toBe(expected);
  });

  it.each<[string, Omit<Node, "simulation">]>([
    ["missing", { exists: false }],
    ["no balances", { methods: ["ping"] }]
  ])("names a token that does not exist (%s)", async (_name, node) => {
    const error = await readBalance({ simulation: NO_FUNCTION, ...node }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(TokenNotFoundError);
    expect(error).toMatchObject({
      name: "TokenNotFoundError",
      message: "'con_token' has no balance for alice. Is it the name of a token?"
    });
  });

  it.each<[string, Node, typeof SimulationError | typeof TransportError, string]>([
    ["full node", { simulation: NODE_IS_FULL, methods: ["balance_of"] }, SimulationError, "retry later"],
    ["simulation unreachable", { simulation: "unreachable", methods: ["balance_of"] }, TransportError, "simulate_tx"],
    ["node unreachable", { simulation: "unreachable", stored: "unreachable" }, TransportError, "balances"],
    ["contract refuses", { simulation: { status: 1, result: "closed" }, methods: ["balance_of"] }, SimulationError, "closed"]
  ])("reports why it could not read (%s)", async (_name, node, type, text) => {
    const error = await readBalance(node).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(type);
    expect((error as Error).message).toContain(text);
  });
});
