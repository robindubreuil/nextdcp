/** An RPC rejection's message for a toast. Rejections arrive as plain { type, message }
 *  objects carrying host-authored text — the server half explains every refusal itself.
 *  Transport failures are Errors and keep the caller's generic fallback, which hides
 *  uncontrolled internals. */
export const rpcRejection = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null || error instanceof Error) return undefined
  const failure = error as { type?: unknown; message?: unknown }
  return typeof failure.type === "string" && typeof failure.message === "string" && failure.message.trim()
    ? failure.message.trim() : undefined
}
