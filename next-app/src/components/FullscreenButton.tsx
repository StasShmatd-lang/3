"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname } from "next/navigation";

type FsDoc = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
  webkitFullscreenEnabled?: boolean;
};
type FsEl = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };

function fsElement() {
  const d = document as FsDoc;
  return d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
}

const HINT_KEYS =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌃⌘F" : "F11";

/** Fullscreen state + toggle, shared by the header button and the corner «Свернуть». */
export function useFullscreen() {
  const [supported, setSupported] = useState(true);
  const [active, setActive] = useState(false);
  const [hint, setHint] = useState(false);

  useEffect(() => {
    const d = document as FsDoc;
    setSupported(Boolean(d.fullscreenEnabled || d.webkitFullscreenEnabled));
    const sync = () => setActive(Boolean(fsElement()));
    sync();
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
    };
  }, []);

  useEffect(() => {
    if (!hint) return;
    const t = window.setTimeout(() => setHint(false), 5000);
    return () => window.clearTimeout(t);
  }, [hint]);

  const toggle = useCallback(() => {
    const d = document as FsDoc;
    if (fsElement()) {
      void Promise.resolve(d.exitFullscreen?.() ?? d.webkitExitFullscreen?.()).catch(() => undefined);
      return;
    }
    const el = document.documentElement as FsEl;
    const req = el.requestFullscreen?.bind(el) ?? el.webkitRequestFullscreen?.bind(el);
    if (!req) {
      setHint(true);
      return;
    }
    try {
      void Promise.resolve(req()).catch(() => setHint(true));
    } catch {
      setHint(true);
    }
  }, []);

  // F — toggle fullscreen (ignored while typing in a field).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const k = e.key.toLowerCase();
      if (k === "f" || k === "а") toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle]);

  return { supported, active, hint, toggle };
}

function Icon({ active, size = 18 }: { active: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      {active ? (
        <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
      ) : (
        <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
      )}
    </svg>
  );
}

/**
 * «Весь экран» for the hall screen.
 * - Not in fullscreen: a clear lime button in the top bar, always visible.
 * - In fullscreen: the top-bar button disappears (clean broadcast); a small
 *   «Свернуть» shows bottom-right only while the mouse moves. Esc / F also exit.
 * - If the browser refuses fullscreen (in-app browsers, iPhone), a hint with
 *   F11 / ⌃⌘F appears instead of nothing happening.
 */
export function FullscreenButton() {
  const { active, hint, toggle } = useFullscreen();
  const [moving, setMoving] = useState(false);

  useEffect(() => {
    let t = 0;
    const wake = () => {
      setMoving(true);
      window.clearTimeout(t);
      t = window.setTimeout(() => setMoving(false), 2500);
    };
    window.addEventListener("mousemove", wake);
    window.addEventListener("touchstart", wake);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("mousemove", wake);
      window.removeEventListener("touchstart", wake);
    };
  }, []);

  return (
    <>
      {!active ? (
        <button
          type="button"
          onClick={toggle}
          title="Во весь экран (F)"
          className="flex shrink-0 items-center gap-2 rounded-2xl border-2 border-[var(--lime)] px-4 py-3 text-base font-semibold text-[var(--lime)] transition hover:bg-[var(--lime)] hover:text-black"
        >
          <Icon active={false} size={20} />
          Весь экран
        </button>
      ) : null}

      {active ? (
        <button
          type="button"
          onClick={toggle}
          title="Выйти из полноэкранного режима (F или Esc)"
          style={{
            position: "fixed",
            right: 16,
            bottom: 16,
            zIndex: 60,
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "10px 16px",
            borderRadius: 999,
            border: "1px solid rgba(255,255,255,0.18)",
            background: "rgba(0,0,0,0.6)",
            backdropFilter: "blur(8px)",
            color: "#fff",
            fontSize: 14,
            fontWeight: 600,
            cursor: "pointer",
            opacity: moving ? 1 : 0,
            pointerEvents: moving ? "auto" : "none",
            transition: "opacity 0.3s",
          }}
        >
          <Icon active size={16} />
          Свернуть
        </button>
      ) : null}

      {hint ? <FsHint /> : null}
    </>
  );
}

/**
 * Corner «Весь экран» for every page except the guest page (phones) and the
 * hall screen (it has its own button in the top bar). Always visible.
 */
export function GlobalFullscreenButton() {
  const pathname = usePathname() ?? "/";
  if (pathname.startsWith("/join") || pathname.startsWith("/screen")) return null;
  return <CornerFullscreen />;
}

function CornerFullscreen() {
  const { active, hint, toggle } = useFullscreen();
  return (
    <>
      <button
        type="button"
        onClick={toggle}
        title={active ? "Выйти из полноэкранного режима (F или Esc)" : "Во весь экран (F)"}
        className="fixed bottom-4 right-4 z-[60] flex items-center gap-2 rounded-full border-2 border-[var(--lime)] bg-black/70 px-4 py-2.5 text-sm font-semibold text-[var(--lime)] backdrop-blur transition hover:bg-[var(--lime)] hover:text-black"
      >
        <Icon active={active} size={18} />
        {active ? "Свернуть" : "Весь экран"}
      </button>
      {hint ? <FsHint /> : null}
    </>
  );
}

function FsHint() {
  return (
    <div
      role="status"
      style={{
        position: "fixed",
        left: "50%",
        top: 24,
        transform: "translateX(-50%)",
        zIndex: 70,
        padding: "12px 20px",
        borderRadius: 16,
        background: "rgba(0,0,0,0.85)",
        border: "1px solid rgba(255,255,255,0.18)",
        color: "#fff",
        fontSize: 15,
        textAlign: "center",
        maxWidth: "90vw",
      }}
    >
      Браузер не разрешил полный экран. Нажмите <b>{HINT_KEYS}</b> на клавиатуре
      <br />
      или откройте ссылку в Chrome / Safari, а не внутри мессенджера.
    </div>
  );
}
