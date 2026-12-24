import {
  ProviderDisconnectedError,
  type TransactionSubmission,
  type WalletConnectXianProvider,
  type XianProvider,
  type XianProviderRequest,
  type XianWalletInfo
} from "@xian-tech/provider";

type Listener = (...args: unknown[]) => void;
type Choice = "extension" | "walletconnect" | "none";

const CHOICE_KEY = "xian-wallet";
const EVENTS = ["accountsChanged", "chainChanged", "connect", "disconnect"] as const;

const NOT_CONNECTED: XianWalletInfo = {
  accounts: [],
  connected: false,
  locked: false,
  capabilities: {
    getWalletInfo: true,
    prepareTransaction: false,
    signMessage: false,
    signTransaction: false,
    sendTransaction: false,
    sendCall: false,
    switchChain: false,
    watchAsset: false
  }
};

/** A code shown to the user, waiting for a wallet to scan and approve it. */
export interface PendingSession {
  uri: string;
  /** The QR code of `uri`: rows of dark (true) and light modules. */
  code: boolean[][];
  approved: Promise<WalletConnectXianProvider>;
  /** Withdraw the code; a wallet that approves it later is turned away. */
  cancel(): void;
}

export interface WalletConnectClient {
  /** The session a wallet approved on an earlier visit, if it is still valid. */
  restore(): WalletConnectXianProvider | undefined;
  pair(chainId: string): Promise<PendingSession>;
  end(session: WalletConnectXianProvider): Promise<void>;
}

export interface WalletQuestion {
  hasExtension: boolean;
  pair(): Promise<PendingSession>;
}

/** The network the site shows, as its own client reads it. */
export interface SiteNetwork {
  getChainId(): Promise<string>;
  waitForTx(
    txHash: string,
    options: { timeoutMs?: number; pollIntervalMs?: number }
  ): Promise<NonNullable<TransactionSubmission["receipt"]>>;
}

export interface WalletConnectionPorts {
  extension(): XianProvider | undefined;
  /** Let the user pick a wallet; rejects when they close the question. */
  ask(question: WalletQuestion): Promise<"extension" | WalletConnectXianProvider>;
  loadClient(): Promise<WalletConnectClient>;
  network(): SiteNetwork;
  storage: Pick<Storage, "getItem" | "setItem">;
}

/**
 * The one wallet a site talks to: the browser extension or a wallet connected
 * through WalletConnect, whichever the user picked. Until the user picks one,
 * an extension that already shares an account is used as is.
 */
export class WalletConnection implements XianProvider {
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly followed = new WeakSet<XianProvider>();
  private choice: Choice | null;
  private session?: WalletConnectXianProvider;
  private restoring?: Promise<void>;
  private connecting?: Promise<string[]>;

  constructor(private readonly ports: WalletConnectionPorts) {
    this.choice = this.remembered();
  }

  on(event: string, listener: Listener): void {
    this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(listener));
    this.inUse();
  }

  removeListener(event: string, listener: Listener): void {
    this.listeners.get(event)?.delete(listener);
  }

  async request(args: XianProviderRequest): Promise<unknown> {
    switch (args.method) {
      case "xian_connect":
      case "xian_requestAccounts":
        this.connecting ??= this.connect().finally(() => { this.connecting = undefined; });
        return this.connecting;
      case "xian_disconnect":
        return this.disconnect();
    }
    const wallet = await this.wallet();
    if (wallet && wallet === this.session && args.method === "xian_sendCall") return this.sendThroughPhone(wallet, args);
    if (wallet) return wallet.request(args);
    if (args.method === "xian_accounts") return [];
    if (args.method === "xian_getWalletInfo") return NOT_CONNECTED;
    throw new ProviderDisconnectedError("Connect a wallet first.");
  }

  private async connect(): Promise<string[]> {
    if (await this.isConnected()) return this.requestAccounts(this.inUse()!);
    const picked = await this.ports.ask({
      hasExtension: Boolean(this.ports.extension()),
      pair: async () => {
        const chainId = await this.ports.network().getChainId().catch(() => {
          throw new Error("The network of this site does not answer, so no wallet can connect to it.");
        });
        return (await this.ports.loadClient()).pair(chainId);
      }
    });
    const wallet = picked === "extension" ? this.ports.extension()! : picked;
    const accounts = await this.requestAccounts(wallet);
    if (picked !== "extension") this.session = picked;
    this.remember(picked === "extension" ? "extension" : "walletconnect");
    this.inUse();
    this.emit("accountsChanged", accounts);
    this.emit("chainChanged", await wallet.request({ method: "xian_chainId" }));
    return accounts;
  }

  /**
   * The site waits for the receipt itself: the relay refuses large answers, such
   * as the receipt of a deployment, and a phone suspends the wallet as soon as
   * the user returns to the browser.
   */
  private async sendThroughPhone(wallet: XianProvider, { method, params }: XianProviderRequest): Promise<unknown> {
    const network = this.ports.network();
    const [call] = params as [{ waitForTx?: boolean; timeoutMs?: number; pollIntervalMs?: number }];
    const sent = await wallet.request({ method, params: [{ ...call, waitForTx: false }] }) as TransactionSubmission;
    if (!call.waitForTx || !sent.submitted || sent.finalized || sent.admission === "rejected" || !sent.txHash) return sent;
    const { timeoutMs, pollIntervalMs } = call;
    return network.waitForTx(sent.txHash, { timeoutMs, pollIntervalMs }).then(
      (receipt) => ({ ...sent, status: "committed", finalized: true, receipt }),
      () => ({ ...sent, status: "pending" })
    );
  }

  private requestAccounts(wallet: XianProvider): Promise<string[]> {
    return wallet.request({ method: "xian_requestAccounts" }) as Promise<string[]>;
  }

  /** Connected for the network the site shows. A phone session is tied to one network. */
  private async isConnected(): Promise<boolean> {
    const wallet = await this.wallet();
    if (!wallet) return false;
    const accounts = await wallet.request({ method: "xian_accounts" }).catch(() => []) as string[];
    if (accounts.length === 0) return false;
    if (wallet !== this.session) return true;
    const siteChainId = await this.ports.network().getChainId().catch(() => null);
    if (!siteChainId || siteChainId === await wallet.request({ method: "xian_chainId" })) return true;
    await this.disconnect();
    return false;
  }

  private async disconnect(): Promise<null> {
    const wallet = await this.wallet();
    if (wallet && wallet === this.session) await (await this.ports.loadClient()).end(this.session);
    else await wallet?.request({ method: "xian_disconnect" });
    this.remember("none");
    return null;
  }

  private async wallet(): Promise<XianProvider | undefined> {
    if (this.choice === "walletconnect" && !this.session) {
      this.restoring ??= this.restore().finally(() => { this.restoring = undefined; });
      await this.restoring;
    }
    return this.inUse();
  }

  private async restore(): Promise<void> {
    this.session = (await this.ports.loadClient()).restore();
    if (!this.session) this.remember("none");
  }

  private inUse(): XianProvider | undefined {
    if (this.choice === "none") return undefined;
    const wallet = this.choice === "walletconnect" ? this.session : this.ports.extension();
    if (wallet) this.follow(wallet);
    return wallet;
  }

  private follow(wallet: XianProvider): void {
    if (this.followed.has(wallet)) return;
    this.followed.add(wallet);
    for (const event of EVENTS) {
      wallet.on(event, (...args) => {
        if (this.inUse() !== wallet) return;
        // The wallet ended its session: an extension must not take its place unasked.
        if (event === "disconnect" && wallet === this.session) {
          this.session = undefined;
          this.remember("none");
        }
        this.emit(event, ...args);
      });
    }
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  private remembered(): Choice | null {
    try {
      const choice = this.ports.storage.getItem(CHOICE_KEY);
      return choice === "extension" || choice === "walletconnect" || choice === "none" ? choice : null;
    } catch {
      return null;
    }
  }

  private remember(choice: Choice): void {
    this.choice = choice;
    try {
      this.ports.storage.setItem(CHOICE_KEY, choice);
    } catch {
      // Without storage the choice lasts until the page is closed.
    }
  }
}
