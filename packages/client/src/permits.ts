import { sha3_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { fixed } from "./numeric.js";
import { assertUnicode } from "./runtime-wire.js";

/** XSC-002 permit message version (xian-xips/XSC002_account_permits). */
export const XIAN_PERMIT_MESSAGE_TAG = "xian-permit-v3";

/** The terms of one XSC-002 permit, as `permit(owner, spender, amount, deadline, nonce, signature, context)` takes them. */
export interface PermitTerms {
  chainId: string;
  /** The token contract whose `permit` verifies the proof (`ctx.this`). */
  tokenContract: string;
  owner: string;
  spender: string;
  /** Decimal text, an integer, or a V2 `{ __fixed__ }` value; zero clears the allowance. */
  value: string | bigint | { __fixed__: string };
  /** Canonical UTC `YYYY-MM-DD HH:MM:SS` text, or an instant. */
  deadline: string | Date;
  /** The owner's `permit_nonces` entry on the token. */
  nonce: number | bigint;
  /** Empty for any submitter; otherwise only `spender` may redeem it. */
  context?: string;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
  assertUnicode(value);
  return value;
}

function permitAmount(value: PermitTerms["value"]): string {
  let spelled: unknown = value;
  if (typeof value === "bigint") spelled = String(value);
  else if (value !== null && typeof value === "object") spelled = value.__fixed__;
  if (typeof spelled !== "string") throw new TypeError("amount must be decimal text, a bigint or a fixed value");
  const amount = fixed(spelled).__fixed__;
  if (amount.startsWith("-")) throw new RangeError("Amount must be non-negative.");
  return amount;
}

const DEADLINE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const two = (n: number) => String(n).padStart(2, "0");

function contractTime(value: PermitTerms["deadline"]): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime()) || value.getUTCFullYear() < 1000 || value.getUTCFullYear() > 9999)
      throw new RangeError("deadline is not a valid date");
    return (
      `${value.getUTCFullYear()}-${two(value.getUTCMonth() + 1)}-${two(value.getUTCDate())} ` +
      `${two(value.getUTCHours())}:${two(value.getUTCMinutes())}:${two(value.getUTCSeconds())}`
    );
  }
  const match = DEADLINE.exec(text(value, "deadline"));
  if (!match) throw new TypeError("deadline must be UTC YYYY-MM-DD HH:MM:SS");
  const [year, month, ...rest] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  if (contractTime(new Date(Date.UTC(year, month - 1, ...rest))) !== value)
    throw new RangeError("deadline is not a valid date");
  return value;
}

function nonceText(value: PermitTerms["nonce"]): string {
  if ((typeof value === "bigint" && value >= 0n) || (Number.isSafeInteger(value) && (value as number) >= 0))
    return String(value);
  throw new TypeError("nonce must be a non-negative integer.");
}

const fieldDigest = (field: string) => bytesToHex(sha3_256(utf8ToBytes("s:" + field)));

/**
 * The message an XSC-002 permit signs, byte-identical to xian-py's
 * `construct_permit_message`: SHA3-256 of `"s:" + field` for chain, token, owner,
 * spender, canonical amount, deadline, nonce and context, joined with `:` after the tag.
 * Sign it with `HybridAccountSigner.signPermit` (or `signContractProof(tokenContract, message)`).
 */
export function constructPermitMessage(terms: PermitTerms): string {
  const fields = [
    text(terms.chainId, "chainId"),
    text(terms.tokenContract, "tokenContract"),
    text(terms.owner, "owner"),
    text(terms.spender, "spender"),
    permitAmount(terms.value),
    contractTime(terms.deadline),
    nonceText(terms.nonce),
    text(terms.context ?? "", "context"),
  ];
  return XIAN_PERMIT_MESSAGE_TAG + ":" + fields.map(fieldDigest).join(":");
}
