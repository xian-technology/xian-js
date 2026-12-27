export class XianClientError extends Error {
  /**
   * Set when an error follows a broadcast: the network may have this
   * transaction. Look it up by its hash before you send the payment again.
   */
  declare readonly txHash?: string;
  declare readonly nonce?: number | bigint;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class TransportError extends XianClientError {}

/** The response body passed the caller's size limit; it was not read in full. */
export class ResponseTooLargeError extends TransportError {
  readonly limit: number;

  constructor(limit: number, url: string) {
    super(`response body from ${url} exceeds the ${limit}-byte limit`);
    this.limit = limit;
  }
}

export class RpcError extends XianClientError {
  readonly details?: unknown;

  constructor(message: string, details?: unknown, options?: { cause?: unknown }) {
    super(message, options);
    this.details = details;
  }
}

export class AbciError extends XianClientError {
  readonly details?: unknown;

  constructor(message: string, details?: unknown, options?: { cause?: unknown }) {
    super(message, options);
    this.details = details;
  }
}

export class SimulationError extends XianClientError {
  readonly details?: unknown;

  constructor(message: string, details?: unknown, options?: { cause?: unknown }) {
    super(message, options);
    this.details = details;
  }
}

/** The contract does not exist or keeps no balances. */
export class TokenNotFoundError extends XianClientError {}

export class TransactionError extends XianClientError {}

export class TxNotFoundError extends TransactionError {}

export class NonceReservationError extends TransactionError {
  readonly sender: string;
  readonly chainId: string;
  readonly nonce: number | bigint;

  constructor(options: {
    sender: string;
    chainId: string;
    nonce: number | bigint;
  }) {
    super(
      `automatic nonce ${String(options.nonce)} for ${options.sender} on ` +
        `${options.chainId} has an ambiguous broadcast outcome; wait for the ` +
        "network nonce to advance or explicitly reset the nonce reservation"
    );
    this.sender = options.sender;
    this.chainId = options.chainId;
    this.nonce = options.nonce;
  }
}

export class TxTimeoutError extends XianClientError {}

export type AccountErrorCode = "keys_replaced" | "not_here" | "first_transaction_needed";

const ACCOUNT_ERRORS: Record<AccountErrorCode, string> = {
  keys_replaced:
    "The keys of this account were changed, so the recovery phrase alone doesn't open it anymore. " +
    "Open the backup file that was saved when they were changed.",
  not_here: "This network doesn't support this kind of account. Nothing was sent. Don't use its address here.",
  first_transaction_needed:
    "This account has not sent anything yet, so no contract can check its signature. Send any transaction first, then try again."
};

/** Why an account can't sign, in words for its holder. */
export class AccountError extends XianClientError {
  constructor(readonly code: AccountErrorCode) {
    super(ACCOUNT_ERRORS[code]);
  }
}
