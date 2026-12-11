function nonemptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Read the failure reason from a plain message or a structured execution result. */
export function transactionFailureReason(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return nonemptyText(value);
  const { result, error } = value as Record<string, unknown>;
  return nonemptyText(result) ?? nonemptyText(error);
}
