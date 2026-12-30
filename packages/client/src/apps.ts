/**
 * The Apps page of the wallets: which apps there are, which sites are connected, and the words for both.
 *
 * The addresses are part of the released wallet on purpose. Whoever could change them from
 * outside could send everybody to a false site.
 */

export type XianAppId = "snakx" | "dao" | "names" | "pixelsnek" | "bridge" | "governance" | "ide" | "playground" | "hub";

export interface XianApp {
  id: XianAppId;
  name: string;
  /** What it is for, in a few words. */
  about: string;
  /** A picture as a data URL, so that nobody has to be asked for it. */
  icon: string;
  forDevelopers?: true;
}

/** Where the apps are, by chain ID. An app without an address on a network is not shown there. */
export type AppAddresses = Readonly<Record<string, Partial<Record<XianAppId, string>>>>;

/** The one place for the addresses. */
export const XIAN_APP_ADDRESSES: AppAddresses = {
  "xian-mainnet-1": {
    snakx: "https://dex.xian.technology",
    dao: "https://dao.xian.technology",
    names: "https://names.xian.technology",
    pixelsnek: "https://nft.xian.technology",
    bridge: "https://bridge.xian.technology",
    governance: "https://gov.xian.technology",
    ide: "https://ide.xian.technology",
    playground: "https://playground.xian.technology",
    hub: "https://hub.xian.technology"
  }
};

const svg = (viewBox: number, body: string): string =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewBox} ${viewBox}">${body}</svg>`)}`;
const drawn = (background: string, path: string): string =>
  svg(64, `<rect width="64" height="64" fill="${background}"/><path d="${path}" fill="none" stroke="#fff" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/>`);
const gradient = (from: string, to: string): string =>
  `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs>`;
const XIAN_MARK = "M11 0L65.5 0L115 77.5L119.5 76L167 0L222.5 0L152.5 115L153.5 120.5L220.5 224L220.5 248.5L219 252.5L214 255.5L54.5 310.5L48.5 313.5L48 317.5L51.5 320L140.5 349L141.5 334L143 332.5L185.5 305.5L188.5 305L189.5 365L225.5 377.5L229.5 376.5L229.5 0L276 0L277 204L385 352.5L387.5 354L387.5 190.5L389 189L434.5 189.5L433.5 427.5L385 427.5L382.5 426L278 279L276.5 279L276.5 426L275 427.5L230 427.5L190 414.5L189 440L175.5 439.5L143.5 428L141.5 425L140.5 396.5L18 353.5L3 346.5L0 336L0 290L3.5 280.5L154 228.5L160.5 224.5L159 219.5L119 157L114.5 155.5L71 224L66 229.5L57 231.5L9.5 231L15.5 219L80.5 118L79 109.5Z";

/** The apps for Xian that have a website, in the order in which the wallets show them. */
export const XIAN_APPS: readonly XianApp[] = [
  {
    id: "snakx",
    name: "SnakX",
    about: "Trade tokens",
    icon: svg(64, `${gradient("#22c55e", "#06b6d4")}<rect width="64" height="64" fill="#0a0a0f"/><path transform="translate(-12.2 -8.3) scale(1.55)" d="M18 22c0-3 3-6 7-6h7l-7 9h7c4 0 7 3 7 7s-3 7-7 7h-7l7-9h-7c-4 0-7-3-7-8z" fill="url(#g)"/>`)
  },
  {
    id: "dao",
    name: "Xian DAO",
    about: "Manage shared funds by vote",
    icon: svg(64, `<rect width="64" height="64" fill="#e0341a"/><path transform="translate(13 12.6) scale(.0874)" d="${XIAN_MARK}" fill="#fff"/>`)
  },
  { id: "names", name: "Xian Names", about: "Get a name people can pay", icon: drawn("#7a2e6b", "M39.2 24.8v9a5.4 5.4 0 0 0 10.8 0V32a18 18 0 1 0-7.2 14.4M39.2 32a7.2 7.2 0 1 1-14.4 0 7.2 7.2 0 0 1 14.4 0") },
  {
    id: "pixelsnek",
    name: "PixelSnek",
    about: "Draw, mint and trade NFTs",
    icon: svg(16, `<rect width="16" height="16" fill="#0f1210"/><path d="M3 3h8v2H5v2h6v6H3v-2h6V9H3z" fill="#3ddc7f"/><path d="M11 3h2v2h-2z" fill="#eef1ec"/>`)
  },
  {
    id: "bridge",
    name: "Xian Bridge",
    about: "Move tokens to and from Solana",
    icon: svg(64, `${gradient("#7c5cff", "#22d3c5")}<rect width="64" height="64" fill="url(#g)"/><path d="M9 42h46M21 17v32M43 17v32M9 32c7-2 12-8 12-15 3 17 19 17 22 0 0 7 5 13 12 15" fill="none" stroke="#fff" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/>`)
  },
  { id: "governance", name: "Governance", about: "Vote on network changes", icon: drawn("#2f4a8a", "M14 27 32 15l18 12zM18 48h28M20 32v11M32 32v11M44 32v11") },
  { id: "ide", name: "Xian IDE", about: "Write and deploy contracts", icon: drawn("#3a3a44", "m23 22-10 10 10 10M41 22l10 10-10 10M36 17l-8 30"), forDevelopers: true },
  { id: "playground", name: "Playground", about: "Try contracts, no wallet needed", icon: drawn("#9a5b06", "M26 14h12M28 14v14L16 47a3 3 0 0 0 3 5h26a3 3 0 0 0 3-5L36 28V14M22 40h20"), forDevelopers: true },
  { id: "hub", name: "Xian Hub", about: "Find ready-made contracts", icon: drawn("#17703f", "m32 14 18 9-18 9-18-9zM14 32l18 9 18-9M14 41l18 9 18-9"), forDevelopers: true }
];

export const APPS_TEXT = {
  connected: "Connected",
  apps: "Xian apps",
  developers: "For developers",
  noApps: { title: "No apps on this network yet", note: "Sites you connect show up here." },
  unknownNetwork: { title: "No apps to show yet", note: "The wallet has to reach this network once to know its apps." },
  unnamed: "Unnamed app",
  showAll: (count: number): string => `Show all ${count}`,
  showFewer: "Show fewer",
  manage: (name: string): string => `Manage ${name}`,
  mayDo: "What it may do",
  seesAddress: "See your address",
  asksToSign: "Ask you to sign",
  asksAlways: "You approve every request.",
  asksExcept: "You approve every request, except these:",
  revoke: "Revoke",
  revoked: "The app has to ask again.",
  open: "Open",
  disconnect: "Disconnect",
  disconnected: (name: string): string => `Disconnected ${name}.`,
  disconnectAll: "Disconnect all",
  disconnectAllTitle: "Disconnect all apps?",
  disconnectAllNote: "They can no longer see your address or ask you to sign. You can connect them again.",
  disconnectedAll: "Disconnected all apps."
} as const;

/** How many connected apps the page shows before somebody asks for all. */
export const SHOWN_CONNECTED_APPS = 3;

/** A connection as a wallet has it; what it says about itself is not checked. */
export interface AppConnection {
  id: string;
  url?: string;
  name?: string;
  icon?: string;
}

export interface ListedApp extends XianApp {
  url: string;
}

export interface ConnectedApp<C extends AppConnection = AppConnection> {
  connection: C;
  name: string;
  host: string;
  /** Where to open it; absent if the site gave no web address. */
  url?: string;
  icon?: string;
  /** Stands in for a missing picture. */
  letter: string;
}

export interface AppsOverview<C extends AppConnection = AppConnection> {
  connected: ConnectedApp<C>[];
  /** The apps of the network that are not connected. */
  apps: ListedApp[];
  developers: ListedApp[];
  /** What to say when there is nothing to show. */
  empty: { title: string; note: string } | null;
}

/** A web address, or null for everything else: a site could name any address, also one of another app on the device. */
function webAddress(text: string | undefined): URL | null {
  try {
    const url = new URL(text ?? "");
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

const originOf = (url: string): string | undefined => webAddress(url)?.origin;

function connectedApp<C extends AppConnection>(connection: C, listed: ListedApp[]): ConnectedApp<C> {
  const address = webAddress(connection.url);
  const known = address ? listed.find(({ url }) => originOf(url) === address.origin) : undefined;
  const host = address?.host ?? connection.url ?? "";
  const name = known?.name || connection.name?.trim() || host || APPS_TEXT.unnamed;
  return { connection, name, host, url: known?.url ?? address?.origin, icon: known?.icon ?? connection.icon, letter: name.charAt(0).toUpperCase() };
}

/** What the Apps page shows. A connected app is only among the connected ones. */
export function appsOverview<C extends AppConnection>({ chainId, connections, addresses = XIAN_APP_ADDRESSES }: {
  /** The chain of the network in use, or undefined as long as the wallet does not know it. */
  chainId: string | undefined;
  connections: C[];
  addresses?: AppAddresses;
}): AppsOverview<C> {
  const here = addresses[chainId ?? ""] ?? {};
  const listed = XIAN_APPS.flatMap((app): ListedApp[] => {
    const url = here[app.id];
    return url ? [{ ...app, url }] : [];
  });
  const connected = connections.map((connection) => connectedApp(connection, listed));
  const others = listed.filter(({ url }) => !connected.some((app) => app.url === url));
  const nothing = chainId === undefined ? APPS_TEXT.unknownNetwork : APPS_TEXT.noApps;
  return {
    connected,
    apps: others.filter(({ forDevelopers }) => !forDevelopers),
    developers: others.filter(({ forDevelopers }) => forDevelopers),
    empty: connected.length + listed.length === 0 ? nothing : null
  };
}

/** The part of an auto-approval rule that a person reads. */
export interface AppRule {
  chainId: string;
  account?: string;
  /** The highest fee it runs with; a call that asks for more needs a yes. */
  maxChi?: string | number | bigint;
  methods: readonly string[];
  contract?: string;
  function?: string;
  label?: string;
  argumentScope?: "exact" | "any";
  expiresAt?: number;
  lastUsedAt?: number;
}

/** A rule in words. `broad` marks one that leaves the arguments to the app. Its account is named if the wallet has several. */
export function appRuleText(rule: AppRule, date: (time: number) => string, accounts: ReadonlyArray<{ name: string; publicKey?: string }> = []): { title: string; note: string; broad: boolean } {
  const call = rule.contract && rule.function && `${rule.contract}.${rule.function}`;
  const what = call || rule.label || rule.methods.map((method) => method.replace("xian_", "")).join(", ");
  const broad = rule.argumentScope === "any";
  const note = [
    broad ? "Any arguments" : "These exact arguments",
    rule.maxChi !== undefined && `Up to ${rule.maxChi} chi`,
    accounts.length > 1 && `With ${accounts.find(({ publicKey }) => publicKey === rule.account)?.name ?? "another account"}`,
    `On ${rule.chainId}`,
    rule.expiresAt ? `Until ${date(rule.expiresAt)}` : "No end date",
    rule.lastUsedAt && `Last used ${date(rule.lastUsedAt)}`
  ].filter(Boolean).join(" · ");
  return { title: `Runs ${what} without asking`, note, broad };
}
