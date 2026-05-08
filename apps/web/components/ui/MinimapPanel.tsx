import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';

type Props = {
  children: ReactNode;
  onFinalize: () => void;
  canFinalizeGuess: boolean;
  guessSubmitted: boolean;
};

const MINIMAP_SIZE_STORAGE_KEY = 'geoduels.minimapSizePreset';

const DESKTOP_SIZE_PRESETS = [
  { width: '52vw', height: '52vh' },
  { width: '60vw', height: '62vh' },
  { width: '65vw', height: '72vh' },
  { width: '70vw', height: '80vh' }
] as const;

function readStoredPreset() {
  if (typeof window === 'undefined') return 0;

  try {
    const parsed = Number(window.localStorage.getItem(MINIMAP_SIZE_STORAGE_KEY));
    if (Number.isInteger(parsed) && parsed >= 0 && parsed < DESKTOP_SIZE_PRESETS.length) return parsed;
  } catch {
    // Ignore storage access failures and fall back to the default preset.
  }

  return 0;
}

export default function MinimapPanel({ children, onFinalize, canFinalizeGuess, guessSubmitted }: Props) {
  const RIGHT_GUTTER_PX = 80;
  const GESTURE_MOVE_THRESHOLD_PX = 6;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const activePointerRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const resizeLockedRef = useRef(false);
  const suppressNextPanelClickRef = useRef(false);
  const [desktopHovered, setDesktopHovered] = useState(false);
  const [desktopFocused, setDesktopFocused] = useState(false);
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const [isDesktop, setIsDesktop] = useState(false);
  const [desktopSizePreset, setDesktopSizePreset] = useState(readStoredPreset);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const mediaQuery = window.matchMedia('(min-width: 768px)');
    const syncViewport = () => {
      const desktop = mediaQuery.matches;
      setIsDesktop(desktop);
      if (desktop) setMobileExpanded(false);
      if (!desktop) {
        setDesktopHovered(false);
        setDesktopFocused(false);
      }
    };

    syncViewport();

    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', syncViewport);
      return () => mediaQuery.removeEventListener('change', syncViewport);
    }

    mediaQuery.addListener(syncViewport);
    return () => mediaQuery.removeListener(syncViewport);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const releaseResizeLock = () => {
      resizeLockedRef.current = false;
      if (!isDesktop) return;

      const panel = panelRef.current;
      setDesktopHovered(Boolean(panel?.matches(':hover')));
    };

    const handleMouseMove = (event: MouseEvent) => {
      if (resizeLockedRef.current && event.buttons === 0) releaseResizeLock();
    };

    window.addEventListener('pointerup', releaseResizeLock, true);
    window.addEventListener('pointercancel', releaseResizeLock, true);
    window.addEventListener('mouseup', releaseResizeLock, true);
    window.addEventListener('mousemove', handleMouseMove, true);
    window.addEventListener('blur', releaseResizeLock);

    return () => {
      window.removeEventListener('pointerup', releaseResizeLock, true);
      window.removeEventListener('pointercancel', releaseResizeLock, true);
      window.removeEventListener('mouseup', releaseResizeLock, true);
      window.removeEventListener('mousemove', handleMouseMove, true);
      window.removeEventListener('blur', releaseResizeLock);
    };
  }, [isDesktop]);

  const expanded = isDesktop ? desktopHovered : mobileExpanded;
  const desktopExpanded = isDesktop && (desktopHovered || desktopFocused);
  const reserveRightGutter = isDesktop || !mobileExpanded;
  const finalizeLabel = guessSubmitted ? 'Waiting for opponent...' : canFinalizeGuess ? 'Guess' : 'Place Pin';
  const selectedDesktopSize = DESKTOP_SIZE_PRESETS[desktopSizePreset] || DESKTOP_SIZE_PRESETS[0];
  const desktopSizeLabel = `Map size ${desktopSizePreset + 1} of ${DESKTOP_SIZE_PRESETS.length}`;
  const canDecreaseDesktopSize = desktopSizePreset > 0;
  const canIncreaseDesktopSize = desktopSizePreset < DESKTOP_SIZE_PRESETS.length - 1;

  const updateDesktopSizePreset = (delta: -1 | 1) => {
    setDesktopSizePreset((current) => {
      const next = Math.max(0, Math.min(DESKTOP_SIZE_PRESETS.length - 1, current + delta));
      try {
        window.localStorage.setItem(MINIMAP_SIZE_STORAGE_KEY, String(next));
      } catch {
        // Persisting is best-effort; the UI should still work without storage.
      }
      return next;
    });
  };

  const beginPointerGesture = (event: ReactPointerEvent) => {
    activePointerRef.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY
    };
    resizeLockedRef.current = true;
    suppressNextPanelClickRef.current = false;
  };

  const trackPointerGesture = (event: ReactPointerEvent) => {
    const activePointer = activePointerRef.current;
    if (!activePointer || activePointer.id !== event.pointerId) return;

    const dx = event.clientX - activePointer.x;
    const dy = event.clientY - activePointer.y;
    if (Math.hypot(dx, dy) > GESTURE_MOVE_THRESHOLD_PX) {
      suppressNextPanelClickRef.current = true;
    }
  };

  const endPointerGesture = (event: ReactPointerEvent) => {
    if (activePointerRef.current?.id === event.pointerId) activePointerRef.current = null;
  };

  const handlePanelClick = () => {
    if (suppressNextPanelClickRef.current) {
      suppressNextPanelClickRef.current = false;
      return;
    }
    if (!isDesktop) setMobileExpanded(true);
  };

  const handleBackdropClick = () => {
    if (suppressNextPanelClickRef.current) {
      suppressNextPanelClickRef.current = false;
      return;
    }
    setMobileExpanded(false);
  };

  const handleFinalizeClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onFinalize();
  };

  const stopMapControlPropagation = (event: ReactMouseEvent | ReactPointerEvent) => {
    event.stopPropagation();
  };

  return (
    <>
      {!isDesktop && mobileExpanded ? (
        <button
          type="button"
          aria-label="Collapse minimap"
          className="absolute inset-0 z-20 cursor-default bg-transparent"
          onPointerDown={beginPointerGesture}
          onPointerMove={trackPointerGesture}
          onPointerUp={endPointerGesture}
          onPointerCancel={endPointerGesture}
          onClick={handleBackdropClick}
        />
      ) : null}
      <div
        ref={panelRef}
        data-testid="minimap-panel"
        onMouseEnter={(event) => {
          if (!isDesktop) return;
          if (resizeLockedRef.current || event.buttons !== 0) {
            resizeLockedRef.current = true;
            return;
          }
          setDesktopHovered(true);
        }}
        onMouseLeave={(event) => {
          if (!isDesktop) return;
          if (resizeLockedRef.current || event.buttons !== 0) {
            resizeLockedRef.current = true;
            return;
          }
          setDesktopHovered(false);
        }}
        onFocusCapture={() => {
          if (isDesktop) setDesktopFocused(true);
        }}
        onBlurCapture={(event) => {
          if (!isDesktop) return;
          const nextTarget = event.relatedTarget;
          if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
          setDesktopFocused(false);
        }}
        className="absolute bottom-0 right-0 z-30 flex w-full flex-col gap-2 p-3 transition-[width,height] duration-150 ease-out md:bottom-4 md:right-4 md:h-[min(33vh,360px)] md:w-[min(34vw,460px)] md:p-0"
        style={{
          right: reserveRightGutter ? `${RIGHT_GUTTER_PX}px` : '0px',
          width: isDesktop
            ? desktopExpanded
              ? `min(${selectedDesktopSize.width}, calc(100vw - 7rem))`
              : undefined
            : reserveRightGutter
              ? `calc(100% - ${RIGHT_GUTTER_PX}px)`
              : '100%',
          height: isDesktop && desktopExpanded ? `min(${selectedDesktopSize.height}, calc(100vh - 7rem))` : undefined
        }}
      >
        <div
          onClick={handlePanelClick}
          onPointerDown={beginPointerGesture}
          onPointerMove={trackPointerGesture}
          onPointerUp={endPointerGesture}
          onPointerCancel={endPointerGesture}
          className={`group relative min-h-0 w-full origin-bottom-right overflow-hidden rounded-panel border border-white/20 bg-slate-900/70 shadow-elev-4 transition-[height,opacity,box-shadow] duration-150 ease-out ${expanded
            ? 'h-[50vh] min-h-[280px] opacity-100 sm:h-[55vh] sm:min-h-[320px]'
            : 'h-[22vh] min-h-[150px] opacity-70 sm:h-[27vh] sm:min-h-[190px]'
            } md:h-auto md:min-h-0 md:flex-1 md:opacity-85 md:hover:opacity-100`}
        >
          {children}
          {isDesktop ? (
            <div className="absolute right-3 top-3 z-[1000] flex overflow-hidden rounded-full border border-white/20 bg-hudBg text-white/85 shadow-elev-2 backdrop-blur-hud">
              <button
                type="button"
                aria-label={`Decrease map size. ${desktopSizeLabel}`}
                title={`Decrease map size. ${desktopSizeLabel}`}
                disabled={!canDecreaseDesktopSize}
                onClick={(event) => {
                  event.stopPropagation();
                  updateDesktopSizePreset(-1);
                }}
                onPointerDown={stopMapControlPropagation}
                onPointerMove={stopMapControlPropagation}
                onPointerUp={stopMapControlPropagation}
                onPointerCancel={stopMapControlPropagation}
                className="flex h-9 w-9 items-center justify-center border-r border-white/15 transition hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent focus:outline-none focus:ring-2 focus:ring-inset focus:ring-emerald-200/60"
              >
                <Minus size={16} strokeWidth={2.4} aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={`Increase map size. ${desktopSizeLabel}`}
                title={`Increase map size. ${desktopSizeLabel}`}
                disabled={!canIncreaseDesktopSize}
                onClick={(event) => {
                  event.stopPropagation();
                  updateDesktopSizePreset(1);
                }}
                onPointerDown={stopMapControlPropagation}
                onPointerMove={stopMapControlPropagation}
                onPointerUp={stopMapControlPropagation}
                onPointerCancel={stopMapControlPropagation}
                className="flex h-9 w-9 items-center justify-center transition hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent focus:outline-none focus:ring-2 focus:ring-inset focus:ring-emerald-200/60"
              >
                <Plus size={16} strokeWidth={2.4} aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>
        <button
          className={`font-hud relative z-10 min-h-11 w-full rounded-pill border border-emerald-200/35 bg-cta-gradient px-6 py-2 text-center text-sm uppercase tracking-[0.15em] text-white shadow-elev-3 transition hover:brightness-110 disabled:cursor-not-allowed ${guessSubmitted ? 'opacity-45' : 'disabled:opacity-70'}`}
          onClick={handleFinalizeClick}
          disabled={!canFinalizeGuess}
        >
          {finalizeLabel}
        </button>
      </div>
    </>
  );
}
