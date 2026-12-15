const DRAG_MARGIN = 48;

/**
 * Keeps at least `margin` px of the dialog inside the viewport on every side.
 * `rect` is where the dialog sits with `offsetX/offsetY` applied.
 */
export function clampDialogOffset({ offsetX, offsetY, rect, viewport, margin = DRAG_MARGIN }) {
  const baseLeft = rect.left - offsetX;
  const baseTop = rect.top - offsetY;
  const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));
  return {
    x: clamp(offsetX, margin - rect.width - baseLeft, viewport.width - margin - baseLeft),
    y: clamp(offsetY, margin - rect.height - baseTop, viewport.height - margin - baseTop),
  };
}
