import {
  ProviderUnauthorizedError,
  WalletConnectXianProvider,
  XianProviderError,
  xianAccountFromCaip10,
  xianChainIdToCaip2
} from "@xian-tech/provider";
import { safeJsonParse, safeJsonStringify } from "@walletconnect/safe-json";
import { SignClient } from "@walletconnect/sign-client";
import { encode } from "uqr";

import type { WalletConnectClient } from "./wallet-connection.js";
import type { WalletConnectSite } from "./walletconnect.js";

type Sign = Awaited<ReturnType<typeof SignClient.init>>;
type Session = ReturnType<Sign["session"]["getAll"]>[number];

const METHODS = ["xian_sendCall"];
const EVENTS = ["accountsChanged", "chainChanged"];
const UNSUPPORTED_CHAINS = 5100;
const UNANSWERED = "Your wallet did not answer. Look into its activity before you try again: it may have sent the transaction.";
const DISCONNECTED = { code: 6000, message: "User disconnected." };

export async function openWalletConnect({ projectId, name, description = "" }: WalletConnectSite): Promise<WalletConnectClient> {
  return walletConnectClient(await SignClient.init({
    projectId,
    metadata: { name, description, url: window.location.origin, icons: siteIcons() },
    telemetryEnabled: false,
    logger: "silent"
  }));
}

/** The icon the browser shows for the site; one inside the page itself is too long to send. */
function siteIcons(): string[] {
  const icon = document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.href;
  return icon?.startsWith("http") ? [icon] : [];
}

export function walletConnectClient(sign: Sign): WalletConnectClient {
  const topics = new WeakMap<WalletConnectXianProvider, string>();
  const forget = async (topic: string) => {
    await sign.disconnect({ topic, reason: DISCONNECTED }).catch(() => {});
  };

  function connect(session: Session, chainId: string): WalletConnectXianProvider | undefined {
    const scope = session.namespaces.xian;
    if (!scope?.accounts.some((entry) => xianAccountFromCaip10(entry)?.chainId === chainId)) return undefined;
    const provider = new WalletConnectXianProvider({
      topic: session.topic,
      chainId,
      methods: scope.methods,
      wallet: { name: session.peer.metadata.name },
      client: {
        async request({ request: { method, params }, ...target }) {
          requireUnchanged(params);
          return sign.request({ ...target, request: { method, params } }).catch((error: unknown) => { throw refusedRequest(error); });
        }
      }
    });
    provider.setAccountsFromCaip10(scope.accounts);
    topics.set(provider, session.topic);
    const whenMine = <T extends { topic: string }>(act: (event: T) => void) => (event: T) => {
      if (event.topic === session.topic) act(event);
    };
    sign.on("session_delete", whenMine(() => provider.disconnect()));
    sign.on("session_expire", whenMine(() => provider.disconnect()));
    sign.on("session_update", whenMine(({ params }) =>
      provider.setAccountsFromCaip10(params.namespaces.xian?.accounts ?? [])));
    return provider;
  }

  return {
    restore() {
      const [newest] = sign.session.getAll()
        .filter((session) => session.namespaces.xian && session.expiry * 1000 > Date.now())
        .sort((left, right) => right.expiry - left.expiry);
      const account = xianAccountFromCaip10(newest?.namespaces.xian?.accounts[0] ?? "");
      return newest && account ? connect(newest, account.chainId) : undefined;
    },

    async pair(chainId) {
      const { uri, approval } = await sign.connect({
        optionalNamespaces: { xian: { chains: [xianChainIdToCaip2(chainId)], methods: METHODS, events: EVENTS } }
      });
      if (!uri) throw new Error("WalletConnect gave no code to scan. Try again.");
      let withdrawn = false;
      const approved = approval().then(async (session) => {
        const provider = withdrawn ? undefined : connect(session, chainId);
        if (provider) return provider;
        await forget(session.topic);
        throw new Error("The wallet shared no account for this network.");
      }, (error: unknown) => { throw refusal(error, chainId); });
      // The dialog may be closed by then; it reports failures while it is open.
      approved.catch(() => {});
      return {
        uri,
        code: encode(uri, { border: 0 }).data,
        approved,
        cancel() {
          withdrawn = true;
          void sign.core.pairing.disconnect({ topic: uri.slice(3, uri.indexOf("@")) }).catch(() => {});
        }
      };
    },

    async end(provider) {
      const topic = topics.get(provider);
      if (topic) await forget(topic);
      provider.disconnect();
    }
  };
}

/** Why a wallet did not connect. Wallets answer with a code, the library with an error. */
function refusal(error: unknown, chainId: string): Error {
  const { code, message = String(error) } = error as { code?: number; message?: string };
  if (code === UNSUPPORTED_CHAINS) return new Error(`Your wallet uses another network. Switch it to ${chainId} and try again.`);
  if (code !== undefined && code >= 5000 && code < 6000) {
    return new Error(`Your wallet declined the connection. If you did not decline it, check that the wallet uses the network ${chainId}.`);
  }
  return new Error(/expired/i.test(message) ? "The code has expired." : message);
}

/** WalletConnect hands over a wallet's refusal as plain data, and wallets word it differently. */
function refusedRequest(error: unknown): Error {
  const { code = -32000, message } = error as { code?: number; message?: string };
  if (/^user (rejected|declined)/i.test(message ?? "")) return new ProviderUnauthorizedError("user rejected the request");
  // The library says "Please try again" here, which could pay twice.
  const unanswered = /^request expired/i.test(message ?? "") ? UNANSWERED : undefined;
  return new XianProviderError(code, unanswered ?? message ?? "The wallet did not carry out the request.");
}

/**
 * WalletConnect marks big integers by a trailing "n" and looks for them in the
 * encoded text, so long digit runs and text such as "5n" arrive as something
 * else. Refuse those instead of asking the wallet to sign a changed call.
 */
function requireUnchanged(request: unknown): void {
  const exact = (value: unknown) =>
    JSON.stringify(value, (_key, entry) => typeof entry === "bigint" ? { bigint: String(entry) } : entry);
  if (exact(safeJsonParse(safeJsonStringify(request))) !== exact(request)) {
    throw new Error(
      "WalletConnect cannot carry this call unchanged: it contains a very long whole number or a text like \"5n\". " +
      "Use the Xian browser extension for it."
    );
  }
}
