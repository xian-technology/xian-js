import type { XianDappAction } from "./permissions.js";

/** The contract that holds the treasury of the network. */
const TREASURY = "dao";

const UNREADABLE =
  "The wallet couldn't read this payout from the network, so it can't show the amount and the recipient. Reject the request if you don't know them.";

const CALLS = new Map([
  ["pay", {
    title: "Pay from the treasury",
    description: "The treasury of the network pays, not your account. Your account only pays the network fee."
  }],
  ["cancel_payout", {
    title: "Cancel a treasury payout",
    description: "Your vote counts against this payout. It is cancelled once enough validators have done this, and you can't take it back."
  }]
]);

const OVER = new Map([
  ["waiting", null],
  ["paid", "This payout was already paid, so this call changes nothing."],
  ["cancelled", "This payout was already cancelled, so this call changes nothing."]
]);

/** What a wallet shows about a call that only carries the number of a payout. */
export interface TreasuryPayoutView {
  title: string;
  description: string;
  /** Payout, amount and recipient; fewer when the network did not give them. */
  facts: { label: string; value: string; monospace?: boolean }[];
  warning: string | null;
}

type Call = Pick<XianDappAction, "contract" | "function" | "kwargs">;

/**
 * Whether the call pays or cancels a payout of the treasury. Its arguments say
 * neither the amount nor the recipient, so it needs a person each time.
 */
export function isTreasuryPayoutCall(call: Call | null): boolean {
  return call?.contract?.trim() === TREASURY && CALLS.has(call.function?.trim() ?? "");
}

function digits(value: unknown): string | null {
  const text = typeof value === "number" && !Number.isSafeInteger(value) ? "" : String(value);
  return /^\d+$/.test(text) ? text : null;
}

/** An amount as the state has it, with every digit: 1,234.5 */
function amountText(value: unknown): string | null {
  const { __fixed__, __big_int__ } = Object(value) as { __fixed__?: unknown; __big_int__?: unknown };
  const text = String(__fixed__ ?? __big_int__ ?? value);
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const [whole, ...fraction] = text.split(".");
  return [whole!.replace(/\B(?=(\d{3})+$)/g, ","), ...fraction].join(".");
}

function readPayout(record: unknown): Pick<TreasuryPayoutView, "facts" | "warning"> | null {
  const { status, contract_name: token, amount, to } = Object(record) as Record<string, unknown>;
  const shown = amountText(amount);
  const warning = OVER.get(String(status));
  if (shown === null || warning === undefined || typeof to !== "string" || typeof token !== "string" || !token) return null;
  return {
    // Anybody can call a token XIAN; only the contract tells which one it is.
    facts: [
      { label: "Amount", value: token === "currency" ? `${shown} XIAN` : `${shown} of the token ${token}` },
      { label: "Recipient", value: to, monospace: true }
    ],
    warning
  };
}

/** What `dao.pay` and `dao.cancel_payout` are about, or null for every other call. */
export async function describeTreasuryPayout(
  call: Call | null,
  getState: (contract: string, variable: string, keys: string[]) => Promise<unknown>
): Promise<TreasuryPayoutView | null> {
  if (!isTreasuryPayoutCall(call)) return null;
  const wording = CALLS.get(call!.function!.trim())!;
  const id = digits(call!.kwargs?.proposal_id);
  const payout = id === null ? null : readPayout(await getState(TREASURY, "payouts", [id]).catch(() => null));
  return {
    ...wording,
    facts: [...(id === null ? [] : [{ label: "Payout", value: `Proposal ${id}` }]), ...(payout?.facts ?? [])],
    warning: payout ? payout.warning : UNREADABLE
  };
}
