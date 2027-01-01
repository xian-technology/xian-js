// Only match complete, known admission messages. No text from the node is interpolated.
const NONCE = "The transaction number is no longer available.";
const CHI = "The chi budget is outside the network limits.";
const REASONS = new Map([
  ["nonce is too low", NONCE],
  ["Transaction nonce is invalid", NONCE],
  ["a transaction with this sender and nonce is already pending", NONCE],
  ["Transaction chi_supplied must be greater than zero", CHI],
  ["Transaction sender's balance cannot cover the chi_supplied fee reservation",
    "There is not enough public XIAN to reserve the network fee."],
  ["Not enough coins to send.", "The available balance is too low."],
  ["transaction pool is full", "The node is busy."]
]);

function refusalDetail(reason: unknown): string {
  if (typeof reason !== "string") return "";
  const text = reason.replace(/^TransactionException: /, "");
  if (/^Transaction nonce is invalid\. Must be (greater than|at most) [0-9]+, got [0-9]+$/.test(text))
    return NONCE;
  if (/^Transaction chi_supplied [0-9]+ (is below the minimum|exceeds the chain's per-transaction limit) of [0-9]+ chi$/.test(text))
    return CHI;
  return REASONS.get(text) ?? "";
}

/** Display text only. The caller determines finality from the structured admission result. */
export function privatePaymentMessage(outcome: "rejected" | "unknown", reason?: unknown): string {
  if (outcome !== "rejected")
    return "This private transaction may still complete. Check its status before trying again.";
  const detail = refusalDetail(reason);
  return ["The node refused this transaction.", detail, "Check your private balance before you pay again."]
    .filter(Boolean).join(" ");
}

export class PrivatePaymentRefused extends Error {
  constructor(readonly hash: string, reason?: unknown) {
    super(privatePaymentMessage("rejected", reason));
    this.name = "PrivatePaymentRefused";
  }
}

/** Keep the original signed transaction available for status checks and recovery. */
export class PrivatePaymentUnknown extends Error {
  constructor(readonly hash?: string) {
    super(privatePaymentMessage("unknown"));
    this.name = "PrivatePaymentUnknown";
  }
}
