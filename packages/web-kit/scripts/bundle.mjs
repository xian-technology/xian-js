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

/** The license text of every package whose code is in a bundle. */
function licenses(bundles) {
  const inputs = bundles.flatMap(({ metafile: { outputs } }) => Object.values(outputs))
    .flatMap(({ inputs }) => Object.entries(inputs))
    .filter(([path, { bytesInOutput }]) => bytesInOutput > 0 && path.includes("node_modules/"));
  const folders = new Set(inputs.map(([path]) => path.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)[0]));
  return [...folders].sort().map((folder) => {
    const { name, version, license } = JSON.parse(readFileSync(`${folder}/package.json`, "utf8"));
    if (!/^\(?(MIT|Apache-2\.0|0BSD|BSD-|ISC)/.test(license ?? "")) throw new Error(`${name}@${version}: license ${license}`);
    const file = readdirSync(folder).find((entry) => /^licen[sc]e/i.test(entry));
    return `${name}@${version} (${license})\n\n${file ? readFileSync(`${folder}/${file}`, "utf8").trim() : ""}`.trim();
  }).join(`\n\n${"-".repeat(72)}\n\n`) + "\n";
}

const text = licenses(bundles);
writeFileSync("dist/walletconnect-client.LICENSES.txt", text);
writeFileSync("dist/standalone/LICENSES.txt", text);
