import { sha3_384 } from "@noble/hashes/sha3.js";
import { executionFee, type XianFeePolicy } from "../fees.js";
import { amount, join, MAX, u64, utf8 } from "./bytes.js";
import type { Owned, Scan } from "./history.js";
import { inputs, signedBody, spend } from "./records.js";
import type { MatRiCTProver, MatRiCTRequest } from "./types.js";

export function privateFeeQuote(
  operation: "transfer" | "withdraw" | "single",
  policy: XianFeePolicy,
) {
  if (operation !== "single" && operation !== "transfer" && operation !== "withdraw")
    throw Error("invalid private fee operation");
  const chi = operation === "transfer" ? 90000 : 45000;
  executionFee(chi, policy); // Validate the same rate and limits as a public fee.
  const numerator = BigInt(chi) * 100000000n;
  if (policy.txFeeMode !== "paid_metered" || numerator % policy.chiRate)
    throw Error(
      "private fees require paid metering and an exact whole-atom price",
    );
  return { chi, atoms: String(numerator / policy.chiRate) };
}

type Pair = [Owned, Owned];

// If a partition exists the four largest notes can also cover it. Try every
// ordered assignment, without revealing which candidates funded either leg.
export function privatePairs(
  notes: Owned[],
  payment: bigint,
  fee: bigint,
): [Pair, Pair] {
  const top = [...notes]
    .sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0))
    .slice(0, 4);
  for (const [i, a] of top.entries())
    for (const b of top.slice(i + 1)) {
      const [c, d] = top.filter((n) => n !== a && n !== b);
      if (
        c &&
        d &&
        a.amount + b.amount >= payment &&
        c.amount + d.amount >= fee
      )
        return [
          [a, b],
          [c, d],
        ];
    }
  throw Error(
    "four separate spendable notes must cover both the payment and private fee",
  );
}

// Zero cannot be the length of a legal chain ID in an ordinary XMP1 signature.
// Every authorization commits to all unsigned bodies and the exact fee.
function bind(scope: Uint8Array, header: Uint8Array, ...bodies: Uint8Array[]) {
  return join(Uint8Array.of(0), sha3_384(join(scope, header, ...bodies)));
}

export function privateFrame(
  req: MatRiCTRequest,
  scope: Uint8Array,
  master: Uint8Array,
  scan: Scan,
  native: MatRiCTProver,
) {
  const single = req.op === "private-fee-single";
  const withdrawal = req.op === "private-fee-withdraw";
  const review = req.privateFee;
  if (!review) throw Error("private fee approval required");
  const quote = privateFeeQuote(
    single ? "single" : withdrawal ? "withdraw" : "transfer",
    review.policy,
  );
  if (quote.atoms !== review.approvedAtoms)
    throw Error("private fee has changed");
  const value = amount(req.amount),
    fee = amount(quote.atoms),
    gross = value + fee;
  if (!value || gross > MAX) throw Error("invalid payout plus private fee");
  const header = join(utf8(single ? "XPF2" : "XPF1"), u64(fee));
  if (withdrawal || single) {
    return spend(
      { ...req, op: single ? "transfer" : "withdraw" },
      scope,
      master,
      scan,
      native,
      single ? value : gross,
      inputs(scan.owned, gross),
      (body, keys) =>
        join(header, signedBody(body, keys, bind(scope, header, body))),
      [],
      single ? fee : 0n,
    );
  }
  const [pay, charge] = privatePairs(scan.owned, value, fee);
  const feeRequest: MatRiCTRequest = {
    ...req,
    op: "withdraw",
    recipient: "00".repeat(32),
  };
  return spend(
    { ...req, op: "transfer" },
    scope,
    master,
    scan,
    native,
    value,
    pay,
    (payment, keys, refs) =>
      spend(
        feeRequest,
        scope,
        master,
        scan,
        native,
        fee,
        charge,
        (debit, feeKeys) => {
          const binding = bind(scope, header, payment, debit);
          return join(
            header,
            signedBody(payment, keys, binding),
            signedBody(debit, feeKeys, binding),
          );
        },
        refs,
      ),
    charge.map((n) => n.index),
  );
}
