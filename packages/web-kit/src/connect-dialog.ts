import { XianProviderError, type WalletConnectXianProvider } from "@xian-tech/provider";

import type { PendingSession, WalletQuestion } from "./wallet-connection.js";

const WALLET_APP = "xianwallet://";
/** Read by the WalletConnect client: the app to open for each request, on the same device. */
const DEEP_LINK_KEY = "WALLETCONNECT_DEEPLINK_CHOICE";

/** Reown's terms ask for this notice and a copy of the license; bundlers and pages serve the file next to the code. */
const NOTICE = "Portions © 2025 Reown, Inc. All Rights Reserved";
const LICENSES = new URL("./walletconnect-client.LICENSES.txt", import.meta.url).href;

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
  animation: enter 0.2s cubic-bezier(0.2, 0.8, 0.2, 1);
}
dialog::backdrop { background: rgb(0 0 0 / 55%); animation: appear 0.2s; }
@keyframes enter { from { opacity: 0; transform: translateY(0.5rem) scale(0.98); } }
@keyframes appear { from { opacity: 0; } }
@keyframes wait { 50% { opacity: 0.35; } }
header { display: flex; align-items: center; gap: 0.25rem; margin-bottom: 0.875rem; }
h2 { flex: 1; margin: 0; font-size: 1.0625rem; font-weight: 650; }
p { margin: 0; color: var(--muted); }
button, .open {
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
button:hover:enabled { border-color: var(--muted); }
button:disabled, .open:not([href]) { opacity: 0.5; cursor: default; }
.primary, .primary:hover:enabled {
  color: var(--xian-connect-accent-text, var(--surface));
  text-decoration: none;
  background: var(--xian-connect-accent, var(--text));
  border-color: transparent;
}
:focus-visible { outline: 2px solid var(--xian-connect-accent, currentColor); outline-offset: 2px; }
.icon { width: 2.75rem; padding: 0; font-size: 1.125rem; font-weight: 400; border-color: transparent; }
[hidden] { display: none !important; }
.back { margin-left: -0.75rem; }
.close { margin-right: -0.75rem; }
.choices { display: grid; gap: 0.625rem; }
.choices button { display: flex; align-items: center; gap: 0.875rem; padding: 0.75rem 0.875rem; text-align: left; }
.choices small { display: block; color: var(--muted); font-size: 0.875rem; font-weight: 400; }
.choices svg { flex: none; width: 1.5rem; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.code { display: grid; gap: 0.875rem; }
.qr {
  box-sizing: border-box;
  width: 100%;
  max-width: 17rem;
  aspect-ratio: 1;
  margin-inline: auto;
  padding: 0.875rem;
  background: #fff;
  border: 1px solid var(--line);
  border-radius: calc(var(--radius) * 0.7);
  shape-rendering: crispEdges;
}
svg.qr { animation: appear 0.25s; }
div.qr { background: color-mix(in srgb, var(--text) 8%, var(--surface)); animation: wait 1.4s ease-in-out infinite; }
.actions { display: flex; gap: 0.625rem; }
.actions > * { flex: 1; }
.open { display: none; align-items: center; justify-content: center; }
.waiting { display: flex; align-items: center; gap: 0.625rem; }
.waiting::before {
  width: 0.5rem;
  height: 0.5rem;
  background: var(--xian-connect-accent, var(--text));
  border-radius: 50%;
  content: "";
  animation: wait 1.4s ease-in-out infinite;
}
.failed { color: var(--text); }
footer { margin-top: 1rem; padding-top: 0.875rem; color: var(--muted); border-top: 1px solid var(--line); }
footer a { color: inherit; }
.get { display: inline-block; font-weight: 600; }
.notice { display: block; font-size: 0.75rem; text-decoration: none; }
p + .notice { margin-top: 0.5rem; }
.notice:hover { text-decoration: underline; }
@media (pointer: coarse) and (max-width: 40rem) {
  .open { display: flex; }
  .qr, .scan { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  dialog, dialog::backdrop, .qr, .waiting::before { animation: none !important; }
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

function drawing(size: number, d: string, attributes: Record<string, string>): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [name, value] of Object.entries({ viewBox: `0 0 ${size} ${size}`, ...attributes })) svg.setAttribute(name, value);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

const icon = (d: string) => drawing(24, d, { "aria-hidden": "true" });
const BROWSER = "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 9h18M6.5 6.5h.01M9.5 6.5h.01";
const PHONE = "M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM11 18.5h2";

function qrCode(code: boolean[][]): SVGSVGElement {
  const dots = code.flatMap((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : "")).join("");
  return drawing(code.length, dots, { class: "qr", role: "img", "aria-label": "WalletConnect code" });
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

const choice = (picture: string, name: string, hint: string, onclick: () => void) =>
  element("button", { type: "button", onclick }, icon(picture), element("span", {}, name, element("small", {}, hint)));

function notices(walletUrl?: string): HTMLElement {
  const elsewhere = { target: "_blank", rel: "noreferrer" };
  const footer = element("footer", {}, element("a", { className: "notice", href: LICENSES, ...elsewhere }, NOTICE));
  if (walletUrl) {
    footer.prepend(element("p", {}, "No wallet yet? ", element("a", { className: "get", href: walletUrl, ...elsewhere }, "Get the Xian wallet")));
  }
  return footer;
}

/** The code, or its place while it is made, so the dialog does not jump. */
function codeView(pending?: PendingSession) {
  const open = element("a", { className: "open primary" }, "Open wallet");
  const copy = element("button", { type: "button", disabled: !pending }, "Copy link");
  if (pending) {
    open.href = `${WALLET_APP}wc?uri=${encodeURIComponent(pending.uri)}`;
    open.onclick = () => openWalletForRequests(true);
    copy.onclick = () => void navigator.clipboard.writeText(pending.uri).then(() => { copy.textContent = "Copied"; });
  }
  return element("div", { className: "code" },
    element("p", { className: "scan" }, "Open the Xian wallet on your phone, go to Apps and scan this code."),
    element("p", { className: "same-device" }, "Open the Xian wallet on this phone, or copy the link into another one."),
    pending ? qrCode(pending.code) : element("div", { className: "qr" }),
    element("div", { className: "actions" }, open, copy),
    element("p", { className: "waiting", role: "status" }, pending ? "Waiting for your wallet…" : "Making a code…")
  );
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
    const footer = notices(walletUrl);
    const dialog = element("dialog", {}, element("header", {}, back, heading, close), body, footer);
    dialog.setAttribute("aria-labelledby", "title");

    const withdraw = () => { step += 1; shown?.cancel(); shown = undefined; };
    const finish = () => { dialog.onclose = null; host.remove(); };
    const answer = (wallet: "extension" | WalletConnectXianProvider) => { finish(); resolve(wallet); };

    function showChoices() {
      withdraw();
      back.hidden = true;
      footer.hidden = true;
      body.replaceChildren(element("div", { className: "choices" },
        choice(BROWSER, "Browser extension", "The Xian wallet in this browser", () => answer("extension")),
        choice(PHONE, "Wallet on your phone", "Or any WalletConnect wallet", () => void showCode())
      ));
    }

    function showFailure(error: unknown) {
      body.replaceChildren(element("div", { className: "code" },
        element("p", { className: "failed", role: "alert" }, error instanceof Error ? error.message : String(error)),
        element("button", { type: "button", className: "primary", onclick: () => void showCode() }, "Try again")
      ));
    }

    async function showCode() {
      withdraw();
      const mine = step;
      back.hidden = !hasExtension;
      footer.hidden = false;
      openWalletForRequests(false);
      body.replaceChildren(codeView());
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
