import { RpcError } from "./errors.js";
import { fixed, fixedValueText } from "./numeric.js";
import type { XianContractEventMessage, XianWatchEventFilter } from "./types.js";

function quote(text: string): string {
  return "'" + text.replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'";
}

function name(text: string): string {
  if (typeof text !== "string" || !text.trim())
    throw new TypeError("event and field names must be nonempty strings");
  return text !== "contract" && /^[A-Za-z0-9_]+$/.test(text) ? text : quote(text);
}

function literal(value: unknown): string {
  if (typeof value === "boolean") return value ? "'True'" : "'False'";
  if (typeof value === "string" || typeof value === "bigint" || Number.isSafeInteger(value))
    return quote(String(value));
  // The node indexes decimals by their canonical plain text.
  const decimal = fixedValueText(value);
  if (decimal !== undefined && Object.keys(value as object).length === 1)
    return quote(fixed(decimal).__fixed__);
  throw new TypeError("expected indexed attribute text, safe integer, bigint, boolean or fixed decimal");
}

export function nativeSubscription({ contract, event, filters = {} }: XianWatchEventFilter) {
  if (!event || typeof contract !== "string" || !contract.trim())
    throw new TypeError("native subscriptions require a contract and event");
  if (
    !filters ||
    typeof filters !== "object" ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(filters)) ||
    Object.keys(filters).length > 3
  )
    throw new TypeError("filters must map up to three indexed names to values");
  const prefix = name(event) + ".";
  const query = [
    "xian.event='Tx'",
    prefix + "contract=" + quote(contract),
    ...Object.entries(filters).map(([key, value]) => prefix + name(key) + "=" + literal(value))
  ].join(" AND ");
  const request = { jsonrpc: "2.0", method: "subscribe", id: 1, params: { query } };
  if (new TextEncoder().encode(JSON.stringify(request)).length > 32 * 1024)
    throw new RangeError("event subscription exceeds node request size");
  return {
    subscribeMessage: request,
    decode: (message: unknown) => nativeEvents(message, contract, event)
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function attributes(entry: unknown) {
  if (!record(entry) || !Array.isArray(entry.attributes)) return undefined;
  const [header] = entry.attributes;
  // State writes have no indexed contract header and no receipt event index.
  if (header?.key !== "contract" || header.index !== true) return undefined;
  return { event: entry.type, attrs: entry.attributes };
}

function transactionNotification(message: unknown) {
  if (!record(message) || message.id !== 1) return undefined;
  if (record(message.error))
    throw new RpcError(String(message.error.message ?? "event subscription failed"), message.error);
  const data = record(message.result) && message.result.data;
  if (!record(data) || data.type !== "xian/event/Tx") return undefined;
  if (!record(data.value)) throw new RpcError("missing event notification value");
  return matchingEvents(data.value.TxResult);
}

function nativeEvents(
  message: unknown,
  contract: string,
  event: string
): XianContractEventMessage[] {
  const match = transactionNotification(message);
  if (!match) return [];
  const { entries, indexes } = match;
  return indexes.map((index) => {
    const entry = entries[index];
    if (!entry || entry.event !== event || entry.attrs[0].value !== contract)
      throw new RpcError("invalid matching event index");
    const [, signer, caller, ...fields] = entry.attrs;
    return {
      type: "contract_event",
      contract,
      event,
      signer: signer.value,
      caller: caller.value,
      data: Object.fromEntries(fields.map(({ key, value }) => [key, value]))
    };
  });
}

function matchingEvents(tx: unknown) {
  if (!record(tx) || !record(tx.result) || !Array.isArray(tx.result.events))
    throw new RpcError("missing transaction events");
  const indexes = tx.matchedEventIndexes;
  if (!Array.isArray(indexes) || !indexes.length ||
      !indexes.every((index, i) => Number.isSafeInteger(index) && index > (indexes[i - 1] ?? -1)))
    throw new RpcError("missing or invalid matching event indexes");
  const entries = tx.result.events.map(attributes).filter((entry) => entry !== undefined);
  return { entries, indexes };
}
