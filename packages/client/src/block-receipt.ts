import { base64ToBytes } from "./encoding.js";
import { RpcError } from "./errors.js";
import { asRecord, isResultCode, rpcFields } from "./rpc-response.js";
import { hashSubmittedTransaction } from "./transaction.js";

type ReadRpc = (path: string) => Promise<Record<string, unknown>>;

function blockTransactions(block: Record<string, unknown>, height: number): string[] {
  const { txs } = asRecord(block.data);
  if (!Array.isArray(txs) || txs.some((tx) => typeof tx !== "string" || !tx)) {
    throw new RpcError("Block transactions are unavailable", { height });
  }
  return txs;
}

export class BlockReceiptLookup {
  private nextHeight: number | undefined;

  constructor(private readonly read: ReadRpc, private readonly hash: string) {}

  async find(): Promise<Record<string, unknown> | undefined> {
    const status = asRecord((await this.read("/status")).result);
    const syncInfo = asRecord(status.sync_info);
    const tip = Number(syncInfo.latest_block_height);
    if (!Number.isSafeInteger(tip) || tip < 1) return;
    const earliest = Number(syncInfo.earliest_block_height);
    this.nextHeight = Math.max(
      this.nextHeight ?? tip - 7, Number.isSafeInteger(earliest) ? earliest : 1, 1
    );
    while (this.nextHeight <= tip) {
      const result = await this.readBlock(this.nextHeight);
      if (result !== undefined) return result;
      this.nextHeight += 1;
    }
  }

  private async readBlock(height: number): Promise<Record<string, unknown> | undefined> {
    const targetHeight = String(height);
    const response = asRecord((await this.read("/block?height=" + height)).result);
    const block = rpcFields(response.block);
    if (String(rpcFields(block.header).height) !== targetHeight) {
      throw new RpcError("Block response height does not match the requested height", { height });
    }
    const txs = blockTransactions(block, height);
    const index = txs.findIndex((tx) => hashSubmittedTransaction(base64ToBytes(tx)) === this.hash);
    if (index < 0) return;
    const results = asRecord((await this.read("/block_results?height=" + height)).result);
    if (String(results.height) !== targetHeight) {
      throw new RpcError("Block results height does not match the requested height", { height });
    }
    const items = results.txs_results;
    const txResult: unknown = Array.isArray(items) ? items[index] : undefined;
    if (!isResultCode(rpcFields(txResult).code)) {
      throw new RpcError("Transaction execution results are unavailable", { height, index, hash: this.hash });
    }
    return { result: {
      hash: this.hash, height: targetHeight, index, tx: txs[index], tx_result: txResult
    } };
  }
}
