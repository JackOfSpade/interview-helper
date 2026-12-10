import React, { useCallback, useEffect, useId, useRef, useState } from 'react';

export const menuItemClass = 'block w-full truncate rounded px-2.5 py-1.5 text-left text-xs text-white/80 hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-violet-300 disabled:opacity-40';
const ITEM = '[role="menuitem"]:not(:disabled)';

/**
 * A small menu that opens under its button, sized to its content. Opening moves
 * focus to its first item; the arrow keys, Home and End move between items. It
 * closes on Escape (focus returns to the button), on a press outside it, when
 * focus leaves it, and when an item calls `close`. Children may be a function
 * that receives `{ close }`.
 */
export function PopoverMenu({ label, trigger, triggerClassName = '', triggerTitle, disabled = false, align = 'left', id, children }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const menu = useRef(null);
  const generatedId = useId();
  const buttonId = id || generatedId;
  const close = useCallback(() => { setOpen(false); window.document.getElementById(buttonId)?.focus?.(); }, [buttonId]);
  const items = () => Array.from(menu.current?.querySelectorAll?.(ITEM) || []);
    useEffect(() => {
    if (!open) return undefined;
    menu.current?.querySelector?.(ITEM)?.focus?.();
    const onDown = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    window.document.addEventListener('mousedown', onDown);
    return () => window.document.removeEventListener('mousedown', onDown);
  }, [open]);
  const shown = open && !disabled;
  const onKeyDown = event => {
    if (!shown) return;
    if (event.key === 'Escape' && !event.target.closest?.('[role="alertdialog"]')) { event.stopPropagation(); close(); return; }
    if (!menu.current?.contains(event.target)) return;
    const list = items();
    const at = list.indexOf(event.target);
    const target = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1 }[event.key];
    if (target === undefined || !list.length) return;
    event.preventDefault();
    list[(target + list.length) % list.length].focus();
  };
  return <div ref={root} className="relative inline-block" onKeyDown={onKeyDown}
    onBlur={event => { if (shown && event.relatedTarget && !root.current?.contains(event.relatedTarget)) setOpen(false); }}>
    <button id={buttonId} type="button" aria-haspopup="menu" aria-expanded={shown} aria-label={label} title={triggerTitle} disabled={disabled}
      className={`focus-visible:outline-2 focus-visible:outline-violet-300 disabled:opacity-40 ${triggerClassName}`} onClick={() => setOpen(value => !value)}>{trigger}</button>
    {shown && <div ref={menu} role="menu" className={`absolute z-30 mt-1 w-max min-w-[11rem] max-w-[22rem] space-y-0.5 rounded-md border border-white/15 bg-[#1b1924] p-1 shadow-2xl ${align === 'right' ? 'right-0' : 'left-0'}`}>
      {typeof children === 'function' ? children({ close }) : children}
    </div>}
  </div>;
}
