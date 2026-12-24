import { getInjectedXianProvider } from "@xian-tech/provider";

import { askForWallet } from "./connect-dialog.js";
import { WalletConnection, type SiteNetwork, type WalletConnectClient } from "./wallet-connection.js";

export interface WalletConnectSite {
  /** The site's WalletConnect project ID; without one the site offers only the extension. */
  projectId: string;
  /** How the wallet names the site when it asks for approval. */
  name: string;
  description?: string;
}

export interface WalletConnectOptions extends WalletConnectSite {
  /** The client of the network the site shows; a wallet is connected for this network. */
  network(): SiteNetwork;
  /** Where people without a wallet can get one. */
  walletUrl?: string;
}

/** The wallet of a site that offers the browser extension and WalletConnect. */
export function createWalletConnection({ network, walletUrl, ...site }: WalletConnectOptions): WalletConnection {
  let client: Promise<WalletConnectClient> | undefined;
  return new WalletConnection({
    extension: () => getInjectedXianProvider()?.provider,
    ask: (question) => askForWallet(question, { walletUrl }),
    // The WalletConnect client is large and talks to its relay, so it is loaded for people who use it.
    loadClient: () => client ??= import("./walletconnect-client.js")
      .then(({ openWalletConnect }) => openWalletConnect(site))
      .catch((error: unknown) => { client = undefined; throw error; }),
    network,
    storage: {
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value)
    }
  });
}
