import { memo, useState, useSyncExternalStore } from "react";

export type AvatarState = "idle" | "queued" | "thinking" | "tool" | "error" | "offline";

interface SpriteEntry {
  readonly hold: string;
  readonly accent?: string;
}

type SpriteMap = Partial<Record<AvatarState, SpriteEntry>>;

const AVATAR_STATES: readonly AvatarState[] = ["idle", "queued", "thinking", "tool", "error", "offline"];

/** The last manifest this device saw, so a reload draws the custom avatar at once. */
const MANIFEST_KEY = "pedellus.avatar-manifest";

function cachedManifest(): SpriteMap | null {
  try {
    const saved = localStorage.getItem(MANIFEST_KEY);
    return saved === null ? null : parseManifest(JSON.parse(saved));
  } catch {
    return null;
  }
}

function rememberManifest(data: unknown): void {
  try {
    if (parseManifest(data)) localStorage.setItem(MANIFEST_KEY, JSON.stringify(data));
    else localStorage.removeItem(MANIFEST_KEY);
  } catch {
    // Storage blocked or full: the next reload just waits for the fetch again.
  }
}

// Read once at startup, so even the first paint draws the remembered avatar.
let customSprites: SpriteMap | null = typeof window === "undefined" ? null : cachedManifest();
let fetchStarted = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function validSpriteUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/avatar/");
}

function parseManifest(raw: unknown): SpriteMap | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.custom !== true || !obj.states || typeof obj.states !== "object") return null;
  const statesObj = obj.states as Record<string, unknown>;
  const map: SpriteMap = {};
  let count = 0;
  for (const state of AVATAR_STATES) {
    const entry = statesObj[state];
    if (!entry || typeof entry !== "object") continue;
    const { hold, accent } = entry as Record<string, unknown>;
    if (!validSpriteUrl(hold)) continue;
    map[state] = validSpriteUrl(accent) ? { hold, accent } : { hold };
    count++;
  }
  return count > 0 ? map : null;
}

function loadCustomSprites(): void {
  if (fetchStarted || typeof fetch !== "function" || typeof window === "undefined") return;
  fetchStarted = true;
  // The remembered manifest is already drawn; this fetch only corrects it. Sprite URLs are
  // versioned and served immutable, so a remembered one comes straight from the cache.
  void fetch("/avatar/manifest.json", { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: unknown) => {
      // Only a real answer changes anything: a failed fetch keeps what was remembered.
      if (data === null) return;
      rememberManifest(data);
      const parsed = parseManifest(data);
      if (JSON.stringify(parsed) === JSON.stringify(customSprites)) return;
      customSprites = parsed;
      notify();
    })
    .catch(() => {
      // Offline or unavailable: keep the built-in default robot.
    });
}

function subscribeSprites(listener: () => void): () => void {
  listeners.add(listener);
  loadCustomSprites();
  return () => {
    listeners.delete(listener);
  };
}

function getSprites(): SpriteMap | null {
  return customSprites;
}

export const Avatar = memo(function Avatar({ state, smiling = false }: { state: AvatarState; smiling?: boolean }) {
  const sprites = useSyncExternalStore(subscribeSprites, getSprites, () => null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const custom = sprites?.[state] ?? sprites?.idle;
  const useCustom = custom !== undefined && failedUrl !== custom.hold;
  const hasAccent = useCustom ? custom.accent !== undefined : true;

  if (useCustom) {
    return (
      <span className="avatar" data-state={state} data-animated={hasAccent ? "true" : "false"} aria-hidden="true">
        <img
          key={`${state}-hold-${custom.hold}`}
          className="sprite avatar-hold"
          src={custom.hold}
          alt=""
          draggable={false}
          onError={() => setFailedUrl(custom.hold)}
        />
        {custom.accent && (
          <img
            key={`${state}-accent-${custom.accent}`}
            className="sprite avatar-accent"
            src={custom.accent}
            alt=""
            draggable={false}
            onError={() => setFailedUrl(custom.hold)}
          />
        )}
      </span>
    );
  }

  // Observer.svg has six columns in AVATAR_STATES order and two rows.
  const x = (AVATAR_STATES.indexOf(state) * 100) / (AVATAR_STATES.length - 1);
  return (
    <span key={state} className="avatar" data-state={state} data-animated="true" data-smiling={smiling} aria-hidden="true">
      <span className="sprite face avatar-hold" style={{ backgroundPositionX: x + "%" }} />
      <span className="sprite face avatar-accent" style={{ backgroundPositionX: x + "%" }} />
    </span>
  );
});
