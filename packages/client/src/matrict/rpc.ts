import { MAX_RESPONSE_BYTES, readLimitedBody, withRequestDeadline } from "../transport.js";
import { base64ToUtf8 } from "../encoding.js";
import { verifyPoolProofs } from "./proofs.js";
import { fixedHex, POOL, scopeBytes } from "./bytes.js";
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
  const notes = natural(p.note_count), serials = natural(p.serial_count);
  if (notes > 0xffffffff || serials > 0xffffffff) throw Error("invalid committed pool counts");
  return { height, appHash: hash(p.app_hash), notes, serials };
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
class PendingCommit extends Error {}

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
        if (method === "commit" && body.id === 1 && body.error &&
            object(body.error).code === -32603 &&
            object(body.error).data === "commit (" + params.height + ") not found")
          throw new PendingCommit("waiting for committed pool header");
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
  private async commit(height: number) {
    const until = Date.now() + Math.min(this.options.timeoutMs ?? 20_000, 20_000);
    for (;;) {
      this.options.signal?.throwIfAborted();
      try {
        return await this.call("commit", { height: String(height) });
      } catch (error) {
        if (!(error instanceof PendingCommit) || Date.now() + 250 > until) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
  }
  async block(height: number, chainId: string) {
    const result = await this.commit(height);
    const signed = object(result.signed_header);
    const h = object(signed.header), commit = object(signed.commit);
    if (h.chain_id !== chainId || String(h.height) !== String(height) ||
        String(commit.height) !== String(height))
      throw Error("unexpected verified chain or block height");
    return { id: hash(object(commit.block_id).hash), appHash: h.app_hash, parent: h.last_block_id };
  }
  async anchor(state: Snapshot, chainId: string) {
    const block = await this.block(state.height, chainId);
    // A quiet tip can already carry this same root. A changed root needs
    // the successor that binds it to the sampled block.
    if (typeof block.appHash !== "string" || block.appHash.toLowerCase() !== state.appHash) {
      const child = await this.block(state.height + 1, chainId);
      if (hash(child.appHash) !== state.appHash || hash(object(child.parent).hash) !== block.id)
        throw Error("unconfirmed private pool state");
    }
    return block.id;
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
  async pages(
    scope: MatRiCTScope,
    kind: "notes" | "serials",
    initial: Snapshot,
    history: MatRiCTHistory,
    previous: Snapshot,
  ) {
    const notes = kind === "notes", limit = notes ? 32 : 256;
    let start = notes ? history.notes.length : history.spent.length;
    while (start < initial[kind]) {
      const count = Math.min(limit, initial[kind] - start);
      const { value, status } = await this.read(
        "/matrict/" + kind + "/start=" + start + "/limit=" + count + "/proof=1", scope,
      );
      checkPrefix(status, previous);
      const rows = value[kind];
      if (value.start !== start || value.next !== start + count ||
          !Array.isArray(rows) || rows.length !== count)
        throw Error("incomplete private pool page");
      const entries: [string, unknown][] = [];
      for (const [offset, row] of rows.entries()) {
        const index = start + offset;
        if (notes) {
          const item = decodeNote(row, index);
          entries.push([POOL + ".notes:" + index, item.note],
            [POOL + ".deliveries:" + index, item.delivery]);
          history.notes.push(item);
        } else {
          const serial = decodeSerial(row);
          entries.push([POOL + ".serial_index:" + index, serial]);
          history.spent.push(serial);
        }
      }
      verifyPoolProofs(status.appHash, value.proofs, entries);
      if (status.height !== previous.height) await this.anchor(status, scope.chain_id);
      previous = status;
      start += count;
    }
    return previous;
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
  const { status, value } = await reader.read("/matrict/status/proof=1", options.scope);
  verifyPoolProofs(status.appHash, value.proofs, [
    ["__runtime_features.matrict", true], ["__matrict_pool_id", options.scope.pool_id],
    [POOL + ".note_count", status.notes], [POOL + ".serial_count", status.serials],
  ]);
  await checkAppHash(reader, options.scope.chain_id, trust, status);
  const block_hash = await reader.anchor(status, options.scope.chain_id);
  return { reader, status, block_hash };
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

/** Validate the selected pool without disclosing any wallet state or fetching rows. */
export async function loadMatRiCTCheckpoint(options: MatRiCTHistoryOptions) {
  const { status, block_hash } = await trustedPool(options);
  return { height: status.height, block_hash, app_hash: status.appHash };
}

interface Prefix {
  key: string;
  fetch: typeof fetch;
  status: Snapshot;
  history: MatRiCTHistory;
}

function copyHistory(history: MatRiCTHistory): MatRiCTHistory {
  return { ...history, spent: history.spent.slice(),
    notes: history.notes.map(({ note, delivery }) => ({ note, delivery: { ...delivery } })) };
}

function cacheKey({ rpcUrl, scope, trust }: MatRiCTHistoryOptions) {
  return JSON.stringify([endpoint(rpcUrl), scope.chain_id, scope.pool_id,
    trust?.first_block_hash, trust?.mode,
    trust?.mode === "pinned_app_hash" && [trust.height, trust.app_hash]]);
}

async function extendHistory(options: MatRiCTHistoryOptions, saved?: Prefix) {
  const { reader, status, block_hash } = await trustedPool(options);
  const scope = options.scope;
  if (saved) {
    checkPrefix(status, saved.status);
    const id = status.height === saved.status.height ? block_hash :
      (await reader.block(saved.status.height, scope.chain_id)).id;
    if (id !== saved.history.block_hash) throw Error("cached pool block changed");
  }
  const history: MatRiCTHistory = {
    height: status.height, block_hash,
    notes: saved?.history.notes.slice() ?? [], spent: saved?.history.spent.slice() ?? [],
  };
  const next = await reader.pages(scope, "notes", status, history, status);
  await reader.pages(scope, "serials", status, history, next);
  if (new Set(history.spent).size !== history.spent.length)
    throw Error("duplicate finalized serial");
  if ((await reader.block(status.height, scope.chain_id)).id !== block_hash)
    throw Error("committed block changed during scan");
  return { status, history };
}

/** Retain one public prefix per loader. The selected validating RPC remains
 * the authority for committed headers. Only complete verified scans publish. */
export function createMatRiCTHistoryLoader() {
  let cached: Prefix | undefined;
  return async (input: MatRiCTHistoryOptions): Promise<MatRiCTHistory> => {
    const before = cached;
    const fetch = input.fetch ?? globalThis.fetch;
    const options = { ...input, fetch, scope: { ...input.scope }, trust: { ...input.trust } };
    const key = cacheKey(options);
    const saved = before?.key === key && before.fetch === fetch ? before : undefined;
    const result = await extendHistory(options, saved);
    if (cached !== before) throw Error("concurrent private pool scan");
    cached = { key, fetch, ...result };
    return copyHistory(result.history);
  };
}

export function loadMatRiCTHistory(options: MatRiCTHistoryOptions): Promise<MatRiCTHistory> {
  return extendHistory(options).then(({ history }) => history);
}
