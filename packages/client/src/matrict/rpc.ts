import { MAX_RESPONSE_BYTES, readLimitedBody, withRequestDeadline } from "../transport.js";
import { base64ToUtf8 } from "../encoding.js";
import { fixedHex, scopeBytes } from "./bytes.js";
import type { MatRiCTScope, MatRiCTHistory } from "./types.js";

export type MatRiCTTrust =
  | { mode: "trusted_validating_node"; first_block_hash: string }
  | {
      mode: "pinned_app_hash";
      first_block_hash: string;
      height: number;
      app_hash: string;
    };
interface PoolRpcOptions {
  rpcUrl: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface MatRiCTHistoryOptions extends PoolRpcOptions {
  scope: MatRiCTScope;
  trust: MatRiCTTrust;
}

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("invalid committed RPC response");
  return value as ObjectValue;
}
function natural(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw Error("invalid committed count");
  return value;
}
function hash(value: unknown): string {
  if (typeof value !== "string" || !/^[a-fA-F0-9]{64}$/.test(value))
    throw Error("invalid committed hash");
  return value.toLowerCase();
}
function endpoint(input: string) {
  const url = new URL(input);
  const local =
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.protocol !== "https:" && !local)
  )
    throw Error("private wallet requires trusted HTTPS or loopback RPC");
  return url.toString();
}
interface Snapshot {
  height: number;
  appHash: string;
  notes: number;
  serials: number;
}
const hasPool = (p: ObjectValue) =>
  p.enabled === true && p.suite === "xian-matrict-n50-v1";
function snapshot(p: ObjectValue, scope: MatRiCTScope): Snapshot {
  if (
    !hasPool(p) ||
    p.chain_id !== scope.chain_id ||
    p.pool_id !== scope.pool_id
  )
    throw Error("native pool capability or scope mismatch");
  const height = natural(p.height);
  if (!height) throw Error("invalid committed pool height");
  return {
    height,
    appHash: hash(p.app_hash),
    notes: natural(p.note_count),
    serials: natural(p.serial_count),
  };
}
function checkPrefix(page: Snapshot, initial: Snapshot) {
  if (
    page.height < initial.height ||
    page.notes < initial.notes ||
    page.serials < initial.serials
  )
    throw Error("inconsistent immutable pool history");
  if (
    page.height === initial.height &&
    (page.appHash !== initial.appHash ||
      page.notes !== initial.notes ||
      page.serials !== initial.serials)
  )
    throw Error("inconsistent state at committed height");
}
function decodeNote(
  raw: unknown,
  index: number,
): MatRiCTHistory["notes"][number] {
  const n = object(raw);
  if (
    n.index !== index ||
    typeof n.note !== "string" ||
    typeof n.delivery !== "string" ||
    (n.output_index !== 0 && n.output_index !== 1)
  )
    throw Error("invalid private note page");
  return {
    note: n.note,
    delivery: { output_index: n.output_index, packet: n.delivery },
  };
}
function decodeSerial(raw: unknown) {
  if (typeof raw !== "string") throw Error("invalid public spent serial");
  fixedHex(raw, 32);
  return raw;
}
class PoolReader {
  private readonly url: string;
  constructor(private readonly options: PoolRpcOptions) {
    this.url = endpoint(options.rpcUrl);
  }
  private async call(method: string, params: ObjectValue) {
    return withRequestDeadline(
      async (signal) => {
        const r = await (this.options.fetch ?? globalThis.fetch)(this.url, {
          method: "POST",
          credentials: "omit",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal,
        });
        if (!r.ok) throw Error("trusted validator request failed");
        const text = new TextDecoder().decode(
          await readLimitedBody(r, this.url, MAX_RESPONSE_BYTES),
        );
        const body = object(JSON.parse(text));
        if (body.error || body.id !== 1)
          throw Error("trusted validator rejected " + method);
        return object(body.result);
      },
      {
        signal: this.options.signal,
        timeoutMs: this.options.timeoutMs ?? 30_000,
        url: this.url,
        label: "private pool RPC",
      },
    );
  }
  async block(height: number, chainId: string) {
    const b = await this.call("block", { height: String(height) }),
      h = object(object(b.block).header);
    if (
      h.chain_id !== chainId ||
      String(h.height) !== String(height)
    )
      throw Error("unexpected verified chain or block height");
    return { id: hash(object(b.block_id).hash), appHash: h.app_hash };
  }
  async query(path: string) {
    const q = object((await this.call("abci_query", { path })).response);
    if (q.code !== 0 || typeof q.value !== "string")
      throw Error("native pool query unavailable or rejected");
    return { value: object(JSON.parse(base64ToUtf8(q.value))), height: q.height, key: q.key, info: q.info };
  }
  async read(path: string, scope: MatRiCTScope) {
    const { value, height } = await this.query(path),
      status = snapshot(value, scope);
    if (height !== undefined && String(height) !== String(status.height))
      throw Error("invalid committed pool height");
    return { value, status };
  }
  async pages<T>(
    scope: MatRiCTScope,
    kind: "notes" | "serials",
    limit: number,
    initial: Snapshot,
    decode: (entry: unknown, index: number) => T,
  ): Promise<T[]> {
    const values: T[] = [];
    while (values.length < initial[kind]) {
      const start = values.length,
        count = Math.min(limit, initial[kind] - start);
      const { value, status } = await this.read(
        "/matrict/" + kind + "/start=" + start + "/limit=" + count,
        scope,
      );
      checkPrefix(status, initial);
      const entries = value[kind];
      if (
        value.start !== start ||
        value.next !== start + count ||
        !Array.isArray(entries) ||
        entries.length !== count
      )
        throw Error("incomplete private pool page");
      for (const [offset, entry] of entries.entries())
        values.push(decode(entry, start + offset));
    }
    return values;
  }
}
async function checkAppHash(
  reader: PoolReader,
  chainId: string,
  trust: MatRiCTTrust,
  state: Snapshot,
) {
  if (trust.mode !== "pinned_app_hash") return;
  fixedHex(trust.app_hash, 32);
  if (
    !Number.isSafeInteger(trust.height) ||
    trust.height < 1 ||
    trust.height > state.height ||
    (trust.height === state.height && trust.app_hash !== state.appHash)
  )
    throw Error("pinned pool height or app hash mismatch");
  if (hash((await reader.block(trust.height + 1, chainId)).appHash) !== trust.app_hash)
    throw Error("successor block does not commit the pinned application hash");
}
async function trustedPool(options: MatRiCTHistoryOptions) {
  scopeBytes(options.scope);
  const trust = options.trust;
  if (
    !trust ||
    !["trusted_validating_node", "pinned_app_hash"].includes(trust.mode)
  )
    throw Error("trusted validating node required");
  fixedHex(trust.first_block_hash, 32);
  const reader = new PoolReader(options);
  if ((await reader.block(1, options.scope.chain_id)).id !== trust.first_block_hash)
    throw Error("trusted genesis block mismatch");
  const { status } = await reader.read("/matrict/status", options.scope);
  await checkAppHash(reader, options.scope.chain_id, trust, status);
  return { reader, status };
}

/** What the selected node says about its private pool. The caller decides whether to trust that node. */
export async function discoverMatRiCTPool(
  options: PoolRpcOptions,
): Promise<{ chain_id: string; pool_id: string; first_block_hash: string }> {
  const reader = new PoolReader(options);
  const { value } = await reader.query("/matrict/status");
  if (!hasPool(value)) throw Error("This network has no private XIAN.");
  if (typeof value.chain_id !== "string") throw Error("invalid committed chain ID");
  const first = await reader.block(1, value.chain_id);
  return {
    chain_id: value.chain_id,
    pool_id: hash(value.pool_id),
    first_block_hash: first.id,
  };
}

function policyLimit(value: unknown, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw Error("Invalid committed fee policy limit for the native XIAN pool");
  return value;
}

/** Read the current consensus fee policy without disclosing any wallet or payment data. */
export async function loadPrivatePaymentFeeCap(options: MatRiCTHistoryOptions): Promise<number> {
  const { reader, status } = await trustedPool(options);
  const { value, height, key, info } = await reader.query("/get/__fee_policy");
  if (info !== "dict" || key !== btoa("__fee_policy"))
    throw Error("Unexpected fee policy RPC response");
  // The node encodes the int64 height as a decimal string. Local adapters may decode it.
  const committedHeight = typeof height === "string" && /^[1-9][0-9]*$/.test(height) ? Number(height) : height;
  if (natural(committedHeight) < status.height)
    throw Error("Fee policy is older than the committed pool state");
  if (Object.keys(value).length !== 3 || value.tx_fee_mode !== "paid_metered")
    throw Error("Expected the committed paid fee policy for the native XIAN pool");
  // Match ABCI's block limit and the current VM transaction limit.
  const blockLimit = policyLimit(value.max_block_chi, 10_000_000);
  return policyLimit(value.max_tx_chi, Math.min(blockLimit, 1_000_000));
}

/** Entries are immutable; the operator's validating RPC is trusted for page contents. */
export async function loadMatRiCTHistory(options: MatRiCTHistoryOptions): Promise<MatRiCTHistory> {
  const { scope } = options;
  const { reader, status } = await trustedPool(options);
  const committed = await reader.block(status.height, scope.chain_id);
  const notes = await reader.pages(scope, "notes", 16, status, decodeNote);
  const spent = await reader.pages(scope, "serials", 128, status, decodeSerial);
  if ((await reader.block(status.height, scope.chain_id)).id !== committed.id)
    throw Error("committed block changed during scan");
  return { height: status.height, block_hash: committed.id, notes, spent };
}
