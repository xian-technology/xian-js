// Node only. The caller controls the installation. Wallet requests cannot choose code.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

function executable(file, expected) {
  if (!file || !isAbsolute(file) || !/^[0-9a-f]{64}$/.test(expected ?? ""))
    throw Error("Native proving requires an absolute path and pinned SHA-256");
  const info = statSync(file);
  if (!info.isFile() || info.size > 16 * 1024 * 1024)
    throw Error("Invalid native prover file");
  const bytes = readFileSync(file);
  if (createHash("sha256").update(bytes).digest("hex") !== expected)
    throw Error("Untrusted native prover");
  return bytes;
}

function prove(bytes, input, fee) {
  // Execute the exact verified bytes in a fresh owner-only directory, even if
  // the source path changes. The only file here is the public executable.
  const dir = mkdtempSync(join(tmpdir(), "xian-spend-"));
  try {
    const file = join(dir, "prove");
    writeFileSync(file, bytes, { mode: 0o500, flag: "wx" });
    const result = spawnSync(file, fee ? ["--fee"] : [], {
      cwd: dir,
      env: {},
      input,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 120000,
      killSignal: "SIGKILL",
      maxBuffer: 76810,
    });
    if (
      result.error ||
      result.status !== 0 ||
      result.stdout?.length !== 76810
    ) {
      result.stdout?.fill(0);
      throw Error("Native prover rejected spend");
    }
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkedSpend(wasm, bytes, input, fee) {
  if (!(input instanceof Uint8Array) || input.length !== 814686 + (fee ? 8 : 0))
    throw Error("Invalid native spend input");
  const result = prove(bytes, input, fee);
  try {
    // The pinned ABI ends the input with two keys, two amounts and 32 random bytes.
    // Reopen both outputs and verify the proof before authorizing a record.
    for (let i = 0; i < 2; i++) {
      const start = input.length - 48 + i * 8;
      const disclosure = Buffer.concat([
        input.subarray(start, start + 8),
        result.subarray(8960 + 461 * i, 8960 + 461 * (i + 1)),
      ]);
      try {
        if (
          !result
            .subarray(4480 * i, 4480 * (i + 1))
            .equals(wasm.call(3, disclosure))
        )
          throw Error("Native output mismatch");
      } finally {
        disclosure.fill(0);
      }
    }
    wasm.call(
      fee ? 8 : 5,
      Buffer.concat([
        input.subarray(0, 806400 + (fee ? 8 : 0)),
        input.subarray(-7216, -48),
        result.subarray(0, 8960),
        result.subarray(9882),
      ]),
    );
    return new Uint8Array(result);
  } finally {
    result.fill(0);
  }
}

/** Only an explicit local configuration enables native spends. Never retry a failed proof. */
export function withNativeSpend(wasm, env) {
  const { XIAN_MATRICT_NATIVE: file, XIAN_MATRICT_NATIVE_SHA256: digest } = env;
  if (file === undefined && digest === undefined) return wasm;
  const bytes = executable(file, digest);
  return {
    call(op, input) {
      return op === 4 || op === 7
        ? checkedSpend(wasm, bytes, input, op === 7)
        : wasm.call(op, input);
    },
  };
}
