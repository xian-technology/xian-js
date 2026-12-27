export function toNumber(value: unknown): number {
  if (value == null) {
    return 0;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  const text = String(value).trim();
  if (!text || text === "null" || text === "undefined") {
    return 0;
  }
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * A name that anybody can choose, for display: without characters that hide or
 * reorder text, which make one name look like another, and never too long.
 */
export function displayName(value: string, maxLength = 40): string {
  const letters = [...value.replace(/\s+/gu, " ").replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "").trim()];
  return letters.length > maxLength ? `${letters.slice(0, maxLength - 1).join("")}…` : letters.join("");
}

export function shortAddress(
  value: string | null | undefined,
  head = 6,
  tail = 4
): string {
  if (!value) {
    return "—";
  }
  if (value.length <= head + tail + 1) {
    return value;
  }
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function maybeDate(value: unknown): Date | null {
  if (value == null) {
    return null;
  }
  if (typeof value === "object" && "__time__" in value) {
    const rawParts = (value as { __time__: unknown }).__time__;
    if (Array.isArray(rawParts) && rawParts.length >= 6) {
      const parts = rawParts.map(toNumber);
      return new Date(
        Date.UTC(
          parts[0] ?? 0,
          (parts[1] ?? 1) - 1,
          parts[2] ?? 1,
          parts[3] ?? 0,
          parts[4] ?? 0,
          parts[5] ?? 0,
          Math.floor((parts[6] ?? 0) / 1000)
        )
      );
    }
  }
  if (typeof value === "string" || typeof value === "number") {
    // Contract Datetime strings omit an offset but represent UTC, like __time__.
    const utc = typeof value === "string"
      ? /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?$/.exec(value.trim())
      : null;
    const normalized = utc
      ? `${utc[1]}T${utc[2]}.${(utc[3] ?? "0").slice(0, 3).padEnd(3, "0")}Z`
      : value;
    const date = new Date(normalized);
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }
  return null;
}
