import { getContext, setContext, type Snippet } from 'svelte';
import { derived, readonly, writable } from 'svelte/store';

type OverlayToken = object;
type OverlayError = { message: string };
type Overlay = { token: OverlayToken; panel: HTMLElement; errors: OverlayError[]; omitted: number };
const overlayStack: Overlay[] = [];
const stack = writable<readonly Overlay[]>([]);
export const overlays = readonly(stack);
export const activeOverlay = derived(stack, (entries) => entries.at(-1) ?? null);

// Match the global toast limit, but keep each panel's feedback until
// individually dismissed or the panel is released.
const maxErrors = 4;

// The workspace supplies the content. Other consumers can use the same
// primitives without depending on the workspace or its session state.
const feedbackKey = Symbol('overlayFeedback');
export const setOverlayFeedback = (feedback: Snippet<[OverlayToken]>) => setContext(feedbackKey, feedback);
export const getOverlayFeedback = () => getContext<Snippet<[OverlayToken]> | undefined>(feedbackKey);

export function showOverlayError(message: string) {
  const current = overlayStack.at(-1);
  if (!current) return false;
  const errors = [...current.errors, { message }];
  overlayStack[overlayStack.length - 1] = {
    ...current,
    errors: errors.slice(-maxErrors),
    omitted: current.omitted + Math.max(0, errors.length - maxErrors)
  };
  stack.set([...overlayStack]);
  return true;
}

export function dismissOverlayError(token: OverlayToken, error: OverlayError) {
  const current = overlayStack.at(-1);
  if (!current || current.token !== token || !current.errors.includes(error)) return;
  const errors = current.errors.filter((item) => item !== error);
  overlayStack[overlayStack.length - 1] = { ...current, errors, omitted: errors.length ? current.omitted : 0 };
  stack.set([...overlayStack]);
  current.panel.focus({ preventScroll: true });
}

let originalBodyOverflow = '';
const isolated = new Set<HTMLElement>();
let observer: MutationObserver | undefined;

// Only the top modal owns isolation. Walk its ancestor path so a dialog
// rendered inside the workspace never makes its own container inert.
function syncBackground() {
  observer?.disconnect();
  for (const element of isolated) element.inert = false;
  isolated.clear();
  const top = overlayStack.at(-1);
  if (!top) return;

  observer ??= new MutationObserver(syncBackground);
  let current = top.panel;
  while (current.parentElement && current !== document.body) {
    const parent = current.parentElement;
    observer.observe(parent, { childList: true });
    for (const sibling of parent.children) {
      if (sibling instanceof HTMLElement && sibling !== current && !sibling.inert) {
        sibling.inert = true;
        isolated.add(sibling);
      }
    }
    current = parent;
  }
}

export function registerOverlay(token: OverlayToken, panel: HTMLElement) {
  if (typeof document === 'undefined') return () => undefined;

  if (overlayStack.length === 0) {
    originalBodyOverflow = document.body.style.overflow;
  }
  overlayStack.push({ token, panel, errors: [], omitted: 0 });
  syncBackground();
  stack.set([...overlayStack]);
  document.body.style.overflow = 'hidden';

  let released = false;
  return () => {
    if (released) return;
    released = true;

    const index = overlayStack.findIndex((entry) => entry.token === token);
    if (index >= 0) overlayStack.splice(index, 1);
    syncBackground();
    stack.set([...overlayStack]);
    if (overlayStack.length === 0) {
      document.body.style.overflow = originalBodyOverflow;
      originalBodyOverflow = '';
    }
  };
}

export function isTopOverlay(token: OverlayToken) {
  return overlayStack.at(-1)?.token === token;
}

const focusableSelector = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function renderedFocusables(root: HTMLElement | undefined): HTMLElement[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>(focusableSelector)].filter((element) =>
    element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden' && !element.closest('[inert]')
  );
}
