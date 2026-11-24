// Drag-to-reorder for a list/grid of cards. Pointer events (touch + mouse), long-press to lift on touch, transform-only animation,
// auto-scroll near the edges. A drop is never a tap: the click that follows is swallowed. Vertical scrolling is untouched until the lift.
import { moveIndex, nearestSlot, edgeSpeed } from './reorder.js';
export function makeSortable(container, { itemSel = '[data-id]', handleSel = '.ord-h', onReorder, longPressMs = 300, topInset = () => 60, bottomInset = () => 70 } = {}) {
  let edit = false, drag = null, press = null, swallowUntil = 0, raf = 0;
  const items = () => [...container.querySelectorAll(itemSel)];
  const pageRect = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height, cx: r.left + scrollX + r.width / 2, cy: r.top + scrollY + r.height / 2 }; };
  const ids = () => items().map((e) => +e.dataset.id);
  let ph = null;

  function lift(card, e) {
    const list = items(), from = list.indexOf(card); if (from < 0) return;
    list.forEach((c) => { c.style.animation = 'none'; });
    const slots = list.map(pageRect), cont = container.getBoundingClientRect();
    drag = { card, list, from, to: from, slots, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY, travel: 0, scroll0: scrollY, id: e.pointerId, cont: { x: cont.left + scrollX, y: cont.top + scrollY } };
    card.classList.add('ord-lift'); container.classList.add('ord-active'); document.body.classList.add('ord-dragging');
    ph = document.createElement('div'); ph.className = 'ord-ph'; container.append(ph);
    try { card.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    try { navigator.vibrate?.(8); } catch { /* ignore */ }
    place(); loop();
  }
  function place() {
    if (!drag) return; const d = drag, px = d.x + scrollX, py = d.y + scrollY;
    d.to = nearestSlot(d.slots, px, py);
    const order = moveIndex(d.list.map((_, i) => i), d.from, d.to), s0 = d.slots[d.from];
    order.forEach((orig, k) => { if (orig === d.from) return; const t = d.slots[k], c = d.list[orig]; c.style.transition = 'transform .18s cubic-bezier(.2,.8,.2,1)'; c.style.transform = `translate3d(${t.x - d.slots[orig].x}px,${t.y - d.slots[orig].y}px,0)`; });
    // the dragged card follows the pointer 1:1 (page coordinates, so auto-scroll keeps it under the finger)
    d.card.style.transition = 'none'; d.card.style.transform = `translate3d(${d.x - d.sx}px,${d.y - d.sy + (scrollY - d.scroll0)}px,0) scale(1.03)`;
    const t = d.slots[d.to]; ph.style.cssText = `transform:translate3d(${t.x - d.cont.x}px,${t.y - d.cont.y}px,0);width:${s0.w}px;height:${s0.h}px`;
  }
  function loop() {
    cancelAnimationFrame(raf);
    const step = () => { if (!drag) return; const sp = edgeSpeed(drag.y, topInset(), innerHeight - bottomInset()); if (sp) { scrollBy(0, sp); place(); } raf = requestAnimationFrame(step); };
    raf = requestAnimationFrame(step);
  }
  function finish(commit) {
    if (!drag) return; const d = drag; drag = null; cancelAnimationFrame(raf);
    const fromI = d.from, toI = commit ? d.to : d.from, t = d.slots[toI];
    d.card.style.transition = 'transform .18s cubic-bezier(.2,.8,.2,1)'; d.card.style.transform = `translate3d(${t.x - d.slots[fromI].x}px,${t.y - d.slots[fromI].y}px,0)`;
    const done = () => {
      d.list.forEach((c) => { c.style.transition = ''; c.style.transform = ''; c.style.animation = ''; });
      if (toI !== fromI) { const ref = d.list.filter((c) => c !== d.card)[toI]; if (ref) container.insertBefore(d.card, ref); else container.insertBefore(d.card, ph); }
      ph?.remove(); ph = null; d.card.classList.remove('ord-lift'); container.classList.remove('ord-active'); document.body.classList.remove('ord-dragging');
      if (toI !== fromI) onReorder?.(ids());
    };
    // a drop is never a tap, but a press that never really moved IS a tap: only swallow the click after a real drag (moved to another slot or travelled)
    if (toI !== fromI || d.travel > 8) swallowUntil = Date.now() + 600;
    setTimeout(done, 190);
  }

  const cancelPress = () => { if (press) { clearTimeout(press.t); press.card.classList.remove('ord-armed'); press = null; } };
  const onDown = (e) => {
    if (drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const card = e.target.closest(itemSel); if (!card || !container.contains(card)) return;
    const onHandle = !!e.target.closest(handleSel);
    if (edit && !onHandle) return;                       // edit mode: only the handle starts a drag (buttons keep working)
    if (e.target.closest('button, input, select, textarea') && !onHandle) return;
    press = { card, x: e.clientX, y: e.clientY, id: e.pointerId, t: 0, mouse: e.pointerType === 'mouse', handle: onHandle };
    if (onHandle && edit) { lift(card, e); return; }   // visible handle: immediate
    // the long-press only ARMS the card (haptic + subtle highlight); it becomes a drag when the finger then actually moves. A hold without movement stays a tap.
    press.t = setTimeout(() => { if (press) { press.armed = true; press.card.classList.add('ord-armed'); try { navigator.vibrate?.(8); } catch { /* ignore */ } } }, longPressMs);
  };
  const onMove = (e) => {
    if (drag) { if (e.pointerId !== drag.id) return; drag.x = e.clientX; drag.y = e.clientY; drag.travel = Math.max(drag.travel, Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy)); place(); e.preventDefault(); return; }
    if (press?.armed && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 4) { const p = press; cancelPress(); lift(p.card, { clientX: p.x, clientY: p.y, pointerId: p.id }); if (drag) { drag.x = e.clientX; drag.y = e.clientY; drag.travel = Math.hypot(e.clientX - p.x, e.clientY - p.y); place(); } e.preventDefault(); return; }
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > (press.mouse ? 5 : 8)) {
      if (press.mouse) { const p = press; cancelPress(); lift(p.card, { clientX: p.x, clientY: p.y, pointerId: p.id }); drag && (drag.x = e.clientX, drag.y = e.clientY, place()); } else cancelPress();   // touch: moving = scrolling, never a drag
    }
  };
  const onUp = (e) => { cancelPress(); if (drag && e.pointerId === drag.id) finish(true); };
  const onCancel = (e) => { cancelPress(); if (drag && e.pointerId === drag.id) finish(false); };
  const onTouchMove = (e) => { if (drag || press?.armed) e.preventDefault(); };   // armed or lifted: the finger must not scroll the page                 // once lifted, the finger must not scroll the page (iOS decides at the first move)
  const onClick = (e) => { if (Date.now() < swallowUntil || drag) { e.preventDefault(); e.stopPropagation(); } };
  const onDragStart = (e) => e.preventDefault();   // links/images must not start the browser's own drag
  const onCtx = (e) => { if (press || drag) e.preventDefault(); };
  container.addEventListener('pointerdown', onDown); addEventListener('pointermove', onMove, { passive: false }); addEventListener('pointerup', onUp); addEventListener('pointercancel', onCancel);
  document.addEventListener('touchmove', onTouchMove, { passive: false }); container.addEventListener('click', onClick, true); container.addEventListener('contextmenu', onCtx); container.addEventListener('dragstart', onDragStart);

  return {
    setEdit(v) { edit = !!v; container.classList.toggle('ord-edit', edit); },
    /** Arrow buttons: move card `id` by `delta` places (animated with a quick FLIP), then report the new order. */
    move(id, delta) {
      const list = items(), i = list.findIndex((c) => +c.dataset.id === id), j = Math.max(0, Math.min(list.length - 1, i + delta)); if (i < 0 || i === j) return false;
      const before = new Map(list.map((c) => [c, c.getBoundingClientRect()])), card = list[i];
      if (j > i) list[j].after(card); else list[j].before(card);
      for (const c of items()) { const a = before.get(c), b = c.getBoundingClientRect(); const dx = a.left - b.left, dy = a.top - b.top; if (dx || dy) { c.style.transition = 'none'; c.style.transform = `translate3d(${dx}px,${dy}px,0)`; requestAnimationFrame(() => requestAnimationFrame(() => { c.style.transition = 'transform .2s cubic-bezier(.2,.8,.2,1)'; c.style.transform = ''; })); } }
      onReorder?.(ids()); return true;
    },
    ids,
    destroy() { cancelPress(); removeEventListener('pointermove', onMove); removeEventListener('pointerup', onUp); removeEventListener('pointercancel', onCancel); document.removeEventListener('touchmove', onTouchMove); container.removeEventListener('pointerdown', onDown); container.removeEventListener('click', onClick, true); container.removeEventListener('contextmenu', onCtx); container.removeEventListener('dragstart', onDragStart); },
  };
}
