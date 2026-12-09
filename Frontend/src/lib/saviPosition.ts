/**
 * Position maths + persistence for the draggable SAVI assistant.
 *
 * Both SAVI states are movable: the small inactive launcher and the active
 * card can be dragged anywhere in the viewport with pointer events (mouse and
 * touch), and the last position is remembered in `localStorage` so it survives
 * navigation and page refreshes.
 *
 * Everything here is deliberately dependency-free so the rules that matter are
 * unit-testable without a DOM:
 *
 *  - `clampPosition` is pure: element size in, viewport in, position out. It
 *    is the guarantee that SAVI can never end up (partly) off-screen after a
 *    drag, a window resize or a move to a smaller display.
 *  - Persistence goes through an injectable storage-like object, so tests run
 *    in Node (no `localStorage`) and private-browsing/quota failures degrade
 *    to "no remembered position" instead of throwing.
 */

/** A top/left position in viewport pixels. */
export interface SaviPosition {
  top: number;
  left: number;
}

/** A width/height pair — used for both the widget and the viewport. */
export interface SaviSize {
  width: number;
  height: number;
}

/** `localStorage` key holding the last dragged position. */
export const SAVI_POSITION_KEY = 'savi_position';

/** Minimal `localStorage` surface — injectable for tests. */
export interface SaviStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Keep the widget fully inside the viewport. A position is returned verbatim
 * when it already fits; otherwise it is pulled back to the nearest legal
 * coordinate. If the widget is ever larger than the viewport itself it is
 * pinned to the origin, which keeps as much of it reachable as possible.
 * Non-finite inputs collapse to `0` rather than producing `NaN` styles.
 */
export function clampPosition(
  position: SaviPosition,
  size: SaviSize,
  viewport: SaviSize,
): SaviPosition {
  const maxTop = Math.max(0, viewport.height - size.height);
  const maxLeft = Math.max(0, viewport.width - size.width);
  const top = Number.isFinite(position.top) ? position.top : 0;
  const left = Number.isFinite(position.left) ? position.left : 0;
  return {
    top: Math.min(Math.max(top, 0), maxTop),
    left: Math.min(Math.max(left, 0), maxLeft),
  };
}

/**
 * Parse a stored position. Anything malformed (corrupt JSON, wrong types,
 * `NaN`) yields `null` so the caller falls back to the default placement —
 * a bad stored value must never break rendering.
 */
export function parseStoredPosition(raw: string | null): SaviPosition | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const { top, left } = parsed as { top?: unknown; left?: unknown };
    if (typeof top !== 'number' || typeof left !== 'number') return null;
    if (!Number.isFinite(top) || !Number.isFinite(left)) return null;
    return { top, left };
  } catch {
    return null;
  }
}

/** The real `localStorage` when available (Node tests pass their own). */
function defaultStorage(): SaviStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // storage access can throw (cookies disabled, etc.)
  }
}

/** Read the remembered position, or `null` when absent/corrupt/unavailable. */
export function loadSaviPosition(
  storage: SaviStorage | null = defaultStorage(),
): SaviPosition | null {
  if (!storage) return null;
  try {
    return parseStoredPosition(storage.getItem(SAVI_POSITION_KEY));
  } catch {
    return null;
  }
}

/** Remember the position. Failures are silent — persistence is a nicety. */
export function saveSaviPosition(
  position: SaviPosition,
  storage: SaviStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(SAVI_POSITION_KEY, JSON.stringify(position));
  } catch {
    /* quota exceeded / private mode — dragging still works, it just won't persist */
  }
}
