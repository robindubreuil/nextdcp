/** A declared RPC failure's message for a toast. A rejection arrives as a plain
 *  { type, message, data } whose type the plugin declared — the server half explains
 *  every refusal itself. The host reserves the `rpc.` prefix for its system errors
 *  (unavailable, method not found, invalid input or output, internal), whose message
 *  names an internal method, and transport failures are Errors: both keep the caller's
 *  generic fallback, which hides uncontrolled internals. */
export const rpcRejection = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null || error instanceof Error) return undefined
  const failure = error as { type?: unknown; message?: unknown }
  return typeof failure.type === "string" && !failure.type.startsWith("rpc.") &&
      typeof failure.message === "string" && failure.message.trim()
    ? failure.message.trim()
    : undefined
}
