import { TransportError } from "./errors.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TransportError("expected object response");
  }
  return value;
}

export function rpcFields(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function isCommittedHeight(height: unknown): boolean {
  return (typeof height === "string" || typeof height === "number") && /^\d*[1-9]\d*$/.test(String(height));
}

export function isResultCode(code: unknown): code is number {
  return typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 0xffff_ffff;
}

export function readErrorMessage(value: Record<string, unknown>): string {
  const data = value.data;
  if (typeof data === "string" && data.length > 0) {
    return data;
  }
  const message = value.message;
  if (typeof message === "string" && message.length > 0) {
    return message;
  }
  return "RPC error";
}
