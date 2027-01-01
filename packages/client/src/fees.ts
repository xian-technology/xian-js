import { base64ToUtf8, decodeRuntime } from "./encoding.js";
import { AbciError, TransactionError } from "./errors.js";
import { rpcFields } from "./rpc-response.js";

/** A positive chi rate exists on both metered networks. Only the mode determines fees. */
export interface XianFeePolicy {
  readonly txFeeMode: "free_metered" | "paid_metered";
  readonly chiRate: bigint;
  readonly maxTxChi: number;
}

const SCALE = 10n ** 30n;
const VM_MAX_CHI = 1_000_000;
const RATE = /^[1-9][0-9]{0,60}$/;

function positiveLimit(value: unknown, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw new AbciError("Invalid network chi limit");
  return value;
}

function readPolicy(mode: unknown, rate: unknown, cap: unknown): XianFeePolicy {
  if (mode !== "free_metered" && mode !== "paid_metered") throw new AbciError("Invalid fee mode");
  if (typeof rate !== "string" || !RATE.test(rate)) throw new AbciError("Invalid chi rate");
  return { txFeeMode: mode, chiRate: BigInt(rate), maxTxChi: positiveLimit(cap, VM_MAX_CHI) };
}

function checkedChi(value: unknown, maximum: number): bigint {
  if (typeof value !== "bigint" && (typeof value !== "number" || !Number.isSafeInteger(value)))
    throw new TransactionError("Invalid chi budget");
  const chi = BigInt(value);
  if (chi < 0n || chi > maximum) throw new TransactionError("Chi outside the network limit");
  return chi;
}

function fee(chi: unknown, policy: XianFeePolicy, roundUp: boolean): string {
  if (typeof policy.chiRate !== "bigint") throw new AbciError("Invalid chi rate");
  readPolicy(policy.txFeeMode, String(policy.chiRate), policy.maxTxChi);
  const units = checkedChi(chi, policy.maxTxChi);
  if (policy.txFeeMode === "free_metered") return "0";
  const rate = policy.chiRate;
  const amount = (units * SCALE + (roundUp ? rate - 1n : 0n)) / rate;
  const fraction = (amount % SCALE).toString().padStart(30, "0").replace(/0+$/, "");
  return String(amount / SCALE) + (fraction ? "." + fraction : "");
}

/** Fee in XIAN for the chi consumed, truncated to 30 decimal places. */
export function executionFee(chi: number | bigint, policy: XianFeePolicy): string {
  return fee(chi, policy, false);
}

/** Minimum XIAN balance for the whole supplied budget, including any chi margin. */
export function feeReservation(chi: number | bigint, policy: XianFeePolicy): string {
  return fee(chi, policy, true);
}

const FEE_FIELDS = ["tx_fee_mode", "chi_rate", "max_tx_chi", "estimated_fee"];

/** Returns null for a skipped or older simulation. Never infer free mode from zero usage. */
export function feePolicyFromSimulation(simulation: unknown): XianFeePolicy | null {
  const fields = rpcFields(simulation);
  if (!FEE_FIELDS.some((key) => Object.hasOwn(fields, key))) return null;
  const policy = readPolicy(fields.tx_fee_mode, fields.chi_rate, fields.max_tx_chi);
  if (fields.estimated_fee !== fee(fields.chi_used, policy, false))
    throw new AbciError("Inconsistent simulation fee");
  return policy;
}

function committedText(reply: unknown, key: string, type: string) {
  const response = rpcFields(rpcFields(rpcFields(reply).result).response);
  if (typeof response.height !== "string" && !Number.isSafeInteger(response.height))
    throw new AbciError("Invalid committed fee height");
  const height = String(response.height);
  if (response.key !== btoa(key) || response.info !== type || !/^[1-9][0-9]*$/.test(height) ||
      typeof response.value !== "string" || (response.code !== undefined && response.code !== 0))
    throw new AbciError("Invalid committed fee data");
  try {
    return { text: base64ToUtf8(response.value), height };
  } catch {
    throw new AbciError("Invalid committed fee data");
  }
}

/** The committed policy is a flat record with three keys and no colons in its values. */
export function committedFeePolicy(policyReply: unknown, rateReply: unknown): XianFeePolicy | null {
  const { text, height } = committedText(policyReply, "__fee_policy", "dict");
  const record = rpcFields(decodeRuntime(text));
  if (Object.keys(record).length !== 3 || text.split(":").length !== 4)
    throw new AbciError("Invalid committed fee policy");
  const block = positiveLimit(record.max_block_chi, 10_000_000);
  const rate = committedText(rateReply, "chi_cost.S:value", "int");
  const policy = readPolicy(record.tx_fee_mode, rate.text, positiveLimit(record.max_tx_chi, block));
  return height === rate.height ? policy : null;
}
