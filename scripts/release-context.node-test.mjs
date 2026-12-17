import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  chromeExtensionVersion,
  loadManifest,
  policyForRoot,
  releaseVersionFromTag,
  validateManifest,
  verifyComponentLock,
  verifySelfVersions,
} from "./release-context.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const policy = policyForRoot(root);

test("checked-in release manifest and component lock versions agree", () => {
  const manifest = loadManifest(root);
  const component = validateManifest(manifest, policy);
  verifyComponentLock(root, policy, component);
});

test("compiler releases require the exact npm tarball and integrity", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "xian-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const component = validateManifest(loadManifest(root), policy);
  const name = "@xian-tech/compiler";
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json")));
  const lock = JSON.parse(readFileSync(resolve(root, "package-lock.json")));
  const path = `node_modules/${name}`;
  const { version } = component.packages[name];
  const entry = lock.packages[path];
  function reject(packageJson, packageLock) {
    writeFileSync(resolve(dir, "package.json"), JSON.stringify(packageJson));
    writeFileSync(resolve(dir, "package-lock.json"), JSON.stringify(packageLock));
    assert.throws(() => verifyComponentLock(dir, policy, component), /exact npm/);
  }
  reject({}, lock);
  reject({ devDependencies: { [name]: `^${version}` } }, lock);
  reject(pkg, {});
  for (const invalid of [
    undefined,
    { ...entry, version: "0.0.0" },
    { ...entry, resolved: "file:../compiler" },
    { ...entry, integrity: undefined },
  ]) {
    reject(pkg, { packages: { [path]: invalid } });
  }
});

test("sibling source locks still require the expected package name and version", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "xian-sibling-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const name = "@xian-tech/client";
  const version = "1.0.0";
  const path = "packages/client/package.json";
  const component = { packages: { [name]: { path, version } } };
  function check(entry) {
    const packages = entry && { "../xian-js/packages/client": entry };
    writeFileSync(resolve(dir, "package-lock.json"), JSON.stringify({ packages }));
    verifyComponentLock(dir, { component: "xian-js" }, component);
  }
  check({ name, version });
  assert.throws(() => check(undefined), /missing pinned component/);
  assert.throws(() => check({ name, version: "2.0.0" }), /expected @xian-tech/);
  assert.throws(() => check({ name: "wrong", version }), /expected @xian-tech/);
});

test("manifest rejects a floating component ref", () => {
  const manifest = structuredClone(loadManifest(root));
  manifest.components[policy.component].ref = "main";
  assert.throws(() => validateManifest(manifest, policy), /40-character commit SHA/);
});

test("manifest rejects missing component package authority", () => {
  const manifest = structuredClone(loadManifest(root));
  const [name] = Object.keys(manifest.components[policy.component].packages);
  delete manifest.components[policy.component].packages[name];
  assert.throws(() => validateManifest(manifest, policy), /packages.*keys must be exactly/);
});

test("release tags use the accepted strict version grammar", () => {
  assert.equal(releaseVersionFromTag("v1.2.3"), "1.2.3");
  assert.equal(releaseVersionFromTag("v1.2.3-beta.4"), "1.2.3-beta.4");
  assert.throws(() => releaseVersionFromTag("v1.2"), /release tag must match/);
  assert.throws(() => releaseVersionFromTag("v1.2.3-preview.1"), /release tag must match/);
});

test("self package and lock versions agree", () => {
  const packageVersion = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;
  verifySelfVersions(root, policy, packageVersion);
});

test("Chrome extension release versions remain deterministic", () => {
  assert.equal(chromeExtensionVersion("1.2.3"), "1.2.3.65535");
  assert.equal(chromeExtensionVersion("1.2.3-beta.4"), "1.2.3.20004");
});
