import { parseAccountPolicy } from "./hybrid.js";
import { isListedAccount, type OldAccountClient } from "./old-accounts.js";

/** Which address of a recovery phrase or key a wallet shows on one network. */
export type ShownAccount =
  /** The Ed25519 address, as before. On a strict network it may still need "Protect your account". */
  | { kind: "old"; address: string }
  /** The new account of the phrase: free and ready at once. */
  | { kind: "new"; address: string }
  /** This network can't use the old address, and there is no new one. */
  | { kind: "none" };

/** The words for it, the same in all wallets. */
export const ACCOUNT_TEXT = {
  /** For a private key without a phrase, before the wallet ever reached the network. */
  waiting: "Your address appears here as soon as the wallet has reached the network once.",
  /** Next to the address of a wallet that has not met the network yet. */
  unchecked: "The network has not confirmed this address yet. You can share it. The wallet checks it as soon as it reaches the network.",
  /** Next to an address that was in use before, while the network can't be asked about it. */
  unreachable: "The network cannot be reached, so your address is not checked. Check it again before you get paid if you changed its keys on another device.",
  /** For a site or a signature: they need an address that the network has confirmed. */
  unmet: "The wallet has not reached this network yet. Try again as soon as it is connected.",
  /** For the kind `none`. */
  none: "This key has no XIAN on this network, and its address can't be used here. Add a new account: it is free and ready at once.",
  /** A node says something else about the accounts of a network than was learned before. */
  contradiction: "The node of this network gives odd answers about accounts. Your address stays as it was. Use another node before you send."
};

/**
 * Asks the network which address is of use there. `newAddress` is null for a key without a phrase.
 * An error means that nobody answered: go on with what was learned before, or say `ACCOUNT_TEXT.waiting`.
 */
export async function accountToShow(client: OldAccountClient, oldAddress: string, newAddress: string | null): Promise<ShownAccount> {
  const policy = parseAccountPolicy(await client.getState("_accounts", "policy"));
  if (policy?.version !== 2 || await isListedAccount(client, oldAddress) ||
      await client.getState("_accounts", "records", [oldAddress]) !== null)
    return { kind: "old", address: oldAddress };
  return newAddress === null ? { kind: "none" } : { kind: "new", address: newAddress };
}
