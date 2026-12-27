import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  AccountTransitionDraft,
  HybridAccountSigner,
  canonicalAccountJson,
  decryptAccountBackup,
  verifyAccountAuthorization
} from "../src/hybrid.js";
import { AccountVault, type AccountVaultState } from "../src/account-vault.js";
import { Ed25519Signer } from "../src/ed25519.js";
import { prepareTransaction } from "../src/transaction.js";
const seed = "23".repeat(32),
  sender = new Ed25519Signer(seed).address;
const password = "correct horse battery staple";
async function verified(epoch: number | bigint = 0) {
  const d = new AccountTransitionDraft("local-test", sender, epoch);
  for (const role of ["active", "recovery"] as const)
    await d.verifyBackup(role, await d.exportBackup(role, password), password);
  return d;
}
const payload = (d: AccountTransitionDraft, op = "enroll") => ({
  chain_id: "local-test",
  sender,
  nonce: 0,
  chi_supplied: 1000,
  contract: "_accounts",
  function: op,
  kwargs: { record: d.active.record }
});
describe("production account authorization", { timeout: 60000 }, () => {
  it("requires reopening both correct role backups and rejects mismatches", async () => {
    const d = new AccountTransitionDraft("local-test", sender, 0);
    expect(() => d.sign(payload(d), seed)).toThrow(/both/);
    const a = await d.exportBackup("active", password);
    await expect(d.verifyBackup("recovery", a, password)).rejects.toThrow();
    await expect(d.verifyBackup("active", a, "wrong password")).rejects.toThrow("That password is not right.");
    await d.verifyBackup("active", a, password);
    expect(d.ready).toBe(false);
    await d.verifyBackup("recovery", await d.exportBackup("recovery", password), password);
    const tx = d.sign(payload(d), seed);
    expect(tx.payload.sender).toBe(sender);
    expect(
      verifyAccountAuthorization(
        d.active.record.active,
        0,
        tx.payload,
        tx.metadata.auth!.active_proof!,
        "new_active"
      )
    ).toBe(true);
    expect(
      verifyAccountAuthorization(
        d.active.record.active,
        0,
        { ...tx.payload, nonce: 1 },
        tx.metadata.auth!.active_proof!,
        "new_active"
      )
    ).toBe(false);
  });
  it("restores spending and recovery without the old private key, retaining exact identity", async () => {
    const old = await verified(),
      next = await verified(1);
    const recovery = await decryptAccountBackup(
      await old.exportBackup("recovery", password),
      password
    );
    const tx = next.sign(payload(next, "recover"), recovery);
    expect(
      verifyAccountAuthorization(
        old.active.record.recovery,
        0,
        tx.payload,
        tx.metadata.auth!.signature,
        "authority"
      )
    ).toBe(true);
    expect(() => new HybridAccountSigner(recovery)).toThrow(/cannot spend/);
    const active = await decryptAccountBackup(
      await next.exportBackup("active", password),
      password
    );
    const spend = new HybridAccountSigner(active).signTransaction({
      payload: {
        ...payload(next),
        contract: "currency",
        function: "transfer",
        kwargs: { to: "a", amount: { __fixed__: "1.5" } }
      }
    });
    expect(spend.payload.sender).toBe(sender);
    expect(
      verifyAccountAuthorization(
        active.record.active,
        1,
        spend.payload,
        spend.metadata.auth!.signature
      )
    ).toBe(true);
    expect(() => new HybridAccountSigner(active).signMessage()).toThrow();
  });
  it("keeps uint64 epochs as canonical integer tokens", async () => {
    const d = await verified((1n << 64n) - 1n);
    const tx = new HybridAccountSigner(d.active).signTransaction({
      payload: {
        ...payload(d),
        contract: "currency",
        function: "transfer",
        kwargs: { to: "a", amount: 1 }
      }
    });
    expect(canonicalAccountJson(d.active.record)).toContain('"epoch":18446744073709551615');
    expect(prepareTransaction(tx).json).not.toContain("__big_int__");
    expect(() => new AccountTransitionDraft("local-test", sender, 1n << 64n)).toThrow();
  });
  it("persists before broadcast, survives timeout/restart, and activates only committed keys", async () => {
    let stored: AccountVaultState | null = null,
      record: unknown = null,
      readsFail = false;
    const client = {
      getChainId: async () => "local-test",
      getNonce: async () => 0,
      getState: async (_c: string, variable: string) => {
        if (readsFail) throw new Error("offline");
        return variable === "policy"
          ? { version: 1, enrollment_open: true, transition_chi: 1000 }
          : record;
      },
      broadcastTx: async () => {
        expect(stored!.pending).toHaveLength(1);
        throw new Error("timeout");
      }
    };
    const store = {
      load: async () => stored,
      save: async (v: AccountVaultState) => {
        stored = structuredClone(v);
      }
    };
    const vault = new AccountVault(store, client),
      draft = await vault.begin(sender, "enroll");
    await draft.verifyMasterBackup(await draft.exportMasterBackup(password), password);
    await expect(vault.submit(draft, "enroll", seed)).rejects.toThrow("timeout");
    const restarted = new AccountVault(store, client);
    expect(await restarted.reconcile(sender)).toBe("pending");
    expect(stored!.active).toHaveLength(0);
    record = draft.active.record;
    expect(await restarted.reconcile(sender)).toBe("active");
    expect(stored!.pending).toHaveLength(0);
    expect((await restarted.active(sender)).sender).toBe(sender);
    readsFail = true;
    await expect(
      restarted.sign({ payload: payload(draft) }, new Ed25519Signer(seed))
    ).rejects.toThrow("offline");
  });
  it("retains an archived candidate when a late broadcast commits", async () => {
    const draft = await verified();
    let record: unknown = null;
    let state: AccountVaultState = {
      version: 1,
      active: [],
      pending: [{ candidate: draft.active, transaction: draft.sign(payload(draft), seed) }]
    };
    const vault = new AccountVault(
      {
        load: async () => structuredClone(state),
        save: async (s) => {
          state = structuredClone(s);
        }
      },
      {
        getChainId: async () => "local-test",
        getNonce: async () => 1,
        getState: async () => record,
        broadcastTx: async () => {
          throw new Error("not used");
        }
      }
    );
    await vault.archivePending(sender);
    expect(state.pending).toHaveLength(0);
    expect(state.retained).toHaveLength(1);
    record = draft.active.record;
    expect(await vault.reconcile(sender)).toBe("active");
    expect((await vault.active(sender)).secret).toEqual(draft.active.secret);
  });
  it("uses a JSON-RPC body containing the exact ASCII-hex transaction bytes", async () => {
    const { XianClient } = await import("../src/client.js");
    const draft = await verified();
    const tx = draft.sign(payload(draft), seed);
    let called = false;
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn: async (url, options) => {
        called = true;
        expect(String(url)).toBe("http://127.0.0.1:26657/");
        const body = JSON.parse(options!.body as string);
        expect(body.method).toBe("broadcast_tx_sync");
        expect(atob(body.params.tx)).toBe(prepareTransaction(tx).rpcHex);
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { code: 0, hash: prepareTransaction(tx).txHash } }),
          { status: 200 }
        );
      }
    });
    expect((await client.broadcastTx(tx)).admission).toBe("accepted");
    expect(called).toBe(true);
  });
  it("rejects malformed registry RPC responses instead of interpreting them as a legacy account", async () => {
    const { XianClient } = await import("../src/client.js");
    for (const result of [
      {},
      { response: { value: "" } },
      { response: { value: btoa("invalid JSON") } }
    ]) {
      const client = new XianClient({
        rpcUrl: "http://127.0.0.1:26657",
        fetchFn: async () => new Response(JSON.stringify({ result }), { status: 200 })
      });
      await expect(client.getState("_accounts", "records", [sender])).rejects.toThrow();
    }
  });
  it("reads whether the network lists an old address, and refuses other answers", async () => {
    const { XianClient } = await import("../src/client.js");
    const read = (value: string) => new XianClient({
      rpcUrl: "http://127.0.0.1:26657",
      fetchFn: async () => new Response(JSON.stringify({ result: { response: { code: 0, value } } }), { status: 200 })
    }).getState("_accounts", "legacy", [sender]);
    expect(await read(btoa("True"))).toBe(true);
    expect(await read("AA==")).toBe(null);
    for (const value of ["", btoa("False"), btoa("something")]) await expect(read(value)).rejects.toThrow(/registry/);
  });
  it("does not broadcast if durable storage fails", async () => {
    const d = await verified();
    let calls = 0;
    const v = new AccountVault(
      {
        load: async () => null,
        save: async () => {
          throw new Error("disk full");
        }
      },
      {
        getChainId: async () => "local-test",
        getNonce: async () => 0,
        getState: async (_, key) =>
          key === "policy" ? { version: 1, enrollment_open: true, transition_chi: 1000 } : null,
        broadcastTx: async () => {
          calls++;
          throw new Error("unexpected");
        }
      }
    );
    await expect(v.submit(d, "enroll", seed)).rejects.toThrow("disk full");
    expect(calls).toBe(0);
  });
  it.skipIf(!process.env.XIAN_ACCOUNT_PYTHON)(
    "interoperates with the production Python verifier",
    async () => {
      const d = await verified(),
        tx = d.sign(payload(d), seed);
      const code = `import sys,json\nfrom xian_accounts.hybrid import AccountRecord,verify,enrollment_transcript\nfrom nacl.signing import VerifyKey\nt=json.load(sys.stdin);p=t['payload'];a=t['metadata']['auth'];r=AccountRecord.from_dict(p['kwargs']['record']);m=json.dumps(p,ensure_ascii=False,sort_keys=True,separators=(',',':')).encode()\nVerifyKey(bytes.fromhex(p['sender'])).verify(enrollment_transcript(m),bytes.fromhex(a['signature']))\nassert verify(r.active,r.epoch,m,bytes.fromhex(a['active_proof']),role='new_active')\nassert verify(r.recovery,r.epoch,m,bytes.fromhex(a['recovery_proof']),role='new_recovery')\nprint('ok')`;
      const next = await verified(1);
      const recoveryTx = next.sign(payload(next, "recover"), d.recovery);
      const rotationTx = next.sign(payload(next, "rotate"), d.recovery);
      const spend = new HybridAccountSigner(next.active).signTransaction({
        payload: {
          ...payload(next),
          contract: "currency",
          function: "transfer",
          kwargs: { to: "ff".repeat(32), amount: 1 }
        }
      });
      const { XianAccount } = await import("../src/account-master.js");
      const fresh = XianAccount.generate();
      const call = (nonce: number) => ({payload: {...spend.payload, sender: fresh.address, nonce, kwargs: {amount:2n**80n}}});
      const opening = fresh.signTransaction(call(0));
      const strict = fresh.onChain("local-test").forRecord(fresh.record).signTransaction(call(1));
      const nodeCode = `import sys,json,base64
from xian.account_registry import AccountRegistry
from xian_accounts.hybrid import OPENING_TAG,parse_opening
from xian.utils.tx import decode_and_validate_transaction_static_bytes
class Driver:
 def __init__(self,version):
  policy={'version':version,'transition_chi':1000}
  if version==1: policy['enrollment_open']=True
  self.data={b'_accounts.policy':json.dumps(policy).encode()}
 def committed_storage(self): return (self.data,None)
for scenario in json.load(sys.stdin):
 d=Driver(scenario['policy'])
 for wire in scenario['txs']:
  raw=base64.b64decode(wire,validate=True)
  tx=decode_and_validate_transaction_static_bytes(raw,chain_id='local-test',account_registry=AccountRegistry(d,'local-test'))
  p=tx['payload']
  if raw.startswith(OPENING_TAG): d.data[('_accounts.records:'+p['sender']).encode()]=json.dumps(parse_opening(raw)[0].to_dict()).encode()
  if p['contract']=='_accounts': d.data[('_accounts.records:'+p['sender']).encode()]=json.dumps(p['kwargs']['record']).encode()
 for wire in scenario['reject']:
  try: decode_and_validate_transaction_static_bytes(base64.b64decode(wire),chain_id='local-test',account_registry=AccountRegistry(d,'local-test'))
  except Exception: continue
  raise AssertionError('wrong policy or damaged signature accepted')
print('ok')`;
      const expanded = { ...strict, metadata: {...strict.metadata, tx_format:"xian_account_v1" as const} };
      const compact = { ...spend, metadata: {...spend.metadata, tx_format:"xian_account_v2" as const} };
      const damaged = Buffer.from(prepareTransaction(strict).rpcBase64, "base64");
      damaged[200] ^= 1;
      expect(
        execFileSync(process.env.XIAN_ACCOUNT_PYTHON!, ["-c", nodeCode], {
          input: JSON.stringify([
            { policy:1, txs:[tx,recoveryTx,spend].map(t=>prepareTransaction(t).rpcBase64),
              reject:[prepareTransaction(compact as typeof spend).rpcBase64] },
            { policy:1, txs:[tx,rotationTx,spend].map(t=>prepareTransaction(t).rpcBase64), reject:[] },
            { policy:2, txs:[opening,strict].map(t=>prepareTransaction(t).rpcBase64),
              reject:[prepareTransaction(expanded as typeof strict).rpcBase64, damaged.toString("base64")] },
          ]), encoding: "utf8"
        }).trim()
      ).toBe("ok");
      expect(
        execFileSync(process.env.XIAN_ACCOUNT_PYTHON!, ["-c", code], {
          input: canonicalAccountJson(tx),
          encoding: "utf8"
        }).trim()
      ).toBe("ok");
    }
  );
});

it("rejects a substituted payload, incomplete authorization, or mixed legacy and hybrid metadata", async () => {
  const { XianClient } = await import("../src/client.js");
  const client = new XianClient({rpcUrl:"http://127.0.0.1:26657"});
  const p = {sender, chain_id:"local-test", contract:"currency", function:"transfer",
    nonce:0, chi_supplied:100, kwargs:{amount:1}};
  const auth = {scheme:"ed25519_ml_dsa_65_v1", signature:"00".repeat(3401)};
  for (const signed of [
    {payload:{...p, nonce:1}, metadata:{signature:"00".repeat(64)}},
    {payload:p, metadata:{tx_format:"xian_account_v1",auth:{...auth, signature:"00"}}},
    {payload:p, metadata:{tx_format:"xian_account_v1",auth, signature:"00".repeat(64)}},
  ]) {
    const signer = { getAddress: () => sender, signMessage: () => {throw Error("fallback")},
      signTransaction: () => signed as import("../src/types.js").XianSignedTransaction };
    await expect(client.signTx({payload:p}, signer)).rejects.toThrow();
  }
});

it("hashes and restores the exact strict binary transaction, and requires a known spend policy", async () => {
  const { XianAccount } = await import("../src/account-master.js");
  const { decodeSubmittedTransaction } = await import("../src/transaction.js");
  const { backup } = XianAccount.generate().onChain("local-test");
  const p = {sender:backup.sender,chain_id:"local-test",contract:"currency",function:"transfer",
    nonce:0,chi_supplied:100,kwargs:{amount:1}};
  const tx = new HybridAccountSigner(backup).forRecord(backup.record).signTransaction({payload:p});
  expect(tx.metadata.tx_format).toBe("xian_account_v2");
  const wire = prepareTransaction(tx);
  const raw = Buffer.concat([Buffer.from("XIAN\x01"), Buffer.from(tx.metadata.auth!.signature,"hex"),
    Buffer.from(canonicalAccountJson(p))]);
  expect(wire.rpcBase64).toBe(raw.toString("base64"));
  expect(decodeSubmittedTransaction(raw,"xian_vm_v2")).toEqual(tx);
  for (const bad of [raw.subarray(0,20), Buffer.concat([raw,Buffer.from(" ")])]) {
    expect(() => decodeSubmittedTransaction(bad,"xian_vm_v2")).toThrow();
  }
  const old = {...backup};
  delete old.policy_version;
  expect(() => new HybridAccountSigner(old).signTransaction({payload:p})).toThrow(/policy/);
  expect(new HybridAccountSigner(old,1).signTransaction({payload:p}).metadata.tx_format).toBe("xian_account_v1");
});

it("posts the canonical pay bytes and restores the original signed call", async () => {
  const { XianClient } = await import("../src/client.js");
  const { XianAccount } = await import("../src/account-master.js");
  const { decodeSubmittedTransaction } = await import("../src/transaction.js");
  const { backup } = XianAccount.generate().onChain("local-test");
  const record = Buffer.alloc(97241);
  record.write("XMP1\x02");
  const p = {sender:backup.sender,chain_id:"local-test",contract:"con_native_shielded_pool",function:"pay",
    nonce:0,chi_supplied:44000,kwargs:{record:record.toString("base64")}};
  const tx = new HybridAccountSigner(backup).forRecord(backup.record).signTransaction({payload:p});
  const wire = prepareTransaction(tx);
  const prefix = Buffer.concat([Buffer.from("XIAN\x01"), Buffer.from(tx.metadata.auth!.signature,"hex")]);
  const expected = Buffer.concat([prefix,record,Buffer.from(canonicalAccountJson({...p,kwargs:{record:""}}))]);
  expect(wire.rpcHex.length).toBe(expected.length * 2);
  expect(wire.rpcHex).toBe(expected.toString("hex"));
  expect(decodeSubmittedTransaction(expected,"xian_vm_v2")).toEqual(tx);
  for (const bad of [Buffer.concat([prefix, Buffer.from(canonicalAccountJson(p))]),expected.subarray(0,-1),
      Buffer.concat([prefix,record,Buffer.from(canonicalAccountJson({...p,function:"deposit",kwargs:{record:""}}))])])
    expect(() => decodeSubmittedTransaction(bad,"xian_vm_v2")).toThrow();
  let called = false;
  const client = new XianClient({rpcUrl:"http://node",fetchFn:async (url,options)=>{
    expect(String(url)).toBe("http://node/broadcast_tx_sync");
    expect(new Headers(options?.headers).get("content-type")).toBe("application/octet-stream");
    expect(Buffer.from(options?.body as Uint8Array).equals(expected)).toBe(true);
    called=true;
    return Response.json({result:{code:0,hash:wire.txHash}});
  }});
  await client.broadcastTx(tx,{mode:"checktx"});
  expect(called).toBe(true);
});
