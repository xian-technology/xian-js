import { expect, it } from "vitest";

import { privatePaymentMessage, PrivatePaymentRefused, PrivatePaymentUnknown } from "../src/index";
import { privatePaymentReceipt } from "../src/matrict-product";

const hash = "A".repeat(64);
const refusal = { submitted: true, admission: "rejected" as const, finalized: false, txHash: hash };
const raw = "private node reply with sentinel https://localhost/secret invoice";

it.each([
  ["TransactionException: nonce is too low", "transaction number"],
  ["Transaction nonce is invalid. Must be greater than 42, got 17", "transaction number"],
  ["a transaction with this sender and nonce is already pending", "transaction number"],
  ["Transaction sender's balance cannot cover the chi_supplied fee reservation", "public XIAN"],
  ["Transaction chi_supplied 300 exceeds the chain's per-transaction limit of 200 chi", "chi budget"],
  ["Transaction chi_supplied 300 is below the minimum of 400 chi", "chi budget"],
  ["Not enough coins to send.", "balance"],
  ["transaction pool is full", "busy"]
])("explains recognized rejections without quoting %s", (message, detail) => {
  const error = new PrivatePaymentRefused(hash, message);
  expect(error.message).toContain(detail);
  expect(error.message).not.toContain(message);
  expect(error.hash).toBe(hash);
  expect(error.message).toBe(privatePaymentMessage("rejected", message));
});

it("uses a generic refusal for unrecognized replies and close imitations", () => {
  const generic = privatePaymentMessage("rejected");
  for (const reason of [raw, null, { message: raw }, "Transaction nonce is invalid. " + raw, "nonce is too low " + raw]) {
    expect(privatePaymentMessage("rejected", reason)).toBe(generic);
  }
  expect(() => privatePaymentReceipt({ ...refusal, message: raw })).toThrow(PrivatePaymentRefused);
  expect(() => privatePaymentReceipt({ ...refusal, message: raw })).toThrow(generic);
  expect(() => privatePaymentReceipt({ ...refusal, message: raw, txHash: undefined })).toThrow(generic);
});

it("keeps ambiguous responses distinct and directs the caller to check status before retrying", () => {
  const message = privatePaymentMessage("unknown", raw);
  expect(message).toMatch(/check.*status.*before/i);
  expect(message).not.toContain(raw);
  expect(message).not.toContain("rejected");
  const pending = { ...refusal, admission: "unknown" as const, submitted: false, message: raw };
  expect(() => privatePaymentReceipt(pending)).toThrow(PrivatePaymentUnknown);
  expect(() => privatePaymentReceipt(pending)).toThrow(message);
  expect(privatePaymentReceipt({ ...pending, submitted: true })).toEqual({ hash, finalized: false });
});
