import { validateReceiptTiming } from "@xian-tech/types/internal/nonce-reservation";
import { transactionFailureReason } from "@xian-tech/types";

import { fetchResponse, MAX_RESPONSE_BYTES, PRIVATE_RPC, readJsonResponse, readRpcErrorAnswer, withRequestDeadline } from "./transport.js";
import { BROADCAST_ENDPOINTS, duplicateTxMessage, executedSubmission, parseBroadcastResponse } from "./broadcast.js";
import { BlockReceiptLookup } from "./block-receipt.js";
import { asRecord, isCommittedHeight, isResultCode, readErrorMessage, rpcFields } from "./rpc-response.js";
import { DEFAULT_VM_PROFILE, fixed, fixedValueText, parseInteger, type XianVmProfile } from "./numeric.js";
import { b64 } from "./matrict/bytes.js";
import { privateFeeBudget, decodeSubmittedTransaction, hashSubmittedTransaction, isHybridSpend, prepareSubmission, prepareTransaction, type PreparedTransaction } from "./transaction.js";
import {
  base64ToBytes,
  base64ToUtf8,
  bytesToHex,
  canonicalizeRuntime,
  decodeRuntime,
  encodeRuntime,
  normalizeMaybeInteger,
  normalizeMaybeXianNumber,
  parseXianNumber,
  sortKeysDeep,
  utf8ToBytes
} from "./encoding.js";
import { chiToSupply, requireSafeSimulation } from "./chi.js";
import { committedFeePolicy, feePolicyFromSimulation, type XianFeePolicy } from "./fees.js";
import { isValidEd25519Signature } from "./ed25519.js";
import {
  AbciError, RpcError, SimulationError, TokenNotFoundError, TransactionError, TransportError, TxNotFoundError, TxTimeoutError, XianClientError
} from "./errors.js";
import { NonceReservationManager } from "./nonce-reservation.js";
import { WatchApi } from "./watch.js";
import type {
  BroadcastMode,
  BroadcastTxOptions,
  BuildTxRequest,
  ContractSendOptions,
  DeployContractOptions,
  SubmitContractOptions,
  EstimateChiResult,
  GetTokenBalancesOptions,
  SimulateRequest,
  XianAbciQueryOptions,
  XianContractVars,
  XianDexCandle,
  XianDexCandleOptions,
  XianDexCandlePage,
  XianEventListOptions,
  XianEventPage,
  XianIndexedBlock,
  XianIndexedEvent,
  XianIndexedTransaction,
  XianPageOptions,
  XianRecentEventsResult,
  TokenApproveOptions,
  TokenTransferOptions,
  TransactionReceipt,
  TransactionSubmission,
  WaitForTxOptions,
  XianClientOptions,
  XianTokenBalance,
  XianTokenBalancesResult,
  XianSignedTransaction,
  XianSigner,
  XianTxPayload,
  XianUnsignedTransaction
} from "./types.js";

export { MAX_RESPONSE_BYTES, mergeAbortSignals } from "./transport.js";

const EMPTY_ABCI_VALUE = "AA==";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 500;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** A node simulates only a few calls at once (two by default) and refuses more with this result. */
const FULL_NODE_ANSWER = "Simulation capacity exceeded on this node; retry later";
const FULL_NODE_DELAYS_MS = [100, 200, 400];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isIdentifier(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_]*$/.test(value);
}

function isNonNegativeInteger(value: unknown): value is number | bigint {
  if (typeof value === "bigint") {
    return value >= 0n && value <= MAX_SAFE_BIGINT;
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHexKey(value: string): boolean {
  return /^[a-fA-F0-9]{64}$/.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function validateTransactionJsonValue(value: unknown): boolean {
  if (value == null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "bigint") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value);
  }
  if (value instanceof Uint8Array) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every((item) => validateTransactionJsonValue(item));
  }
  if (isPlainObject(value)) {
    return Object.values(value).every((item) => validateTransactionJsonValue(item));
  }
  return false;
}

function parseJsonResult(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function normalizeMaybeNumber(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  if (/^-?\d+$/.test(value)) {
    return parseXianNumber(value);
  }
  return value;
}

function normalizeMaybeString(value: unknown): string | null {
  if (value == null) {
    return null;
  }
  return typeof value === "string" ? value : String(value);
}

function normalizeMaybeDecimalText(value: unknown): string | null {
  return fixedValueText(value) ?? normalizeMaybeString(value);
}

function normalizeMaybeBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function normalizeMaybeRecord(value: unknown, profile: XianVmProfile): Record<string, unknown> | null {
  if (typeof value === "string") {
    value = decodeRuntime(value, profile);
  }
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function timestampPathParam(value: Date | number | string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.getUTCMilliseconds() ? value.toISOString() : String(value.getTime() / 1000);
  }
  if (typeof value === "string") {
    const text = value.trim();
    return text.endsWith("+00:00") ? `${text.slice(0, -6)}Z` : text || null;
  }
  return Number.isFinite(value) ? String(value) : null;
}

function pageLimit(options: XianPageOptions | undefined, fallback = 100): number {
  return clampPageSize(options?.limit, fallback);
}

function pageOffset(options: XianPageOptions | undefined): number {
  return clampOffset(options?.offset);
}

function normalizeIndexedBlock(item: Record<string, unknown>): XianIndexedBlock {
  return {
    height: normalizeMaybeXianNumber(item.height),
    blockHash: normalizeMaybeString(item.block_hash ?? item.hash),
    appHash: normalizeMaybeString(item.app_hash),
    blockTime: normalizeMaybeString(item.block_time) ?? normalizeMaybeXianNumber(item.block_time),
    blockTimeIso: normalizeMaybeString(item.block_time_iso),
    proposer: normalizeMaybeString(item.proposer),
    txCount: normalizeMaybeInteger(item.tx_count),
    raw: item
  };
}

function normalizeIndexedTransaction(
  item: Record<string, unknown>,
  profile: XianVmProfile
): XianIndexedTransaction {
  return {
    txHash: normalizeMaybeString(item.tx_hash),
    blockHeight: normalizeMaybeXianNumber(item.block_height),
    blockHash: normalizeMaybeString(item.block_hash),
    blockTime: normalizeMaybeString(item.block_time) ?? normalizeMaybeXianNumber(item.block_time),
    txIndex: normalizeMaybeInteger(item.tx_index),
    sender: normalizeMaybeString(item.sender),
    nonce: normalizeMaybeXianNumber(item.nonce),
    contract: normalizeMaybeString(item.contract),
    functionName: normalizeMaybeString(item.function),
    success: normalizeMaybeBoolean(item.success),
    statusCode: normalizeMaybeInteger(item.status_code),
    chiUsed: normalizeMaybeXianNumber(item.chi_used),
    result: item.result,
    payload: normalizeMaybeRecord(item.payload, profile),
    envelope: item.envelope,
    createdAt: normalizeMaybeString(item.created_at),
    raw: item
  };
}

function normalizeIndexedEvent(item: Record<string, unknown>, profile: XianVmProfile): XianIndexedEvent {
  return {
    id: normalizeMaybeInteger(item.id),
    blockHeight: normalizeMaybeXianNumber(item.block_height),
    txHash: normalizeMaybeString(item.tx_hash),
    txIndex: normalizeMaybeInteger(item.tx_index),
    eventIndex: normalizeMaybeInteger(item.event_index),
    contract: normalizeMaybeString(item.contract),
    event: normalizeMaybeString(item.event),
    signer: normalizeMaybeString(item.signer),
    caller: normalizeMaybeString(item.caller),
    dataIndexed: normalizeMaybeRecord(item.data_indexed, profile),
    data: normalizeMaybeRecord(item.data, profile),
    createdAt: normalizeMaybeString(item.created_at),
    raw: item
  };
}

function normalizeDexCandle(item: Record<string, unknown>): XianDexCandle {
  return {
    source: normalizeMaybeString(item.source),
    marketId: normalizeMaybeString(item.market_id),
    pairId: normalizeMaybeInteger(item.pair_id),
    bucketStart: normalizeMaybeString(item.bucket_start),
    bucketEnd: normalizeMaybeString(item.bucket_end),
    open: normalizeMaybeDecimalText(item.open),
    high: normalizeMaybeDecimalText(item.high),
    low: normalizeMaybeDecimalText(item.low),
    close: normalizeMaybeDecimalText(item.close),
    volumeToken0: normalizeMaybeDecimalText(item.volume_token0),
    volumeToken1: normalizeMaybeDecimalText(item.volume_token1),
    tradeCount: normalizeMaybeInteger(item.trade_count),
    firstBlockHeight: normalizeMaybeXianNumber(item.first_block_height),
    lastBlockHeight: normalizeMaybeXianNumber(item.last_block_height),
    firstEventId: normalizeMaybeInteger(item.first_event_id),
    lastEventId: normalizeMaybeInteger(item.last_event_id),
    raw: item
  };
}

function normalizeTokenBalances(rows: unknown): XianTokenBalance[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((item): item is Record<string, unknown> => item != null && typeof item === "object")
    .map((item) => ({
      contract: String(item.contract ?? ""),
      balance: normalizeMaybeDecimalText(item.balance),
      name: normalizeMaybeString(item.name),
      symbol: normalizeMaybeString(item.symbol),
      logoUrl: normalizeMaybeString(item.logo_url),
      lastTxHash: normalizeMaybeString(item.last_tx_hash),
      lastBlockHeight: normalizeMaybeXianNumber(item.last_block_height),
      updatedAt: normalizeMaybeString(item.updated_at)
    }));
}

function normalizeIndexedEvents(value: unknown, profile: XianVmProfile): XianIndexedEvent[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is Record<string, unknown> => item != null && typeof item === "object")
        .map((item) => normalizeIndexedEvent(item, profile))
    : [];
}

function eventCursor(value: number | undefined): number | null {
  const cursor = normalizeMaybeInteger(value);
  if (value != null && cursor === null) throw new RangeError("afterId must be a safe integer");
  return cursor;
}

function eventPageItems(
  rows: unknown[], profile: XianVmProfile, afterId: number, scannedId = Number.MAX_SAFE_INTEGER
): XianIndexedEvent[] {
  let previous = afterId;
  return rows.map((row) => {
    const item = normalizeIndexedEvent(rpcFields(row), profile);
    if (item.id === null || item.id <= previous || item.id > scannedId) {
      throw new AbciError("Invalid event ID in the scanned range.", row);
    }
    previous = item.id;
    return item;
  });
}

function normalizeDexCandles(value: unknown): XianDexCandle[] {
  const items = Array.isArray(value)
    ? value
    : value != null && typeof value === "object"
      ? (value as Record<string, unknown>).items
      : [];
  return Array.isArray(items)
    ? items
        .filter((item): item is Record<string, unknown> => item != null && typeof item === "object")
        .map((item) => normalizeDexCandle(item))
    : [];
}

/**
 * Coerce a chi_used value from a simulation response to a JS number.
 *
 * The simulator returns chi_used as either a number or a stringified
 * integer. Historically we used Number.parseInt here, which silently
 * truncates on scientific notation ("1e6" → 1), decimals ("1.5" → 1),
 * and loses precision above 2^53 for large strings. parseXianNumber
 * runs it through BigInt so oversized values are flagged. Chi values
 * in practice fit comfortably inside Number.MAX_SAFE_INTEGER, so we
 * collapse the bigint branch back to a number and throw only if the
 * estimate is actually too large to represent safely — that can't
 * happen today, but an explicit failure beats a silent mis-estimate.
 */
function coerceChiEstimate(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (value == null) {
    throw new Error("simulation response is missing chi_used");
  }
  const raw = String(value).trim();
  if (raw === "") {
    throw new Error("simulation response has empty chi_used");
  }
  try {
    const parsed = parseXianNumber(raw);
    if (typeof parsed === "bigint") {
      throw new Error(
        `chi_used estimate ${raw} exceeds Number.MAX_SAFE_INTEGER`
      );
    }
    return parsed;
  } catch (err) {
    throw new Error(
      `invalid chi_used estimate ${JSON.stringify(value)}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

function clampPageSize(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(Math.trunc(value), 1_000));
}

function clampOffset(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

/** A simulation whose call failed describes a transaction that fails. */
function requireExecuted(simulation: Record<string, unknown>): Record<string, unknown> {
  const status = simulation.status;
  if (status != null && status !== 0) {
    throw new SimulationError(String(simulation.result ?? "Simulation failed"), simulation);
  }
  return simulation;
}

function validatePayload(payload: XianTxPayload, profile: XianVmProfile): void {
  const keys = Object.keys(payload).sort();
  const expected = ["chain_id", "chi_supplied", "contract", "function", "kwargs", "nonce", "sender"];
  if (keys.join(",") !== expected.join(",")) {
    throw new TransactionError("payload must contain the canonical Xian transaction keys");
  }
  if (!isHexKey(payload.sender)) {
    throw new TransactionError("sender must be a 32-byte hex public key");
  }
  if (typeof payload.chain_id !== "string" || !payload.chain_id) {
    throw new TransactionError("chain_id must be a nonempty string");
  }
  if (!isIdentifier(payload.contract) && payload.contract !== "_accounts") {
    throw new TransactionError("contract must be a valid identifier");
  }
  if (!isIdentifier(payload.function)) {
    throw new TransactionError("function must be a valid identifier");
  }
  if (!isNonNegativeInteger(payload.nonce)) {
    throw new TransactionError("nonce must be a non-negative integer");
  }
  if (!isNonNegativeInteger(payload.chi_supplied)) {
    throw new TransactionError("chi_supplied must be a non-negative integer");
  }

  if (!isPlainObject(payload.kwargs)) {
    throw new TransactionError("kwargs must be an object");
  }
  for (const key of Object.keys(payload.kwargs)) {
    if (!isIdentifier(key)) {
      throw new TransactionError("kwargs keys must be valid identifiers");
    }
  }
  if (profile === "xian_vm_v1" && !validateTransactionJsonValue(payload.kwargs)) {
    throw new TransactionError("kwargs values must be JSON-compatible transaction values");
  }
}

async function checkSignerAddress(signer: XianSigner, sender: string): Promise<void> {
  if (typeof signer.getAddress === "function" && await signer.getAddress() !== sender) {
    throw new TransactionError("signer address does not match payload sender");
  }
}

function checkedSignedTransaction(
  signed: XianSignedTransaction, message: string, profile: XianVmProfile
): XianSignedTransaction {
  if (canonicalizeRuntime(signed.payload, profile) !== message)
    throw new TransactionError("signer changed the transaction payload");
  const metadata = signed.metadata;
  if (metadata.tx_format !== undefined) {
    if (profile !== "xian_vm_v2" || !isHybridSpend(signed))
      throw new TransactionError("signer returned invalid hybrid authorization");
  } else if (Object.keys(metadata).length !== 1 || !isValidEd25519Signature(metadata.signature ?? "")) {
    throw new TransactionError("signer returned an invalid Ed25519 signature");
  }
  return signed;
}

export class XianClient {
  readonly rpcUrl: string;
  readonly vmProfile: XianVmProfile;
  readonly dashboardUrl?: string;
  readonly watch: WatchApi;

  private readonly fetchFn: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly nonceReservations = new NonceReservationManager();
  private chainIdCache?: string;

  constructor(options: XianClientOptions) {
    this.rpcUrl = stripTrailingSlash(options.rpcUrl);
    this.vmProfile = options.vmProfile ?? DEFAULT_VM_PROFILE;
    if (this.vmProfile !== "xian_vm_v1" && this.vmProfile !== "xian_vm_v2") {
      throw new TypeError("unsupported VM profile");
    }
    this.dashboardUrl = options.dashboardUrl
      ? stripTrailingSlash(options.dashboardUrl)
      : undefined;
    this.chainIdCache = options.chainId;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.watch = new WatchApi({
      rpcUrl: this.rpcUrl,
      dashboardUrl: options.dashboardUrl,
      webSocketFactory: options.webSocketFactory
    });
  }

  private async requestJson(
    method: "GET" | "POST",
    url: string,
    options?: { signal?: AbortSignal; timeoutMs?: number; rpcErrorAnswers?: boolean; body?: string | Uint8Array<ArrayBuffer> }
  ): Promise<Record<string, unknown>> {
    return withRequestDeadline(async (signal) => {
      const response = await fetchResponse(this.fetchFn, url, {
        method,
        headers: method === "POST" ? {
          "content-type": options?.body instanceof Uint8Array ? "application/octet-stream" : "application/json"
        } : undefined,
        signal,
        body: options?.body
      });
      if (response.ok) {
        return readJsonResponse(response, url, signal, this.maxResponseBytes);
      }
      const answer = options?.rpcErrorAnswers ? await readRpcErrorAnswer(response, url, this.maxResponseBytes) : undefined;
      if (answer === undefined) {
        throw new TransportError(`${method} ${url} returned ${response.status}`);
      }
      return answer;
    }, {
      timeoutMs: options?.timeoutMs ?? this.requestTimeoutMs,
      signal: options?.signal,
      url,
      label: "request"
    });
  }

  async abciQuery(
    path: string,
    options?: XianAbciQueryOptions
  ): Promise<Record<string, unknown>> {
    // Keep large simulations out of HTTP request lines, often limited to 8 KiB.
    let data: Record<string, unknown>;
    if (path.length > 2048) {
      data = await this.requestJson("POST", this.rpcUrl, {
        ...options,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "abci_query", params: { path } })
      });
    } else {
      const url = new URL(`${this.rpcUrl}/abci_query`);
      url.searchParams.set("path", JSON.stringify(path));
      data = await this.requestJson("POST", url.toString(), options);
    }
    if ("error" in data) {
      throw new RpcError(readErrorMessage(asRecord(data.error)), data.error);
    }

    const response = asRecord(asRecord(data.result).response);
    const code = response.code;
    if (typeof code === "number" && code !== 0) {
      throw new AbciError(String(response.log ?? "ABCI query failed"), {
        path,
        response
      });
    }

    return data;
  }

  async abciValue<T = unknown>(
    path: string,
    options?: XianAbciQueryOptions
  ): Promise<T | null> {
    const data = await this.abciQuery(path, options);
    const response = asRecord(asRecord(data.result).response);
    return this.decodeAbciValue(response.value, response.info) as T | null;
  }

  private decodeAbciValue(value: unknown, info?: unknown): unknown {
    if (value == null || (value === EMPTY_ABCI_VALUE && info !== "str")) {
      return null;
    }
    const decodedUtf8 = base64ToUtf8(String(value));
    if (info === "json") return JSON.parse(decodedUtf8);
    if (this.vmProfile === "xian_vm_v2") {
      if (info === "decimal") {
        const amount = fixed(decodedUtf8);
        if (amount.__fixed__ !== decodedUtf8) throw new TypeError("noncanonical decimal state");
        return amount;
      }
      if (info === "int") {
        const integer = parseInteger(decodedUtf8);
        return Number.isSafeInteger(Number(integer)) ? Number(integer) : integer;
      }
      if (info === "str") return decodedUtf8;
      if (info === "bool") return decodedUtf8 === "True";
      if (info === "dict" || info === "list") {
        const result = decodeRuntime(decodedUtf8, this.vmProfile);
        if (result == null) throw new TypeError("invalid contract state");
        return result;
      }
    }
    const decoded = decodeRuntime(decodedUtf8, this.vmProfile);
    if (decoded == null) {
      return normalizeMaybeNumber(decodedUtf8);
    }
    return normalizeMaybeNumber(decoded);
  }

  private normalizeTxLookup(data: Record<string, unknown>, submittedTx?: string): TransactionReceipt {
    const result = asRecord(data.result ?? {});
    const txResult = asRecord(result.tx_result ?? {});
    const execution = this.decodeTxExecution(txResult.data);
    const success = txResult.code === 0;
    const txHash = typeof result.hash === "string" ? result.hash : undefined;

    return {
      success,
      txHash,
      message: success ? undefined : transactionFailureReason(execution) ?? execution ?? txResult.log ?? "Transaction failed",
      response: data,
      transaction: this.decodeTxRecord(submittedTx ?? result.tx, txHash),
      execution
    };
  }

  private decodeTxExecution(data: unknown): unknown {
    if (data == null || data === "") return undefined;
    const text = base64ToUtf8(String(data));
    return this.vmProfile === "xian_vm_v2" ? decodeRuntime(text, this.vmProfile) : parseJsonResult(text);
  }

  private decodeTxRecord(value: unknown, txHash?: string): XianSignedTransaction | undefined {
    if (value == null) return undefined;
    const bytes = base64ToBytes(String(value));
    if (txHash && hashSubmittedTransaction(bytes) !== txHash.toUpperCase()) {
      throw new RpcError("Transaction bytes do not match the receipt hash", { txHash });
    }
    // A native fee frame has no public signed transaction to project.
    if (privateFeeBudget(bytes)) return undefined;
    return decodeSubmittedTransaction(bytes, this.vmProfile) as XianSignedTransaction;
  }

  async getGenesis(): Promise<Record<string, unknown>> {
    return this.requestJson("GET", `${this.rpcUrl}/genesis`);
  }

  async getChainId(): Promise<string> {
    if (this.chainIdCache) {
      return this.chainIdCache;
    }

    const status = await this.getStatus();
    const chainId = asRecord(asRecord(status.result).node_info).network;
    if (typeof chainId !== "string" || chainId.length === 0) {
      throw new RpcError("node status did not include node_info.network", status);
    }

    this.chainIdCache = chainId;
    return chainId;
  }

  async getStatus(): Promise<Record<string, unknown>> {
    return this.requestJson("GET", `${this.rpcUrl}/status`);
  }

  async getBlock(height: number | string): Promise<Record<string, unknown>> {
    return this.requestJson("GET", `${this.rpcUrl}/block?height=${height}`);
  }

  async getTx(txHash: string): Promise<TransactionReceipt> {
    return this.readTx(txHash);
  }

  private async readTx(txHash: string, timeoutMs?: number): Promise<TransactionReceipt> {
    const data = await this.readRpc("/tx?hash=0x" + txHash, timeoutMs);
    const { hash, height, tx_result } = rpcFields(data.result);
    if (typeof hash !== "string" || hash.toUpperCase() !== txHash.toUpperCase() ||
        !isCommittedHeight(height) || !isResultCode(rpcFields(tx_result).code)) {
      throw new RpcError("Invalid indexed transaction receipt", { txHash, response: data });
    }
    return this.normalizeTxLookup(data);
  }

  private async readRpc(path: string, timeoutMs?: number): Promise<Record<string, unknown>> {
    const data = await this.requestJson("GET", this.rpcUrl + path, { rpcErrorAnswers: true, timeoutMs });
    if ("error" in data) {
      const message = readErrorMessage(asRecord(data.error));
      if (/^tx \([0-9A-Fa-f]+\) not found$/.test(message)) {
        throw new TxNotFoundError(message, { cause: data.error });
      }
      throw new RpcError(message, data.error);
    }
    return data;
  }

  async getNonce(address: string): Promise<number | bigint> {
    const data = await this.abciQuery(`/get_next_nonce/${address}`);
    const value = asRecord(asRecord(data.result).response).value;
    if (value == null || value === EMPTY_ABCI_VALUE) {
      return 0;
    }
    let text = "";
    try {
      text = base64ToUtf8(String(value));
    } catch {
      // Refused below with the other malformed answers.
    }
    if (!/^(?:0|[1-9]\d*)$/.test(text)) {
      throw new AbciError("Malformed nonce response", { path: `/get_next_nonce/${address}` });
    }
    return parseXianNumber(text);
  }

  async getState(contract: string, variable: string, keys: string[] = []): Promise<unknown> {
    const suffix = keys.length > 0 ? `:${keys.join(":")}` : "";
    return this.getStateKey(`${contract}.${variable}${suffix}`);
  }

  async getStateKey(key: string): Promise<unknown> {
    if (key.startsWith("_accounts.")) {
      const data = await this.abciQuery(`/get/${key}`);
      const value = asRecord(asRecord(data.result).response).value;
      if (value === EMPTY_ABCI_VALUE) return null;
      if (typeof value !== "string" || !value) throw new AbciError("missing account registry response");
      const text = base64ToUtf8(value);
      if (text === "True") return true; // an entry of `_accounts.legacy`, the list of old addresses
      const decoded = decodeRuntime(text, this.vmProfile);
      if (decoded === null) throw new AbciError("invalid account registry response");
      return decoded;
    }
    return this.abciValue(`/get/${key}`);
  }

  /**
   * The balance of a token; an account without an entry has zero. Throws
   * `TokenNotFoundError` when the contract does not exist or keeps no balances,
   * and the error of the failed read when the balance is unknown.
   */
  async getBalance(address: string, options?: { contract?: string }): Promise<unknown> {
    const contract = options?.contract ?? "currency";
    // A simulated sender sees its native balance after the fee reservation.
    if (contract === "currency") {
      const balance = await this.getState(contract, "balances", [address]);
      return balance === null ? 0 : balance;
    }
    try {
      const balance = await this.call({
        sender: address,
        contract,
        function: "balance_of",
        kwargs: { address }
      });
      if (balance == null) return 0;
      return this.vmProfile === "xian_vm_v2" ? balance : normalizeMaybeNumber(balance);
    } catch (cause) {
      const balance = await this.getState(contract, "balances", [address]);
      if (balance !== null) return balance;
      await this.requireStoredBalances(contract, address, cause);
      return 0;
    }
  }

  /**
   * An absent entry is zero only for a token that has no `balance_of`. With
   * `balance_of` the failed read (`cause`) is the reason, for example a busy node.
   */
  private async requireStoredBalances(contract: string, address: string, cause: unknown): Promise<void> {
    const methods = await this.getContractMethods(contract);
    if (methods.some((method) => method.name === "balance_of")) throw cause;
    const { hashes } = await this.getContractVars(contract);
    if (!hashes.includes("balances")) {
      throw new TokenNotFoundError(`'${contract}' has no balance for ${address}. Is it the name of a token?`);
    }
  }

  async getTokenMetadata(contract: string): Promise<{
    contract: string;
    name: string | null;
    symbol: string | null;
    logoUrl: string | null;
    logoSvg: string | null;
  }> {
    const [name, symbol, logoUrl] = await Promise.all([
      this.getState(contract, "metadata", ["token_name"]),
      this.getState(contract, "metadata", ["token_symbol"]),
      this.getState(contract, "metadata", ["token_logo_url"])
    ]);
    const rawLogoUrl = normalizeMaybeString(logoUrl);
    const normalizedLogoUrl = rawLogoUrl?.trim() ? rawLogoUrl.trim() : null;
    let logoSvg: string | null = null;
    if (!normalizedLogoUrl) {
      const rawLogoSvg = normalizeMaybeString(
        await this.getState(contract, "metadata", ["token_logo_svg"]).catch(() => null)
      );
      logoSvg = rawLogoSvg?.trim() ? rawLogoSvg.trim() : null;
    }

    return {
      contract,
      name: normalizeMaybeString(name),
      symbol: normalizeMaybeString(symbol),
      logoUrl: normalizedLogoUrl,
      logoSvg
    };
  }

  async getTokenBalances(
    address: string,
    options?: GetTokenBalancesOptions
  ): Promise<XianTokenBalancesResult> {
    const limit = pageLimit(options);
    const offset = pageOffset(options);
    const includeZero = options?.includeZero === true;
    let path = `/token_balances/${address}/limit=${limit}/offset=${offset}`;
    // A complete option suffix keeps account segments such as /include_zero=true literal.
    if (includeZero || address.includes("/")) {
      path += `/include_zero=${includeZero}`;
    }

    const data = await this.abciQuery(path);
    const value = this.decodeAbciValue(asRecord(asRecord(data.result).response).value);
    const payload = asRecord(value);
    const items = normalizeTokenBalances(payload.items);

    return {
      available: payload.available !== false,
      address: String(payload.address ?? address),
      items,
      total: Number(payload.total ?? items.length),
      limit: Number(payload.limit ?? limit),
      offset: Number(payload.offset ?? offset)
    };
  }

  async getChiRate(): Promise<number | bigint | null> {
    const value = await this.getState("chi_cost", "S", ["value"]);
    if (value == null) {
      return null;
    }
    if (typeof value === "number" || typeof value === "bigint") {
      return value;
    }
    return parseXianNumber(String(value));
  }

  /** Read public-call fees before simulation or when an older node omits them. */
  async getFeePolicy(): Promise<XianFeePolicy> {
    // A block can commit between the two reads. Never combine different heights.
    for (let attempt = 0; attempt < 2; attempt++) {
      const [policy, rate] = await Promise.all([
        this.abciQuery("/get/__fee_policy"),
        this.abciQuery("/get/chi_cost.S:value")
      ]);
      const terms = committedFeePolicy(policy, rate);
      if (terms) return terms;
    }
    throw new AbciError("Could not read the fee policy and rate at one height");
  }

  async getContractSource(contract: string): Promise<string | null> {
    return this.queryText(`/contract_source/${contract}`);
  }

  async getContractIr(contract: string): Promise<string | null> {
    return this.queryText(`/contract_ir/${contract}`);
  }

  private async queryText(path: string): Promise<string | null> {
    const data = await this.abciQuery(path);
    const value = asRecord(asRecord(data.result).response).value;
    if (value == null || value === EMPTY_ABCI_VALUE) {
      return null;
    }
    return base64ToUtf8(String(value));
  }

  async getContractMethods(
    contract: string
  ): Promise<{ name: string; arguments: { name: string; type: string }[] }[]> {
    const data = await this.abciQuery(`/contract_methods/${contract}`);
    const value = asRecord(asRecord(data.result).response).value;
    if (value == null || value === EMPTY_ABCI_VALUE) {
      return [];
    }
    const decoded = JSON.parse(base64ToUtf8(String(value)));
    const raw: unknown[] = Array.isArray(decoded)
      ? decoded
      : decoded != null &&
          typeof decoded === "object" &&
          Array.isArray((decoded as Record<string, unknown>).methods)
        ? (decoded as Record<string, unknown>).methods as unknown[]
        : [];
    return raw
      .filter(
        (v): v is { name: string; arguments?: unknown[] } =>
          v != null && typeof v === "object" && typeof (v as Record<string, unknown>).name === "string"
      )
      .map((m) => ({
        name: m.name,
        arguments: Array.isArray(m.arguments)
          ? m.arguments
              .filter(
                (a: unknown): a is { name: string; type: string } =>
                  a != null &&
                  typeof a === "object" &&
                  typeof (a as Record<string, unknown>).name === "string" &&
                  typeof (a as Record<string, unknown>).type === "string"
              )
              .map((a) => ({ name: a.name, type: a.type }))
          : []
      }));
  }

  async getContractVars(contract: string): Promise<XianContractVars> {
    const value = await this.abciValue<unknown>(`/contract_vars/${contract}`);
    if (Array.isArray(value)) {
      return {
        variables: value.filter((item): item is string => typeof item === "string"),
        hashes: []
      };
    }
    if (value != null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      return {
        variables: Array.isArray(record.variables)
          ? record.variables.filter((item): item is string => typeof item === "string")
          : [],
        hashes: Array.isArray(record.hashes)
          ? record.hashes.filter((item): item is string => typeof item === "string")
          : []
      };
    }
    return { variables: [], hashes: [] };
  }

  async getPerfStatus(): Promise<Record<string, unknown> | null> {
    return this.abciValue<Record<string, unknown>>("/perf_status");
  }

  async getBdsStatus(): Promise<Record<string, unknown> | null> {
    return this.abciValue<Record<string, unknown>>("/bds_status");
  }

  async listIndexedBlocks(options?: XianPageOptions): Promise<XianIndexedBlock[]> {
    const limit = pageLimit(options);
    const offset = pageOffset(options);
    const value = await this.abciValue<unknown>(`/blocks/limit=${limit}/offset=${offset}`);
    return Array.isArray(value)
      ? value
          .filter((item): item is Record<string, unknown> => item != null && typeof item === "object")
          .map((item) => normalizeIndexedBlock(item))
      : [];
  }

  async getIndexedBlock(height: number | string): Promise<XianIndexedBlock | null> {
    const value = await this.abciValue<unknown>(`/block/${height}`);
    return value != null && typeof value === "object"
      ? normalizeIndexedBlock(value as Record<string, unknown>)
      : null;
  }

  async getIndexedTx(txHash: string): Promise<XianIndexedTransaction | null> {
    const value = await this.abciValue<unknown>(`/tx/${txHash}`);
    return value != null && typeof value === "object"
      ? normalizeIndexedTransaction(value as Record<string, unknown>, this.vmProfile)
      : null;
  }

  async listTxsForBlock(
    blockRef: number | string
  ): Promise<XianIndexedTransaction[]> {
    return this.listIndexedTransactions(`/txs_for_block/${blockRef}`);
  }

  async listTxsBySender(
    sender: string,
    options?: XianPageOptions
  ): Promise<XianIndexedTransaction[]> {
    const limit = pageLimit(options);
    const offset = pageOffset(options);
    return this.listIndexedTransactions(
      `/txs_by_sender/${sender}/limit=${limit}/offset=${offset}`
    );
  }

  async listTxsByContract(
    contract: string,
    options?: XianPageOptions
  ): Promise<XianIndexedTransaction[]> {
    const limit = pageLimit(options);
    const offset = pageOffset(options);
    return this.listIndexedTransactions(
      `/txs_by_contract/${contract}/limit=${limit}/offset=${offset}`
    );
  }

  private async listIndexedTransactions(path: string): Promise<XianIndexedTransaction[]> {
    const value = await this.abciValue<unknown>(path);
    return Array.isArray(value)
      ? value
          .filter((item): item is Record<string, unknown> => item != null && typeof item === "object")
          .map((item) => normalizeIndexedTransaction(item, this.vmProfile))
      : [];
  }

  async getEventsForTx(txHash: string): Promise<XianIndexedEvent[]> {
    return normalizeIndexedEvents(await this.abciValue<unknown>(`/events_for_tx/${txHash}`), this.vmProfile);
  }

  async listEvents(
    contract: string,
    event: string,
    options?: XianEventListOptions
  ): Promise<XianIndexedEvent[]> {
    const limit = pageLimit(options);
    const offset = pageOffset(options);
    const afterId = eventCursor(options?.afterId);
    const cursor = afterId == null ? `offset=${offset}` : `after_id=${afterId}`;
    const rows = await this.abciValue<unknown>(`/events/${contract}/${event}/${cursor}/limit=${limit}`);
    if (afterId === null) return normalizeIndexedEvents(rows, this.vmProfile);
    if (!Array.isArray(rows)) throw new AbciError("The node returned no event list.", rows);
    return eventPageItems(rows, this.vmProfile, afterId);
  }

  /**
   * Scans one page of an event's history, the oldest first, and returns the
   * events whose indexed fields have exactly these texts. Go on with
   * `scannedId` as `afterId` while `full` is true, even after an empty page.
   */
  async getEventPage(
    contract: string,
    event: string,
    filters: Record<string, string>,
    options: Pick<XianEventListOptions, "limit" | "afterId"> = {}
  ): Promise<XianEventPage> {
    const selector = bytesToHex(utf8ToBytes(JSON.stringify([contract, event, filters])));
    const afterId = eventCursor(options.afterId) ?? 0;
    const page = asRecord(await this.abciValue<unknown>(
      `/event_page/${selector}/limit=${pageLimit(options)}/after_id=${afterId}`
    ));
    const { items, scanned_id: scannedId, full } = page;
    if (
      !Array.isArray(items) || typeof scannedId !== "number" ||
      !Number.isSafeInteger(scannedId) || typeof full !== "boolean"
    ) {
      throw new AbciError("The node returned no event page.", page);
    }
    if (scannedId < afterId || (full && scannedId === afterId)) {
      throw new AbciError("Event page cursor did not advance.", page);
    }
    return { items: eventPageItems(items, this.vmProfile, afterId, scannedId), scannedId, full };
  }

  async getRecentEvents(options?: XianPageOptions): Promise<XianRecentEventsResult> {
    const limit = pageLimit(options);
    const offset = pageOffset(options);
    const value = await this.abciValue<unknown>(`/recent_events/limit=${limit}/offset=${offset}`);
    if (Array.isArray(value)) {
      return {
        available: true,
        items: normalizeIndexedEvents(value, this.vmProfile),
        limit,
        offset
      };
    }
    const payload = value != null && typeof value === "object"
      ? value as Record<string, unknown>
      : {};
    return {
      available: value != null && payload.available !== false,
      items: normalizeIndexedEvents(payload.items, this.vmProfile),
      limit: Number(payload.limit ?? limit),
      offset: Number(payload.offset ?? offset)
    };
  }

  async listDexCandles(
    marketId: number | string,
    options?: XianDexCandleOptions
  ): Promise<XianDexCandle[]> {
    return (await this.getDexCandlePage(marketId, options)).items;
  }

  async getDexCandlePage(
    marketId: number | string,
    options?: XianDexCandleOptions
  ): Promise<XianDexCandlePage> {
    if ((options?.offset ?? 0) !== 0) {
      throw new RangeError("Candle queries accept only offset=0. Pass nextBefore as end instead.");
    }
    const limit = pageLimit(options);
    const interval = options?.interval ?? "1m";
    let path = `/dex_candles/${marketId}/interval=${interval}/limit=${limit}`;
    if (options?.source) {
      path += `/source=${options.source}`;
    }
    if (options?.contract) {
      path += `/contract=${options.contract}`;
    }
    const start = timestampPathParam(options?.start);
    const end = timestampPathParam(options?.end);
    if (start !== null) {
      path += `/start=${start}`;
    }
    if (end !== null) {
      path += `/end=${end}`;
    }
    const value = await this.abciValue<unknown>(path);
    const metadata = value != null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
    return {
      items: normalizeDexCandles(value),
      indexedHeight: normalizeMaybeXianNumber(metadata.indexed_height),
      nextBefore: normalizeMaybeString(metadata.next_before)
    };
  }

  async getStateHistory(
    key: string,
    options?: XianPageOptions
  ): Promise<Record<string, unknown>[]> {
    const limit = pageLimit(options);
    const offset = pageOffset(options);
    const value = await this.abciValue<unknown>(
      `/state_history/${key}/limit=${limit}/offset=${offset}`
    );
    return Array.isArray(value)
      ? value.filter((item): item is Record<string, unknown> => item != null && typeof item === "object")
      : [];
  }

  async simulate(request: SimulateRequest): Promise<Record<string, unknown>> {
    requireSafeSimulation(request);
    const payload = sortKeysDeep({
      contract: request.contract,
      function: request.function,
      kwargs: request.kwargs,
      sender: request.sender,
      ...(request.nonce == null ? {} : { nonce: request.nonce })
    });
    const encoded = bytesToHex(utf8ToBytes(encodeRuntime(payload, this.vmProfile)));
    for (const delay of FULL_NODE_DELAYS_MS) {
      const simulation = await this.requestSimulation(encoded);
      if (simulation.status !== 1 || simulation.result !== FULL_NODE_ANSWER) return simulation;
      await sleep(delay);
    }
    return this.requestSimulation(encoded);
  }

  private async requestSimulation(encoded: string): Promise<Record<string, unknown>> {
    const data = await this.abciQuery(`/simulate_tx/${encoded}`);
    // abciQuery has already refused a nonzero response code.
    const response = asRecord(asRecord(data.result).response);
    const rawValue = response.value;
    const decoded = rawValue == null ? null : decodeRuntime<Record<string, unknown>>(base64ToUtf8(String(rawValue)), this.vmProfile);
    if (decoded == null) {
      throw new SimulationError("simulation response did not decode to JSON", response);
    }
    return decoded;
  }

  async call(request: SimulateRequest): Promise<unknown> {
    return requireExecuted(await this.simulate(request)).result;
  }

  async estimateChi(request: SimulateRequest): Promise<EstimateChiResult> {
    const simulation = await this.simulate(request);
    return { estimated: coerceChiEstimate(simulation.chi_used), simulation };
  }

  async buildTx(request: BuildTxRequest): Promise<XianUnsignedTransaction> {
    let chiSupplied = request.chiSupplied ?? request.chi;
    if (chiSupplied == null) requireSafeSimulation(request);
    const chainId = request.chainId ?? (await this.getChainId());
    const nonce = request.nonce ?? (await this.getNonce(request.sender));

    if (chiSupplied == null) {
      // Exactly the simulated chi of the signed envelope, for a call whose
      // simulation succeeds: a failed one would fail on chain and pay its fee.
      const estimate = await this.estimateChi({
        sender: request.sender,
        contract: request.contract,
        function: request.function,
        kwargs: request.kwargs,
        nonce
      });
      requireExecuted(estimate.simulation);
      const policy = feePolicyFromSimulation(estimate.simulation);
      chiSupplied = chiToSupply(estimate.estimated, policy?.maxTxChi, request);
    }

    const payload = {
      chain_id: chainId,
      contract: request.contract,
      function: request.function,
      kwargs: request.kwargs,
      nonce,
      sender: request.sender,
      chi_supplied: chiSupplied
    } satisfies XianTxPayload;

    validatePayload(payload, this.vmProfile);
    if (this.vmProfile === "xian_vm_v2") encodeRuntime(payload, this.vmProfile);
    return { payload: sortKeysDeep(payload) };
  }

  async signTx(tx: XianUnsignedTransaction, signer: XianSigner): Promise<XianSignedTransaction> {
    validatePayload(tx.payload, this.vmProfile);
    const message = canonicalizeRuntime(tx.payload, this.vmProfile);
    const payload = sortKeysDeep(tx.payload);

    if (payload.contract === "_accounts") throw new TransactionError("use the verified account transition workflow");
    await checkSignerAddress(signer, payload.sender);
    if (signer.forNetwork) {
      signer = await signer.forNetwork(payload.chain_id, this) ?? signer;
      await checkSignerAddress(signer, payload.sender);
    }
    if (signer.signTransaction) {
      return checkedSignedTransaction(await signer.signTransaction({ payload }), message, this.vmProfile);
    }
    const signature = await signer.signMessage(message);
    if (!isValidEd25519Signature(signature)) {
      throw new TransactionError("signer returned an invalid Ed25519 signature");
    }

    return sortKeysDeep({
      metadata: { signature },
      payload
    }) as XianSignedTransaction;
  }

  async broadcastTx(
    tx: XianSignedTransaction,
    options?: BroadcastTxOptions
  ): Promise<TransactionSubmission> {
    validatePayload(tx.payload, this.vmProfile);
    const mode = options?.mode ?? "checktx";
    if (!["async", "checktx", "commit"].includes(mode)) {
      throw new TransactionError("mode must be one of: async, checktx, commit");
    }

    validateReceiptTiming(options, TransactionError);
    const submission = prepareSubmission(tx, this.vmProfile);
    const { nonce, chi_supplied: chiSupplied } = tx.payload;
    const identity = { nonce, chiSupplied, txHash: submission.prepared.txHash };
    try {
      return await this.submitPrepared(identity, mode, submission, options);
    } catch (error) {
      // The network may have the transaction, whatever failed since the broadcast.
      if (error instanceof XianClientError) {
        Object.assign(error, { txHash: identity.txHash, nonce });
      }
      throw error;
    }
  }

  // Isolate all nested receipt, duplicate and block lookups without changing concurrent public RPC.
  private privateFeeClient(): XianClient {
    const fetchFn = this.fetchFn;
    return new XianClient({
      rpcUrl: this.rpcUrl,
      vmProfile: this.vmProfile,
      requestTimeoutMs: this.requestTimeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      fetchFn: (url, init) => fetchFn(url, { ...init, ...PRIVATE_RPC }),
    });
  }

  /** Reconcile a saved private payment hash using the same transport policy as submission. */
  async waitForPrivateFee(txHash: string, options?: WaitForTxOptions): Promise<TransactionReceipt> {
    if (typeof txHash !== "string" || !/^[0-9a-f]{64}$/i.test(txHash)) {
      throw new TransactionError("Invalid private fee hash");
    }
    return this.privateFeeClient().waitForTx(txHash, options);
  }

  /** Broadcast one fully authorized private fee frame. No sender, account lookup or fallback. */
  async broadcastPrivateFee(
    frame: Uint8Array,
    expectedHash: string,
    options?: BroadcastTxOptions
  ): Promise<TransactionSubmission> {
    const raw = new Uint8Array(frame);
    const chiSupplied = privateFeeBudget(raw);
    const txHash = hashSubmittedTransaction(raw);
    if (this.vmProfile !== "xian_vm_v2" || !chiSupplied || txHash !== expectedHash)
      throw new TransactionError("Invalid or changed private fee frame");
    const mode = options?.mode ?? "checktx";
    if (!["async", "checktx", "commit"].includes(mode)) throw new TransactionError("Invalid broadcast mode");
    validateReceiptTiming(options, TransactionError);
    const identity = { nonce: 0, chiSupplied, txHash };
    try {
      return await this.privateFeeClient().submitPrepared(
        identity, mode, { prepared: { txHash, rpcBase64: b64(raw) }, binaryBody: raw }, options
      );
    } catch (error) {
      if (error instanceof XianClientError) Object.assign(error, {txHash});
      throw error;
    }
  }

  private async submitPrepared(
    identity: Parameters<typeof parseBroadcastResponse>[2],
    mode: BroadcastMode,
    { prepared, binaryBody }: {prepared: Pick<PreparedTransaction, "rpcBase64" | "txHash">; binaryBody?: Uint8Array<ArrayBuffer> | undefined},
    options?: BroadcastTxOptions
  ): Promise<TransactionSubmission> {
    let data: Record<string, unknown>;
    let submission: TransactionSubmission;
    try {
      data = await this.postTransaction(BROADCAST_ENDPOINTS[mode], prepared.rpcBase64, binaryBody);
      submission = parseBroadcastResponse(mode, data, identity);
    } catch (error) {
      if (!(error instanceof TransportError) || !options?.waitForTx) throw error;
      const receipt = await this.waitForTx(prepared.txHash, options).catch(() => { throw error; });
      return executedSubmission({ ...identity, mode, response: {} }, receipt);
    }
    if (submission.submitted) submission.txHash ??= prepared.txHash;
    if (mode === "commit" && submission.finalized) {
      const receipt = this.normalizeTxLookup(data, prepared.rpcBase64);
      receipt.txHash = submission.txHash;
      submission.receipt = receipt;
      submission.message = receipt.message;
      return submission;
    }
    if (!submission.submitted) return submission;
    if (submission.admission === "rejected") return this.rejectedOrExecuted(submission, prepared.txHash);
    if (mode === "commit" && duplicateTxMessage(data) === undefined) return submission;
    return this.finalizeBroadcast(submission, options);
  }

  private postTransaction(
    endpoint: string, rpcBase64: string, binaryBody?: Uint8Array<ArrayBuffer>
  ): Promise<Record<string, unknown>> {
    const body = binaryBody ?? JSON.stringify({
      jsonrpc: "2.0", id: 1, method: endpoint, params: { tx: rpcBase64 }
    });
    return this.requestJson("POST", `${this.rpcUrl}/${binaryBody ? endpoint : ""}`, { rpcErrorAnswers: true, body });
  }

  /** Bytes that ran before are refused because their own nonce is used. */
  private async rejectedOrExecuted(rejected: TransactionSubmission, txHash: string): Promise<TransactionSubmission> {
    const receipt = await this.readTx(txHash).catch(() => undefined);
    return receipt ? executedSubmission(rejected, receipt) : rejected;
  }

  private async finalizeBroadcast(
    submission: TransactionSubmission,
    options?: BroadcastTxOptions
  ): Promise<TransactionSubmission> {
    if (options?.waitForTx && submission.txHash) {
      submission.receipt = await this.waitForTx(submission.txHash, options);
      submission.finalized = true;
    }
    return submission;
  }

  async waitForTx(txHash: string, options?: WaitForTxOptions): Promise<TransactionReceipt> {
    validateReceiptTiming(options, TransactionError);
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    const budget = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new TxTimeoutError("transaction lookup deadline expired");
      return this.requestTimeoutMs > 0 ? Math.min(this.requestTimeoutMs, remaining) : remaining;
    };
    const blocks = new BlockReceiptLookup((path) => this.readRpc(path, budget()), txHash.toUpperCase());
    let lastError: unknown;

    while (Date.now() < deadline) {
      try {
        return await this.readTxWithFallback(txHash, budget(), blocks);
      } catch (error) {
        lastError = error;
      }
      await sleep(Math.max(0, Math.min(pollIntervalMs, deadline - Date.now())));
    }

    throw new TxTimeoutError(`timed out waiting for transaction ${txHash}`, {
      cause: lastError
    });
  }

  private async readTxWithFallback(
    hash: string, timeoutMs: number, blocks: BlockReceiptLookup
  ): Promise<TransactionReceipt> {
    try {
      return await this.readTx(hash, timeoutMs);
    } catch (error) {
      if (!(error instanceof RpcError || error instanceof TxNotFoundError)) throw error;
      const result = await blocks.find();
      if (result === undefined) throw error;
      return this.normalizeTxLookup(result);
    }
  }

  async sendTx(
    request: BuildTxRequest & {
      signer: XianSigner;
      /** Persist submission identity before any broadcast; errors abort submission. */
      onPreparedTransaction?: (prepared: PreparedTransaction) => Promise<void>;
      mode?: BroadcastMode;
      waitForTx?: boolean;
      timeoutMs?: number;
      pollIntervalMs?: number;
    }
  ): Promise<TransactionSubmission> {
    if (request.mode != null && !["async", "checktx", "commit"].includes(request.mode)) {
      throw new TransactionError("mode must be one of: async, checktx, commit");
    }
    validateReceiptTiming(request, TransactionError);
    const broadcastOptions = {
      mode: request.mode,
      waitForTx: request.waitForTx,
      timeoutMs: request.timeoutMs,
      pollIntervalMs: request.pollIntervalMs
    };

    if (request.nonce != null) {
      const tx = await this.buildTx(request);
      const signedTx = await this.signTx(tx, request.signer);
      await request.onPreparedTransaction?.(prepareTransaction(signedTx, this.vmProfile));
      return this.broadcastTx(signedTx, broadcastOptions);
    }

    const chainId = request.chainId ?? (await this.getChainId());
    const scope = { chainId, sender: request.sender };
    return this.nonceReservations.send(scope, {
      readNetworkNonce: () => this.getNonce(request.sender),
      prepare: async (reservation) => {
        const tx = await this.buildTx({
          ...request,
          chainId,
          nonce: reservation.nonce
        });
        const signedTx = await this.signTx(tx, request.signer);
        await request.onPreparedTransaction?.(prepareTransaction(signedTx, this.vmProfile));
        return signedTx;
      },
      broadcast: (signedTx) => this.broadcastTx(signedTx, broadcastOptions)
    });
  }

  /**
   * Clear local automatic-nonce state after the caller has independently
   * reconciled an ambiguous broadcast outcome with the network.
   */
  async resetNonceReservation(sender: string, chainId?: string): Promise<void> {
    await this.nonceReservations.reset({
      sender,
      chainId: chainId ?? (await this.getChainId())
    });
  }

  async submitContract(
    request: SubmitContractOptions
  ): Promise<TransactionSubmission> {
    if (typeof request.signer.getAddress !== "function") {
      throw new TransactionError("signer.getAddress() is required for contract submission");
    }
    if (typeof request.source !== "string" || request.source.length === 0) {
      throw new TransactionError("source must be a non-empty string");
    }

    const kwargs: Record<string, unknown> = {
      name: request.name,
      code: request.source
    };
    if (request.args && Object.keys(request.args).length > 0) {
      kwargs.constructor_args = request.args;
    }

    const sender = await request.signer.getAddress();
    return this.sendTx({
      sender,
      contract: "submission",
      function: "submit_contract",
      kwargs,
      signer: request.signer,
      mode: request.mode,
      waitForTx: request.waitForTx,
      timeoutMs: request.timeoutMs,
      pollIntervalMs: request.pollIntervalMs,
      chi: request.chi,
      nonce: request.nonce,
      chainId: request.chainId
    });
  }

  async deployContract(
    request: DeployContractOptions
  ): Promise<TransactionSubmission> {
    return this.submitContract(request);
  }

  contract(name: string): ContractClient {
    return new ContractClient(this, name);
  }

  token(name: string = "currency"): TokenClient {
    return new TokenClient(this, name);
  }
}

export class ContractClient {
  constructor(private readonly client: XianClient, private readonly contractName: string) {}

  async call(functionName: string, kwargs: Record<string, unknown>, sender = "0".repeat(64)): Promise<unknown> {
    return this.client.call({
      sender,
      contract: this.contractName,
      function: functionName,
      kwargs
    });
  }

  async send(
    functionName: string,
    kwargs: Record<string, unknown>,
    options: ContractSendOptions & { signer: XianSigner }
  ): Promise<TransactionSubmission> {
    if (typeof options.signer.getAddress !== "function") {
      throw new TransactionError("signer.getAddress() is required for contract sends");
    }
    const sender = await options.signer.getAddress();
    return this.client.sendTx({
      sender,
      contract: this.contractName,
      function: functionName,
      kwargs,
      signer: options.signer,
      mode: options.mode,
      waitForTx: options.waitForTx,
      timeoutMs: options.timeoutMs,
      pollIntervalMs: options.pollIntervalMs,
      chi: options.chi,
      nonce: options.nonce,
      chainId: options.chainId
    });
  }
}

export class TokenClient {
  constructor(private readonly client: XianClient, private readonly tokenName: string) {}

  balanceOf(address: string): Promise<unknown> {
    return this.client.getBalance(address, { contract: this.tokenName });
  }

  metadata(): Promise<{
    contract: string;
    name: string | null;
    symbol: string | null;
    logoUrl: string | null;
    logoSvg: string | null;
  }> {
    return this.client.getTokenMetadata(this.tokenName);
  }

  async allowance(owner: string, spender: string): Promise<unknown> {
    return (await this.client.getState(this.tokenName, "approvals", [owner, spender])) ?? 0;
  }

  async transfer(options: TokenTransferOptions): Promise<TransactionSubmission> {
    await this.requireRecipient(options.to);
    return this.sendAmount("transfer", options.to, options);
  }

  async approve(options: TokenApproveOptions): Promise<TransactionSubmission> {
    return this.sendAmount("approve", options.spender, options);
  }

  /** A token contract accepts any text. What it sends elsewhere is lost. */
  private async requireRecipient(to: string): Promise<void> {
    if (/^[0-9a-f]{64}$/.test(to)) return;
    if (/^[a-z][a-z0-9_]*$/.test(to) && await this.client.getContractSource(to) !== null) return;
    throw new TransactionError(
      `invalid recipient ${JSON.stringify(to)}: expected 64 lowercase hex characters or the name of a deployed contract`
    );
  }

  private async sendAmount(
    functionName: "transfer" | "approve",
    to: string,
    options: Omit<TokenTransferOptions, "to">
  ): Promise<TransactionSubmission> {
    if (typeof options.signer.getAddress !== "function") {
      throw new TransactionError(`signer.getAddress() is required for token ${functionName}`);
    }
    const sender = await options.signer.getAddress();
    return this.client.sendTx({
      sender,
      contract: this.tokenName,
      function: functionName,
      kwargs: {
        to,
        amount: this.client.vmProfile === "xian_vm_v2" && typeof options.amount === "string"
          ? fixed(options.amount) : options.amount
      },
      signer: options.signer,
      mode: options.mode,
      waitForTx: options.waitForTx,
      timeoutMs: options.timeoutMs,
      pollIntervalMs: options.pollIntervalMs,
      chi: options.chi,
      nonce: options.nonce,
      chainId: options.chainId
    });
  }
}
