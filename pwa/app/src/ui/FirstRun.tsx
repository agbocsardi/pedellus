import { useEffect, useMemo, useState, useSyncExternalStore, type FormEvent } from "react";
import type { Connection } from "../store/conn";
import type { Store } from "../store/store";
import { Woodland } from "./Woodland";
import { LIMITS, normalizePairCode, validWireField } from "../protocol";

interface StandaloneNavigator extends Navigator {
  standalone?: boolean;
}

function iosNotStandalone(): boolean {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const standalone =
    matchMedia("(display-mode: standalone)").matches ||
    (navigator as StandaloneNavigator).standalone === true;
  return ios && !standalone;
}

function defaultLabel(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "Windows";
  if (/Linux/.test(ua)) return "Linux";
  return "Web";
}

const HINT =
  "Add to Home Screen first: tap Share, then “Add to Home Screen”, and open the app from there. " +
  "The installed app keeps its own sign-in, separate from Safari — pair from inside it, or this code won’t take effect there.";

export function FirstRun({ store, conn }: { store: Store; conn: Connection }) {
  useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [code, setCode] = useState("");
  const [label, setLabel] = useState(defaultLabel());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Keep the flower visible for a quick tap or keyboard submit. The request starts immediately.
  const [press, setPress] = useState(0);
  useEffect(() => {
    if (!press) return;
    const timer = setTimeout(() => setPress(0), 400);
    return () => clearTimeout(timer);
  }, [press]);
  const showHint = useMemo(iosNotStandalone, []);

  async function pair(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setPress((value) => value + 1);
    const c = code.trim();
    const l = label.trim();
    if (!validWireField("pair-code", c)) {
      setError(`Enter the ${LIMITS.pairCodeChars}-character code from your gateway.`);
      return;
    }
    if (!validWireField("device-label", l)) {
      setError("Enter a short device label.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/v1/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: c, label: l }),
      });
      if (res.status === 204) {
        // The durable_device cookie is set; the connection takes it from here.
        store.setMode("boot");
        conn.revive();
        return;
      }
      if (res.status === 400) setError("That code or label isn’t valid.");
      else if (res.status === 401) setError("That code didn’t work. Get a new one from your gateway and try again.");
      else if (res.status === 429) setError("Too many attempts. Wait a minute and try again.");
      else setError(`Pairing failed (${res.status}).`);
    } catch {
      setError("Can’t reach the gateway. Check your connection.");
    }
    setBusy(false);
  }

  return (
    <div className="screen center">
      <form className="pair" onSubmit={pair} onFocus={(e) => {
        // Once the keyboard has finished resizing the screen, bring the focused field into view.
        const field = e.target;
        if (!(field instanceof HTMLInputElement)) return;
        const reveal = () => field.scrollIntoView({ block: "center" });
        const vv = window.visualViewport;
        let timer = setTimeout(reveal, 700);
        vv?.addEventListener("resize", function settle() {
          clearTimeout(timer);
          timer = setTimeout(() => { vv.removeEventListener("resize", settle); reveal(); }, 120);
        });
      }}>
        <Woodland pairing busy={busy} />
        <h1>Welcome to Pedellus</h1>
        <p className="lede">Enter the one-time code from your gateway to pair this device.</p>
        {showHint && <p className="hint">{HINT}</p>}
        <div className="card pair-fields">
          <label htmlFor="pair-code">Pairing code</label>
          <input
            id="pair-code"
            value={code}
            onChange={(e) => setCode(normalizePairCode(e.target.value))}
            placeholder="XXXXXXXX"
            inputMode="text"
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            maxLength={LIMITS.pairCodeChars}
            disabled={busy}
          />
          <label htmlFor="pair-label">Device label</label>
          <input
            id="pair-label"
            value={label}
            onChange={(e) => setLabel(e.target.value.slice(0, LIMITS.labelMaxChars))}
            placeholder="iPhone"
            autoComplete="off"
            maxLength={LIMITS.labelMaxChars}
            disabled={busy}
          />
        </div>
        <button className="primary" type="submit" disabled={busy}>
          <span className="blossom" aria-hidden="true" data-bloom={press > 0} />
          <span className="pair-face">{busy ? "Pairing…" : "Pair this device"}</span>
        </button>
        {error && <p className="error-text recovery" role="alert">{error}</p>}
      </form>
    </div>
  );
}
