import { isRealInput } from './input';

const TYPES = ['keydown', 'pointerdown', 'pointermove', 'wheel', 'touchstart'] as const;

/**
 * Calls `onInput` for keyboard and pointer use. Not for focus, visibility or scroll events, which
 * happen without a person. Listens in the capture phase, so no component can hide input from it.
 */
export function watchInput(onInput: () => void): () => void {
  let position: string | undefined;
  const listener = (event: Event) => {
    if (!isRealInput(event)) return;
    // A key that stays down, stuck or weighted, repeats by itself: only the first press counts.
    if (event.type === 'keydown' && (event as KeyboardEvent).repeat) return;
    if (event.type === 'pointermove') {
      // A page that changes under a resting pointer must not look like movement.
      const { screenX, screenY, movementX, movementY } = event as PointerEvent;
      const next = `${screenX},${screenY}`;
      const moved =
        Boolean(movementX || movementY) || (position !== undefined && position !== next);
      position = next;
      if (!moved) return;
    }
    onInput();
  };
  const options = { capture: true, passive: true };
  for (const type of TYPES) window.addEventListener(type, listener, options);
  return () => {
    for (const type of TYPES) window.removeEventListener(type, listener, options);
  };
}
