/**
 * The session context the app channel's request-path modules share with the running adapter.
 *
 * `AppCore` is already what the state-document modules (devices, threads, actions) receive: the
 * state conversation, its commits and the fan-out after one. The request path needs a little more:
 * the adapter's own options and file surface, the per-thread submission order it shares with control
 * flushes and archive fences, the gates that decide whether a thread may take work right now, and the
 * two fan-outs only the live streams can perform. Passing one typed context keeps such a module from
 * reaching into a dozen mutable closure locals of `runApp`.
 */
import type { Context } from "@earendil-works/chord";
import type { AppFiles } from "./app-files.js";
import type { AppCore, AppOptions } from "./app-state.js";
import type { SubmissionOrderQueue } from "../../turn-runtime.js";

export interface AppSession extends AppCore {
  /** The adapter options, already validated by `runApp`. */
  readonly options: AppOptions;
  /** The adapter's media surface: uploads, claims and a turn's prepared content. */
  readonly files: AppFiles;
  /** The adapter's commit context without its abort signal, for outcome commits. */
  readonly cleanupContext: Context;
  /** The adapter's abort signal; absent on a host that never aborts. */
  readonly signal: AbortSignal | undefined;
  /** The per-thread submission order shared by deliveries, control flushes and archive fences. */
  readonly order: SubmissionOrderQueue<string>;
  /** Whether a mutating control currently holds this thread's inputs. */
  gated(thread: string): boolean;
  /** Whether a manual archive or restore of this thread is in progress. */
  archiving(thread: string): boolean;
  /** Whether recovery finished, so deliveries may start. */
  ready(): boolean;
  /** Send one non-durable frame to every hello'd streaming device. */
  broadcast(frame: string): void;
  /** Publish one thread's presence change to every hello'd streaming device. */
  broadcastStatus(thread: string, stateValue: string): void;
  /** Release the scheduled results withheld from a thread that just re-earned admission. */
  releaseWithheld(thread: string): Promise<void>;
}
