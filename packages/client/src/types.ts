import type { XianVmProfile } from "./numeric.js";
import type {
  BroadcastMode,
  TransactionAdmission,
  TransactionReceipt,
  XianNumber,
  XianSignedTransaction,
  XianSigner,
  XianTxPayload,
  XianUnsignedTransaction
} from "@xian-tech/types";

export type {
  BroadcastMode,
  TransactionAdmission,
  TransactionReceipt,
  XianAccountKeys,
  XianAccountNetwork,
  XianAccountRecord,
  XianNumber,
  XianSignedTransaction,
  XianSigner,
  XianTxPayload,
  XianUnsignedTransaction
} from "@xian-tech/types";

export interface XianClientOptions {
  rpcUrl: string;
  /** Defaults to xian_vm_v2. Select xian_vm_v1 for archived V1 fixtures. */
  vmProfile?: XianVmProfile;
  dashboardUrl?: string;
  chainId?: string;
  fetchFn?: typeof fetch;
  webSocketFactory?: XianWebSocketFactory;
  /**
   * Default timeout, in milliseconds, applied to each HTTP request the
   * client makes. Callers can override or disable per-call via options.
   * Defaults to 30_000 ms. Set to 0 or a negative value to disable.
   */
  requestTimeoutMs?: number;
  /**
   * Largest RPC response body, in bytes, the client reads before refusing it
   * with `ResponseTooLargeError`. Defaults to `MAX_RESPONSE_BYTES` (32 MiB).
   */
  maxResponseBytes?: number;
}

export interface BuildTxRequest {
  sender: string;
  contract: string;
  function: string;
  kwargs: Record<string, unknown>;
  chainId?: string;
  nonce?: XianNumber;
  chi?: XianNumber;
  chiSupplied?: XianNumber;
}

export interface ContractDeploymentArtifacts {
  format: string;
  module_name?: string;
  vm_profile?: string;
  source?: string;
  vm_ir_json?: string;
  hashes?: Record<string, string>;
  [key: string]: unknown;
}

export interface SubmitContractOptions {
  name: string;
  source: string;
  signer: XianSigner;
  args?: Record<string, unknown>;
  mode?: BroadcastMode;
  waitForTx?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  chi?: XianNumber;
  nonce?: XianNumber;
  chainId?: string;
}

export interface XianContractCompiler {
  compileContractArtifact?: (
    moduleName: string,
    source: string,
    options?: { vmProfile?: string }
  ) => ContractDeploymentArtifacts | Promise<ContractDeploymentArtifacts>;
  compileContractArtifactJson?: (
    moduleName: string,
    source: string,
    optionsJson?: string
  ) => string | Promise<string>;
}

export type DeployContractOptions = SubmitContractOptions;

export interface SimulateRequest {
  sender: string;
  contract: string;
  function: string;
  kwargs: Record<string, unknown>;
  /**
   * The nonce the transaction will be signed with: its digits are bytes the
   * transaction pays for. Without it the node sizes the envelope with the
   * sender's committed next nonce, which ignores pending transactions.
   */
  nonce?: XianNumber;
}

export interface XianAbciQueryOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface XianContractVars {
  variables: string[];
  hashes: string[];
}

export interface XianTokenMetadata {
  contract: string;
  name: string | null;
  symbol: string | null;
  logoUrl: string | null;
  logoSvg: string | null;
}

export interface GetTokenBalancesOptions {
  limit?: number;
  offset?: number;
  includeZero?: boolean;
}

export interface XianTokenBalance {
  contract: string;
  balance: string | null;
  name: string | null;
  symbol: string | null;
  logoUrl: string | null;
  lastTxHash: string | null;
  lastBlockHeight: XianNumber | null;
  updatedAt: string | null;
}

export interface XianTokenBalancesResult {
  available: boolean;
  address: string;
  items: XianTokenBalance[];
  total: number;
  limit: number;
  offset: number;
}

export interface XianPageOptions {
  limit?: number;
  offset?: number;
}

export interface XianEventListOptions extends XianPageOptions {
  afterId?: number;
}

export interface XianDexCandleOptions extends XianPageOptions {
  /** Only zero is accepted. Pass the page's nextBefore as end for older candles. */
  offset?: number;
  source?: string;
  contract?: string;
  interval?: number | string;
  start?: Date | number | string;
  end?: Date | number | string;
}

export interface XianIndexedBlock {
  height: XianNumber | null;
  blockHash: string | null;
  appHash: string | null;
  blockTime: string | XianNumber | null;
  blockTimeIso: string | null;
  proposer: string | null;
  txCount: number | null;
  raw: Record<string, unknown>;
}

export interface XianIndexedTransaction {
  txHash: string | null;
  blockHeight: XianNumber | null;
  blockHash: string | null;
  blockTime: string | XianNumber | null;
  txIndex: number | null;
  sender: string | null;
  nonce: XianNumber | null;
  contract: string | null;
  functionName: string | null;
  success: boolean | null;
  statusCode: number | null;
  chiUsed: XianNumber | null;
  result: unknown;
  payload: Record<string, unknown> | null;
  envelope: unknown;
  createdAt: string | null;
  raw: Record<string, unknown>;
}

export interface XianIndexedEvent {
  id: number | null;
  blockHeight: XianNumber | null;
  txHash: string | null;
  txIndex: number | null;
  eventIndex: number | null;
  contract: string | null;
  event: string | null;
  signer: string | null;
  caller: string | null;
  dataIndexed: Record<string, unknown> | null;
  data: Record<string, unknown> | null;
  createdAt: string | null;
  raw: Record<string, unknown>;
}

export interface XianEventPage {
  items: XianIndexedEvent[];
  /** The last event that was looked at, matching or not. */
  scannedId: number;
  /** Whether there may be more events after it. */
  full: boolean;
}

export interface XianRecentEventsResult {
  available: boolean;
  items: XianIndexedEvent[];
  limit: number;
  offset: number;
}

export interface XianDexCandle {
  source: string | null;
  marketId: string | null;
  pairId: number | null;
  bucketStart: string | null;
  bucketEnd: string | null;
  open: string | null;
  high: string | null;
  low: string | null;
  close: string | null;
  volumeToken0: string | null;
  volumeToken1: string | null;
  tradeCount: number | null;
  firstBlockHeight: XianNumber | null;
  lastBlockHeight: XianNumber | null;
  firstEventId: number | null;
  lastEventId: number | null;
  raw: Record<string, unknown>;
}

export interface XianDexCandlePage {
  items: XianDexCandle[];
  indexedHeight: XianNumber | null;
  nextBefore: string | null;
}

export interface BroadcastTxOptions {
  mode?: BroadcastMode;
  waitForTx?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface WaitForTxOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface EstimateChiResult {
  /** Simulated chi_used; `chiToSupply(estimated)` is the chi to supply. */
  estimated: number;
  simulation: Record<string, unknown>;
}

export interface TransactionSubmission {
  submitted: boolean;
  /** Observed CheckTx outcome. A receipt can establish execution independently. */
  admission: TransactionAdmission;
  /** Included in a committed block. Use receipt.success for the execution outcome. */
  finalized: boolean;
  txHash?: string;
  message?: unknown;
  mode: BroadcastMode;
  nonce: XianNumber;
  chiSupplied: XianNumber;
  chiEstimated?: number;
  response: Record<string, unknown>;
  receipt?: TransactionReceipt;
}

export interface ContractSendOptions extends BroadcastTxOptions {
  chi?: XianNumber;
  nonce?: XianNumber;
  chainId?: string;
}

export interface TokenTransferOptions extends ContractSendOptions {
  signer: XianSigner;
  to: string;
  amount: string | number | bigint;
}

export interface TokenApproveOptions extends ContractSendOptions {
  signer: XianSigner;
  spender: string;
  amount: string | number | bigint;
}

export interface XianWebSocketLike {
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type XianWebSocketFactory = (url: string) => XianWebSocketLike;

export interface WatchSubscription {
  unsubscribe(): Promise<void>;
}

export interface XianBlockMessage {
  type: "new_block";
  height?: number | string;
  hash?: string;
  proposer?: string;
  txs?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface XianStateChangeMessage {
  type: "state_change";
  key: string;
  value: unknown;
}

export interface XianStateChangeV2Message {
  type: "state_change_v2";
  key: string;
  /** JSON value as represented in the execution receipt, including numeric wrappers. */
  value: unknown;
}

export interface XianContractEventMessage {
  type: "contract_event";
  contract: string;
  event: string;
  signer?: string;
  caller?: string;
  data?: Record<string, unknown>;
}

export interface XianWatchEventFilter {
  contract: string;
  event?: string;
  /** Exact indexed fields on the same event. Uses RPC /websocket and requires event. */
  filters?: Readonly<Record<string, string | boolean | number | bigint | { __fixed__: string }>>;
}

export interface XianWatchOptions {
  onError?(error: Error): void;
}

export interface XianWatchStateV2Options extends XianWatchOptions {
  match?: "exact" | "prefix";
}
