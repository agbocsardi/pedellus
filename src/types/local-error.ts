/** Refusal or failure codes the private local CLI socket reports to its client. */
export type LocalRemoteErrorCode = "invalid" | "busy" | "unavailable" | "failed";

/**
 * A server-side refusal the gateway itself sent, as opposed to a transport that stopped answering.
 * Kept in the shared contract layer so operator consoles can classify outcomes without depending on
 * the local transport implementation.
 */
export class LocalRemoteError extends Error {
  override name = "LocalRemoteError";
  constructor(readonly code: LocalRemoteErrorCode, message: string) {
    super(message);
  }
}
