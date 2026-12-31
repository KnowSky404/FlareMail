/** Place a fixed panel without scrolling the page or inserting space in the reader. */
export function positionDialog(panel: HTMLElement, anchor: HTMLElement) {
  const viewport = window.visualViewport;
  const gap = 8;

  function place() {
    const left = (viewport?.offsetLeft ?? 0) + gap;
    const top = (viewport?.offsetTop ?? 0) + gap;
    const width = (viewport?.width ?? window.innerWidth) - 2 * gap;
    const height = (viewport?.height ?? window.innerHeight) - 2 * gap;
    const trigger = anchor.getBoundingClientRect();
    const below = top + height - trigger.bottom - gap;
    const above = trigger.top - gap - top;
    // Keep the trigger clear unless both sides are too short for a touch
    // action row and a readable line of scrollable content.
    const available = Math.max(above, below, 96);
    panel.style.width = `min(22rem, ${width}px)`;
    panel.style.maxHeight = `${Math.min(height, available)}px`;
    const box = panel.getBoundingClientRect();
    const y = below < box.height && above > below
      ? trigger.top - gap - box.height
      : trigger.bottom + gap;
    panel.style.left = `${Math.max(left, Math.min(left + width, trigger.right) - box.width)}px`;
    panel.style.top = `${Math.max(top, Math.min(top + height - box.height, y))}px`;
  }

  place();
  const observer = new ResizeObserver(place);
  observer.observe(anchor);
  observer.observe(panel);
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
  viewport?.addEventListener('resize', place);
  viewport?.addEventListener('scroll', place);
  return () => {
    observer.disconnect();
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    viewport?.removeEventListener('resize', place);
    viewport?.removeEventListener('scroll', place);
  };
}
