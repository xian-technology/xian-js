import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "./bytes.js";
import type { MatRiCTProver } from "./types.js";

const lengths: readonly [number, number][] = [
  [0, 0],
  [64, 3584],
  [40, 4941],
  [469, 4480],
  [814686, 76810],
  [889456, 0],
  [3584, 0],
  [814694, 76810],
  [889464, 0],
];
interface NativeModule extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  xmt_input: () => number;
  xmt_output: () => number;
  xmt_call: (
    op: number,
    input: number,
    ilen: number,
    out: number,
    olen: number,
  ) => number;
  xmt_clear: () => void;
}

/** Instantiate trusted, locally bundled code. Each instance processes one call at a time. */
export async function createMatRiCTProver(
  bytes: Uint8Array,
): Promise<MatRiCTProver> {
  const localBytes = new Uint8Array(bytes);
  if (
    hex(sha256(localBytes)) !==
    "7d60127ebba680297bbeb5250a30f504148272d1b468c3c82de4a9634405d781"
  )
    throw Error("untrusted MatRiCT prover bytes");
  const module = await WebAssembly.compile(localBytes);
  if (WebAssembly.Module.imports(module).length)
    throw Error("MatRiCT WASM imports are forbidden");
  const { exports } = await WebAssembly.instantiate(module);
  const native = exports as NativeModule;
  if (
    !(native.memory instanceof WebAssembly.Memory) ||
    ["xmt_input", "xmt_output", "xmt_clear", "xmt_call"].some(
      (k) => typeof native[k] !== "function",
    )
  )
    throw Error("invalid MatRiCT WASM ABI");
  return {
    call(op, input) {
      const layout = lengths[op];
      if (!layout || op === 0 || input.length !== layout[0])
        throw Error("invalid MatRiCT prover input");
      const inPtr = native.xmt_input(),
        outPtr = native.xmt_output();
      try {
        new Uint8Array(native.memory.buffer, inPtr, input.length).set(input);
        const code = native.xmt_call(
          op,
          inPtr,
          input.length,
          outPtr,
          layout[1],
        );
        if (code !== 0) throw Error("MatRiCT prover rejected operation " + op);
        return new Uint8Array(native.memory.buffer, outPtr, layout[1]).slice();
      } finally {
        native.xmt_clear();
      }
    },
  };
}
