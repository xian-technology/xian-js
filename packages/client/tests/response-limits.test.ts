import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_RESPONSE_BYTES, ResponseTooLargeError, TransportError, XianClient } from "../src/index";
import { readLimitedBody, readRpcErrorAnswer } from "../src/transport";

// A hostile node must not make the SDK buffer an unbounded body, whether or not
// it declares a Content-Length.
const chunk = Buffer.alloc(64 * 1024, 0x20);
const written: number[] = [];

function paddedJson(size: number): Buffer {
  const head = '{"result":{"pad":"';
  const tail = '"}}';
  return Buffer.from(head + "x".repeat(size - head.length - tail.length) + tail);
}

function stream(response: ServerResponse, total: number): void {
  response.writeHead(200, { "content-type": "application/json" });
  let sent = 0;
  const pump = () => {
    while (sent < total) {
      sent += chunk.length;
      if (!response.write(chunk)) {
        response.once("drain", pump);
        return;
      }
    }
    response.end();
  };
  response.on("close", () => written.push(sent));
  pump();
}

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    // The rpcUrl prefix picks the answer: /status, /exact-<size>/status, /endless/status.
    const path = request.url ?? "/";
    const exact = /^\/exact-(\d+)\//.exec(path);
    if (path === "/status") {
      response.writeHead(200, { "content-type": "application/json" });
      const body = JSON.stringify({ result: { node_info: { network: "xian-local-1" } } });
      for (let index = 0; index < body.length; index += 4) response.write(body.slice(index, index + 4));
      response.end();
    } else if (path.startsWith("/busy/")) {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "submission queue full" } }));
    } else if (exact) {
      const body = paddedJson(Number(exact[1]));
      response.writeHead(200, { "content-type": "application/json", "content-length": body.length });
      response.end(body);
    } else {
      stream(response, 256 * 1024 * 1024);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const client = (path: string, maxResponseBytes?: number) =>
  new XianClient({ rpcUrl: `${base}${path}`, maxResponseBytes, requestTimeoutMs: 20_000 });

describe("RPC response-size limit", () => {
  it("defaults to 32 MiB and is a transport error", () => {
    expect(MAX_RESPONSE_BYTES).toBe(32 * 1024 * 1024);
    expect(new ResponseTooLargeError(1, "u")).toBeInstanceOf(TransportError);
  });

  it("reads a chunked body without a declared length", async () => {
    await expect(client("").getStatus()).resolves.toMatchObject({
      result: { node_info: { network: "xian-local-1" } }
    });
  });

  it("reads a body at the limit and refuses a declared length over it", async () => {
    const at = client("/exact-4096", 4096);
    await expect(at.getStatus()).resolves.toBeDefined();
    const over = client("/exact-4097", 4096);
    await expect(over.getStatus()).rejects.toThrow(ResponseTooLargeError);
    await expect(over.getStatus()).rejects.toThrow("exceeds the 4096-byte limit");
  });

  it("preserves the size error when reading an HTTP error as a JSON-RPC answer", async () => {
    await expect(client("/busy", 8).getTx("01")).rejects.toThrow(ResponseTooLargeError);
    await expect(client("/busy", 128).getTx("01")).rejects.toThrow("submission queue full");
  });

  it.each(["null", "busy", '{"error":null}', '{"error":[]}', '{"error":"busy"}'])(
    "leaves a malformed RPC error to HTTP handling (%s)", async (body) => {
      const response = new Response(body, { status: 503 });
      await expect(readRpcErrorAnswer(response, "http://node")).resolves.toBeUndefined();
    }
  );

  it("stops reading an endless chunked body at the limit", async () => {
    written.length = 0;
    await expect(client("/endless", 65536).getStatus()).rejects.toThrow(ResponseTooLargeError);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The server could push 256 MiB; the client hangs up after a few chunks.
    expect(written[0]).toBeLessThan(64 * 1024 * 1024);
  });

  it("stops an endless body at the default limit", async () => {
    await expect(client("/endless").getStatus()).rejects.toThrow(
      `exceeds the ${MAX_RESPONSE_BYTES}-byte limit`
    );
  });

  it("reads an empty body and refuses an empty body that declares too much", async () => {
    await expect(readLimitedBody(new Response(null), "http://node", 8)).resolves.toEqual(new Uint8Array());
    const declared = new Response(null, { headers: { "content-length": "9" } });
    await expect(readLimitedBody(declared, "http://node", 8)).rejects.toThrow("exceeds the 8-byte limit");
  });
});
