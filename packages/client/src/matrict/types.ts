export interface MatRiCTScope {
  chain_id: string;
  pool: string;
  pool_id: string;
}
export interface MatRiCTBackup {
  format: "xian-matrict-wallet-v1";
  salt: string;
  nonce: string;
  ciphertext: string;
}
export interface MatRiCTHistory {
  height: number;
  block_hash: string;
  notes: { note: string; delivery: { output_index: number; packet: string } }[];
  spent: string[];
}
export type MatRiCTOperation =
  | "create"
  | "restore"
  | "balance"
  | "invoice"
  | "sync"
  | "deposit"
  | "transfer"
  | "private-fee-single"
  | "private-fee-transfer"
  | "private-fee-withdraw"
  | "withdraw"
  | "inspect";
export interface MatRiCTRequest {
  version: 1;
  op: MatRiCTOperation;
  scope: MatRiCTScope;
  password?: string;
  backup?: MatRiCTBackup;
  history?: MatRiCTHistory;
  amount?: string;
  recipient?: string;
  record?: string;
  /** Required for a private-fee operation. Exact amount in atoms reviewed before signing. */
  privateFee?: { policy: import("../fees.js").XianFeePolicy; approvedAtoms: string };
}
export interface MatRiCTTransaction {
  contract: string;
  function: "deposit" | "pay" | "withdraw";
  kwargs: { record: string };
}
export type MatRiCTResponse =
  | { ok: false; error: string }
  | {
      ok: true;
      backup?: MatRiCTBackup;
      invoice?: string;
      balance?: string;
      /** Atoms one payment can move at most, known after a scan. */
      spendable?: string;
      note_count?: number;
      transaction?: MatRiCTTransaction;
      /** Complete bearer authorization. Never log or send before review. */
      privateFrame?: Uint8Array;
      privateFrameHash?: string;
      operation?: "deposit" | "pay" | "withdraw";
      amount?: string;
      recipient?: string;
      record_hash?: string;
    };
export interface MatRiCTProver {
  call(op: number, input: Uint8Array): Uint8Array;
}
