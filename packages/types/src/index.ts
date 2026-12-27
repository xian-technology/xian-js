export type BroadcastMode = "async" | "checktx" | "commit";

export type TransactionAdmission = "accepted" | "rejected" | "unknown";

export type XianNumber = number | bigint;

/** The public keys of an account as the network stores them. Both are lowercase hex. */
export interface XianAccountKeys {
  ed25519: string;
  ml_dsa_65: string;
}

export interface XianAccountRecord {
  version: 1;
  epoch: XianNumber;
  active: XianAccountKeys;
  recovery: XianAccountKeys;
}

/** What a signer may read about its account before it signs. */
export interface XianAccountNetwork {
  getState(contract: string, variable: string, keys?: string[]): Promise<unknown>;
}

export interface XianSigner {
  getAddress?(): Promise<string> | string;
  signMessage(message: string): Promise<string> | string;
  signTransaction?(tx: XianUnsignedTransaction): Promise<XianSignedTransaction> | XianSignedTransaction;
  /**
   * A client that can read the network calls this before each signature and signs with
   * the result: the first transactions of an account look different from later ones.
   */
  forNetwork?(chainId: string, network: XianAccountNetwork): Promise<XianSigner>;
}

export interface XianTxPayload {
  chain_id: string;
  contract: string;
  function: string;
  kwargs: Record<string, unknown>;
  nonce: XianNumber;
  sender: string;
  chi_supplied: XianNumber;
}

export interface XianUnsignedTransaction {
  payload: XianTxPayload;
}

export interface XianSignedTransaction {
  payload: XianTxPayload;
  metadata:
    | { signature: string; tx_format?: never; auth?: never }
    | {
        tx_format: "xian_account_v1" | "xian_account_v2";
        /** `record`: the public keys that a first transaction carries. The network keeps them. */
        auth: { scheme: string; signature: string; active_proof?: string; recovery_proof?: string; record?: XianAccountRecord };
        signature?: never;
      };
}

export interface TransactionReceipt {
  success: boolean;
  txHash?: string;
  message?: unknown;
  response: Record<string, unknown>;
  transaction?: XianSignedTransaction;
  execution?: unknown;
}

export {
  XIAN_SIGNED_MESSAGE_VERSION,
  createXianMessageSigningPayload,
  type XianSignedMessageInput
} from "./message-signing.js";

export { fixed } from "./fixed.js";
export { transactionFailureReason } from "./transaction-failure.js";
