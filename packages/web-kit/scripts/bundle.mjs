/**
 * Bundle the WalletConnect client into one file, so sites need none of its
 * packages, and build the wallet connection for pages without a build step.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const shared = {
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  metafile: true,
  legalComments: "none",
  define: { global: "globalThis" },
  logLevel: "warning"
};

const client = "src/walletconnect-client.ts";

rmSync("dist/walletconnect-client.js.map", { force: true });
rmSync("dist/standalone", { recursive: true, force: true });
const bundles = await Promise.all([
  build({
    ...shared,
    entryPoints: [client],
    outfile: "dist/walletconnect-client.js",
    allowOverwrite: true,
    external: ["@xian-tech/provider"]
  }),
  build({ ...shared, entryPoints: [client], outfile: "dist/standalone/walletconnect-client.js" }),
  build({
    ...shared,
    entryPoints: ["src/walletconnect.ts"],
    outfile: "dist/standalone/wallet-connection.js",
    external: ["./walletconnect-client.js"]
  })
]);

// Pages load these files as they are: name the client by its content, so a cached one never outlives an upgrade.
const connection = "dist/standalone/wallet-connection.js";
const version = createHash("sha256").update(readFileSync("dist/standalone/walletconnect-client.js")).digest("hex").slice(0, 12);
writeFileSync(connection, readFileSync(connection, "utf8").replace("walletconnect-client.js", `walletconnect-client.js?v=${version}`));

const OPEN = /^\(?(MIT|Apache-2\.0|0BSD|BSD-|ISC)/;
/** Reown's terms ask for this notice and a copy of the license wherever the client is used. */
const REOWN = "WALLETCONNECT COMMUNITY LICENSE AGREEMENT";
const REOWN_NOTICE = "Portions © 2025 Reown, Inc. All Rights Reserved";

/** The license text of every package whose code is in a bundle. */
function licenses(bundles) {
  const inputs = bundles.flatMap(({ metafile: { outputs } }) => Object.values(outputs))
    .flatMap(({ inputs }) => Object.entries(inputs))
    .filter(([path, { bytesInOutput }]) => bytesInOutput > 0 && path.includes("node_modules/"));
  const folders = new Set(inputs.map(([path]) => path.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)[0]));
  const users = new Map();
  for (const folder of [...folders].sort()) {
    const { name, version, license } = JSON.parse(readFileSync(`${folder}/package.json`, "utf8"));
    const file = readdirSync(folder).find((entry) => /^licen[sc]e/i.test(entry));
    const text = file ? readFileSync(`${folder}/${file}`, "utf8").replaceAll("\r\n", "\n").trim() : "";
    if (!OPEN.test(license ?? "") && !text.includes(REOWN)) throw new Error(`${name}@${version}: license ${license}`);
    const title = text.includes(REOWN) ? "WalletConnect Community License" : license;
    users.set(text, [...users.get(text) ?? [], `${name}@${version} (${title})`]);
  }
  return [REOWN_NOTICE, ...[...users].map(([text, names]) => `${names.join("\n")}\n\n${text}`.trim())]
    .join(`\n\n${"-".repeat(72)}\n\n`) + "\n";
}

const text = licenses(bundles);
writeFileSync("dist/walletconnect-client.LICENSES.txt", text);
writeFileSync("dist/standalone/walletconnect-client.LICENSES.txt", text);
