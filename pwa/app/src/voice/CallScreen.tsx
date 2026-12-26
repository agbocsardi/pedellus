import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Avatar, type AvatarState } from "../ui/Avatar";
import { Icon } from "../ui/ui";
import type { VoiceCall, VoiceFailure, VoiceSnapshot } from "./voice";

const PHONE_ICON =
  "M6.5 4h3L11 8l-2 1.3a12.5 12.5 0 0 0 5.7 5.7L16 13l4 1.5v3a1.6 1.6 0 0 1-1.8 1.6A16.6 16.6 0 0 1 4.4 5.8 1.6 1.6 0 0 1 6 4Z";
/** Handset down: the speaker grille, not the caller's ear. */
const HANGUP_ICON = "M4 14.2C6.5 12 9.2 11 12 11s5.5 1 8 3.2l-2.1 2.4-3.1-1.5H9.2l-3.1 1.5Z";
const MIC_ICON = "M12 4a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V7a3 3 0 0 0-3-3M5 11a7 7 0 0 0 14 0M12 18v3";
const MIC_OFF_ICON =
  "M15 11V7a3 3 0 0 0-4.4-2.6M12 4a3 3 0 0 0-2 1M5 11a7 7 0 0 0 10.6 6.1M12 18v3M4 4l16 16";
/** A stopped square: cut the agent off mid-answer (the interrupt button). */
const INTERRUPT_ICON = "M8 8h8v8H8z";

/** One line per way a call can go wrong; the call screen owns the wording, not the engine. */
const FAILURE_TEXT: Record<VoiceFailure, string> = {
  unavailable: "Voice calls aren’t set up on this gateway",
  provider: "The voice provider failed",
  thread: "This thread can’t take a call",
  limit: "Call limit reached",
  replaced: "Call continued elsewhere",
  unpaired: "This device is no longer paired",
  protocol: "The call failed on a protocol error",
  microphone: "Microphone access was denied",
  micLost: "The microphone stopped",
  audio: "Call audio couldn’t start",
  playback: "Call audio fell too far behind",
  network: "The call lost its connection",
  unsupported: "This browser can’t make voice calls",
  callThread: "Couldn’t open a thread for the call",
  threadLimit: "Archive a side thread to start a call",
  noForkPoint: "Send a message and wait for an answer in the new context before calling",
};

const phaseText = (state: VoiceSnapshot, agentName: string) => {
  switch (state.phase) {
    case "connecting": return "Connecting…";
    case "speaking": return `${agentName} is speaking`;
    case "listening": return state.muted ? "Muted" : "Listening…";
    case "ended": return "Call ended";
  }
};

/**
 * The call itself, over the whole screen: who you are talking to, what it is doing, what it just
 * heard, and two buttons. Like the artifact viewer it is a modal dialog, so the chat behind stays
 * exactly where it was and every edge respects the safe-area insets.
 */
export function CallScreen({ call, agentName, avatar, onClose }: {
  call: VoiceCall;
  agentName: string;
  avatar: AvatarState;
  onClose: () => void;
}) {
  const state = useSyncExternalStore(call.subscribe, call.getSnapshot);
  const ref = useRef<HTMLDialogElement>(null);
  const said = useRef<HTMLDivElement>(null);
  const opener = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    };
  }, []);
  // A caption longer than its region scrolls; keep its latest words in view.
  useLayoutEffect(() => {
    const el = said.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.caption, state.failure]);

  const ended = state.phase === "ended";
  const hangUp = () => {
    if (ended) onClose();
    else call.hangUp();
  };

  return (
    <dialog ref={ref} className="call-layer" aria-label={`Voice call with ${agentName}`}
      onCancel={(event) => { event.preventDefault(); hangUp(); }}>
      <div className="call-view">
        <div className="call-who">
          <div className="avatar-slot call-avatar">
            <Avatar state={avatar} />
          </div>
          <h2>{agentName}</h2>
          <p className="call-state" role="status">{phaseText(state, agentName)}</p>
        </div>

        <div className="call-said" ref={said}>
          {/* The gateway's caption of the current utterance; live, so VoiceOver reads updates. */}
          <p className="call-caption" data-final={state.captionFinal ? "" : undefined} aria-live="polite">
            {state.caption}
          </p>
          {ended && state.failure && <p className="call-error" role="alert">{FAILURE_TEXT[state.failure]}</p>}
        </div>

        <div className="call-controls">
          {ended ? (
            <button className="call-done" onClick={onClose}>Close</button>
          ) : (
            <>
              <button className="call-btn" data-on={state.muted ? "" : undefined}
                aria-pressed={state.muted} aria-label={state.muted ? "Unmute microphone" : "Mute microphone"}
                disabled={state.phase === "connecting"}
                onClick={() => call.setMuted(!state.muted)}>
                <Icon d={state.muted ? MIC_OFF_ICON : MIC_ICON} />
              </button>
              {/* Only doing something while the agent speaks, so it stays disabled (and dim) between replies. */}
              <button className="call-btn interrupt" data-on={state.phase === "speaking" ? "" : undefined}
                aria-label="Interrupt the agent" title="Interrupt the agent"
                disabled={state.phase !== "speaking"} onClick={() => call.interrupt()}>
                <Icon d={INTERRUPT_ICON} bold />
              </button>
              <button className="call-btn hangup" onClick={hangUp} aria-label="Hang up">
                <Icon d={HANGUP_ICON} />
              </button>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
