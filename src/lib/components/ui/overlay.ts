type OverlayToken = object;

const overlayStack: { token: OverlayToken; panel: HTMLElement }[] = [];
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
  overlayStack.push({ token, panel });
  syncBackground();
  document.body.style.overflow = 'hidden';

  let released = false;
  return () => {
    if (released) return;
    released = true;

    const index = overlayStack.findIndex((entry) => entry.token === token);
    if (index >= 0) overlayStack.splice(index, 1);
    syncBackground();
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
