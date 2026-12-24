import { XianProviderError, type WalletConnectXianProvider } from "@xian-tech/provider";

import type { PendingSession, WalletQuestion } from "./wallet-connection.js";

const WALLET_APP = "xianwallet://";
/** Read by the WalletConnect client: the app to open for each request, on the same device. */
const DEEP_LINK_KEY = "WALLETCONNECT_DEEPLINK_CHOICE";

/** Sites theme the dialog through the --xian-connect-* properties; it follows their color scheme otherwise. */
const STYLE = `
dialog {
  --surface: var(--xian-connect-surface, Canvas);
  --text: var(--xian-connect-text, CanvasText);
  --muted: var(--xian-connect-muted, color-mix(in srgb, var(--text) 68%, var(--surface)));
  --line: var(--xian-connect-line, color-mix(in srgb, var(--text) 18%, var(--surface)));
  --radius: var(--xian-connect-radius, 12px);
  box-sizing: border-box;
  width: min(23rem, calc(100vw - 2rem));
  max-height: calc(100dvh - 2rem);
  padding: 1.25rem;
  overflow: auto;
  color: var(--text);
  font: 0.9375rem/1.45 var(--xian-connect-font, system-ui, sans-serif);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 24px 64px rgb(0 0 0 / 32%);
}
dialog::backdrop { background: rgb(0 0 0 / 55%); }
header { display: flex; align-items: center; gap: 0.25rem; margin-bottom: 0.875rem; }
h2 { flex: 1; margin: 0; font-size: 1.0625rem; font-weight: 650; }
p { margin: 0; color: var(--muted); }
button, a.open {
  box-sizing: border-box;
  min-height: 2.75rem;
  padding: 0 0.875rem;
  color: inherit;
  font: inherit;
  font-weight: 600;
  background: none;
  border: 1px solid var(--line);
  border-radius: calc(var(--radius) * 0.7);
  cursor: pointer;
}
button:hover { border-color: var(--muted); }
:focus-visible { outline: 2px solid var(--xian-connect-accent, currentColor); outline-offset: 2px; }
.icon { width: 2.75rem; padding: 0; font-size: 1.125rem; font-weight: 400; border-color: transparent; }
.back { margin-left: -0.75rem; }
.close { margin-right: -0.75rem; }
.choices { display: grid; gap: 0.625rem; }
.choices button { padding: 0.75rem 0.875rem; text-align: left; }
.choices span { display: block; color: var(--muted); font-weight: 400; }
.code { display: grid; gap: 0.875rem; }
svg {
  box-sizing: border-box;
  width: 100%;
  max-width: 17rem;
  margin-inline: auto;
  padding: 0.875rem;
  background: #fff;
  border-radius: calc(var(--radius) * 0.7);
  shape-rendering: crispEdges;
}
.actions { display: flex; gap: 0.625rem; }
.actions > * { flex: 1; }
a.open {
  display: none;
  align-items: center;
  justify-content: center;
  color: var(--xian-connect-accent-text, var(--surface));
  text-decoration: none;
  background: var(--xian-connect-accent, var(--text));
  border-color: transparent;
}
.failed { color: var(--text); }
a.get { display: block; margin-top: 0.875rem; color: var(--muted); }
@media (pointer: coarse) and (max-width: 40rem) {
  a.open { display: flex; }
  svg, .scan { display: none; }
}
@media (pointer: fine), (min-width: 40.01rem) {
  .same-device { display: none; }
}
`;

type Child = Node | string;

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  properties: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

function qrCode(code: boolean[][]): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${code.length} ${code.length}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "WalletConnect code");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", code.flatMap((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : "")).join(""));
  path.setAttribute("fill", "#000");
  svg.append(path);
  return svg;
}

/** Remember to open the wallet app for requests, or forget it. */
function openWalletForRequests(open: boolean): void {
  try {
    if (open) localStorage.setItem(DEEP_LINK_KEY, JSON.stringify({ href: WALLET_APP, name: "Xian Wallet" }));
    else localStorage.removeItem(DEEP_LINK_KEY);
  } catch {
    // Without storage the user opens the wallet for each request.
  }
}

export class ConnectionClosedError extends XianProviderError {
  constructor() {
    super(4001, "You closed the wallet connection.");
  }
}

/** Ask which wallet to connect. Rejects with ConnectionClosedError when the user closes the dialog. */
export function askForWallet(
  { hasExtension, pair }: WalletQuestion,
  { walletUrl }: { walletUrl?: string } = {}
): Promise<"extension" | WalletConnectXianProvider> {
  return new Promise((resolve, reject) => {
    let shown: PendingSession | undefined;
    let step = 0;
    const heading = element("h2", { id: "title" }, "Connect a wallet");
    const back = element("button", { type: "button", className: "icon back", ariaLabel: "Back", onclick: () => showChoices() }, "←");
    const close = element("button", { type: "button", className: "icon close", ariaLabel: "Close", onclick: () => dialog.close() }, "✕");
    const body = element("div");
    const dialog = element("dialog", {}, element("header", {}, back, heading, close), body);
    dialog.setAttribute("aria-labelledby", "title");
    if (walletUrl) {
      dialog.append(element("a", { className: "get", href: walletUrl, target: "_blank", rel: "noreferrer" }, "Get the Xian wallet"));
    }

    const withdraw = () => { step += 1; shown?.cancel(); shown = undefined; };
    const finish = () => { dialog.onclose = null; host.remove(); };
    const answer = (wallet: "extension" | WalletConnectXianProvider) => { finish(); resolve(wallet); };

    function showChoices() {
      withdraw();
      back.hidden = true;
      const choice = (name: string, hint: string, onclick: () => void) =>
        element("button", { type: "button", onclick }, name, element("span", {}, hint));
      body.replaceChildren(element("div", { className: "choices" },
        choice("Browser extension", "The Xian wallet in this browser", () => answer("extension")),
        choice("Wallet on your phone", "Or any wallet that uses WalletConnect", () => void showCode())
      ));
    }

    function showFailure(error: unknown) {
      body.replaceChildren(element("div", { className: "code" },
        element("p", { className: "failed", role: "alert" }, error instanceof Error ? error.message : String(error)),
        element("button", { type: "button", onclick: () => void showCode() }, "Try again")
      ));
    }

    async function showCode() {
      withdraw();
      const mine = step;
      back.hidden = !hasExtension;
      openWalletForRequests(false);
      body.replaceChildren(element("p", { role: "status" }, "Making a code…"));
      try {
        const pending = await pair();
        if (mine !== step) return pending.cancel();
        shown = pending;
        body.replaceChildren(codeView(pending));
        const wallet = await pending.approved;
        if (mine === step) answer(wallet);
      } catch (error) {
        if (mine === step) showFailure(error);
      }
    }

    function codeView({ uri, code }: PendingSession) {
      const copy = element("button", {
        type: "button",
        onclick: () => void navigator.clipboard.writeText(uri).then(() => { copy.textContent = "Copied"; })
      }, "Copy link");
      return element("div", { className: "code" },
        element("p", { className: "scan" }, "Open the Xian wallet on your phone, go to Apps and scan this code."),
        element("p", { className: "same-device" }, "Open the Xian wallet on this phone, or copy the link into another one."),
        qrCode(code),
        element("div", { className: "actions" },
          element("a", {
            className: "open",
            href: `${WALLET_APP}wc?uri=${encodeURIComponent(uri)}`,
            onclick: () => openWalletForRequests(true)
          }, "Open wallet"),
          copy),
        element("p", { role: "status" }, "Waiting for your wallet to approve…")
      );
    }

    const host = element("div");
    const root = host.attachShadow({ mode: "open" });
    const style = new CSSStyleSheet();
    style.replaceSync(STYLE);
    root.adoptedStyleSheets = [style];
    root.append(dialog);
    dialog.onclick = (event) => { if (event.target === dialog) dialog.close(); };
    dialog.onclose = () => {
      withdraw();
      finish();
      reject(new ConnectionClosedError());
    };
    document.body.append(host);
    dialog.showModal();
    if (hasExtension) showChoices();
    else void showCode();
  });
}
