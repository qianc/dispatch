// What Dispatch adds to a planning session's page when it gives it out (DISP-317), so that the owner
// can comment on it in place. It runs in the page, before the page's own scripts, and talks to the app
// through messages. The page can send the same messages: the app takes them for untrusted text.
//
// App to page: { dispatch: 'mode', mode: 'use' | 'comment' }, { dispatch: 'pins', pins: [{ id, n, selector, x, y }] }
// Page to app: { dispatch: 'ready' }, { dispatch: 'pick', pin: PagePin }, { dispatch: 'pin', id }

export const PAGE_BRIDGE = `(() => {
  const app = parent;
  const say = (m) => app.postMessage(m, '*');
  let commenting = false;

  // ---------- what was tapped ----------
  const line = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  const KINDS = { a: 'link', button: 'button', summary: 'button', input: 'field', textarea: 'field', select: 'field', img: 'image', svg: 'icon', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading', li: 'list item', label: 'label', th: 'table cell', td: 'table cell' };
  const kindOf = (el) => {
    const name = el.localName, type = (el.getAttribute('type') || '').toLowerCase();
    if (el.getAttribute('role') === 'button' || (name === 'input' && ['button', 'submit', 'reset'].includes(type))) return 'button';
    if (name === 'input' && (type === 'checkbox' || type === 'radio')) return type;
    return KINDS[name] || (el.children.length ? 'area' : 'text');
  };
  const labelOf = (el) => {
    const kind = kindOf(el);
    return line(el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('placeholder')
      || (el.labels && el.labels[0] && el.labels[0].innerText) || (kind === 'button' && el.value) || el.innerText || el.getAttribute('title') || el.getAttribute('name'));
  };
  const find = (selector) => {
    try { return selector ? document.querySelector(selector) : null; } catch { return null; }
  };
  const selectorOf = (el) => {
    const steps = [];
    for (let at = el; at && at !== document.documentElement; at = at.parentElement) {
      if (at.id && find('#' + CSS.escape(at.id)) === at) {
        steps.unshift('#' + CSS.escape(at.id));
        break;
      }
      let n = 1;
      for (let b = at.previousElementSibling; b; b = b.previousElementSibling) if (b.localName === at.localName) n++;
      steps.unshift(CSS.escape(at.localName) + (at === document.body ? '' : ':nth-of-type(' + n + ')'));
    }
    // the app takes 200 characters: of a longer way, the end that names no other element
    while (steps.join(' > ').length > 200) steps.shift();
    const selector = steps.join(' > ');
    try { return selector && document.querySelectorAll(selector).length === 1 && find(selector) === el ? selector : null; } catch { return null; }
  };
  const shown = (el) => el.getClientRects().length > 0;
  const viewOf = (el) => {
    const screen = el.closest('[data-screen]');
    if (screen) return line(screen.getAttribute('data-screen'));
    const hash = location.hash.slice(1);
    if (hash) try { return line(decodeURIComponent(hash)); } catch { return line(hash); }
    const h1 = [...document.querySelectorAll('h1')].find(shown);
    return h1 ? line(h1.innerText) : '';
  };
  const pick = (el, x, y) => {
    const r = el.getBoundingClientRect(), label = labelOf(el);
    say({ dispatch: 'pick', pin: {
      selector: selectorOf(el), text: kindOf(el) + (label ? ' "' + label + '"' : ''), view: viewOf(el),
      x: r.width ? (x - r.left) / r.width : 0.5, y: r.height ? (y - r.top) / r.height : 0.5, width: innerWidth,
    } });
  };

  // ---------- comment mode: the page does not notice a tap ----------
  // A disabled control gets no events, so its parent does, and elementFromPoint finds the control.
  const still = new CSSStyleSheet();
  const STILL = '* { cursor: pointer !important; -webkit-user-select: none !important; user-select: none !important } :disabled { pointer-events: none !important }';
  const setMode = (on) => {
    commenting = on;
    still.replaceSync(on ? STILL : '');
    if (!document.adoptedStyleSheets.includes(still)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
  };
  const elementAt = (x, y) => {
    still.replaceSync('');
    const el = document.elementFromPoint(x, y);
    still.replaceSync(STILL);
    return el;
  };
  const take = (e, placed) => {
    const at = placed ? elementAt(e.clientX, e.clientY) : e.target;
    if (!at || at === host) return;
    const el = at.closest('button, a, summary, svg') || at;
    const r = el.getBoundingClientRect();
    pick(el, placed ? e.clientX : r.left + r.width / 2, placed ? e.clientY : r.top + r.height / 2);
  };
  // the tap is taken when the finger lifts, not at its click: WebKit on a phone sends no click for an
  // element that does nothing. A finger that moves scrolls the page (pointercancel, or too far away).
  let down = null, taken = 0;
  const hold = (e) => {
    if (!commenting || !e.isTrusted || e.target === host) return;
    e.stopImmediatePropagation();
    if (e.type === 'pointerdown') down = e.isPrimary ? { x: e.clientX, y: e.clientY } : null;
    if (e.type === 'pointercancel') down = null;
    if (e.type === 'pointerup' && e.pointerType !== 'mouse' && down && e.isPrimary && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 10) {
      taken = Date.now();
      take(e, true);
    }
    // no click after a tap that is taken: the sheet that opens over the page would get it
    if (e.type === 'touchend' && e.cancelable && Date.now() - taken < 100) e.preventDefault();
    // not for touchstart: the page still scrolls
    if (e.type === 'mousedown' || e.type === 'click' || e.type === 'dblclick' || e.type === 'submit') e.preventDefault();
    // the click of a tap that is taken already; one from a keyboard or a screen reader is not
    if (e.type !== 'click' || Date.now() - taken < 1000) return;
    take(e, e.detail > 0);
  };
  for (const t of ['pointerdown', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click', 'dblclick', 'auxclick', 'submit']) addEventListener(t, hold, true);

  // ---------- the pins ----------
  const host = document.createElement('dispatch-pins');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none';
  const shade = host.attachShadow({ mode: 'closed' });
  const style = new CSSStyleSheet();
  style.replaceSync('button { all: initial; position: absolute; left: 0; top: 0; width: 44px; height: 44px; pointer-events: auto; cursor: pointer; touch-action: manipulation } span { position: absolute; transform: translate(-50%, -50%); box-sizing: border-box; min-width: 24px; height: 24px; padding: 0 6px; border: 2px solid #fff; border-radius: 12px; background: #0a66d8; color: #fff; font: 600 12px/20px system-ui, sans-serif; text-align: center; box-shadow: 0 1px 4px rgba(0, 0, 0, .45) }');
  shade.adoptedStyleSheets = [style];
  const EDGE = 14, STEP = 32;
  let pins = [], running = false;
  const place = () => {
    running = pins.length > 0;
    if (!running) return host.remove();
    if (!host.isConnected && document.documentElement) document.documentElement.append(host);
    const wide = document.documentElement.clientWidth, placed = [];
    const within = (n, min, max) => Math.max(min, Math.min(n, max));
    for (const { pin, el, n } of pins) {
      const at = find(pin.selector), r = at && shown(at) ? at.getBoundingClientRect() : null;
      const seen = r && r.right > 0 && r.left < wide;
      el.style.display = seen ? '' : 'none';
      if (!seen) continue;
      // on the top right corner, which has no text; where that is the page's edge, just inside it
      let x = within(r.right, EDGE, wide - EDGE);
      const y = Math.max(r.top, r.top < 0 ? EDGE - scrollY : EDGE);
      // the same corner again: to the left of the one that is there
      while (x > STEP && placed.some((p) => Math.abs(p.x - x) < STEP && Math.abs(p.y - y) < 24)) x -= STEP;
      placed.push({ x, y });
      // the 44 px to tap reach out of the element, so that a small one can still be tapped itself
      const left = within(x - EDGE, 0, wide - 44), top = y < EDGE ? y - 30 : Math.max(0, y - 30);
      el.style.transform = 'translate(' + left + 'px, ' + top + 'px)';
      n.style.left = x - left + 'px';
      n.style.top = y - top + 'px';
    }
    requestAnimationFrame(place);
  };
  const setPins = (list) => {
    pins = list.map((pin, i) => {
      const el = document.createElement('button'), n = document.createElement('span');
      n.textContent = String(pin.n);
      el.setAttribute('aria-label', 'Comment ' + pin.n);
      el.append(n);
      el.style.zIndex = list.length - i;
      el.addEventListener('click', () => say({ dispatch: 'pin', id: pin.id }));
      return { pin, el, n };
    });
    shade.replaceChildren(...pins.map((p) => p.el));
    if (!running) place();
  };

  // before the page's own listeners, which never see what is between the app and this script
  addEventListener('message', (e) => {
    if (e.source !== app || !e.data || typeof e.data !== 'object' || !('dispatch' in e.data)) return;
    e.stopImmediatePropagation();
    if (e.data.dispatch === 'mode') setMode(e.data.mode === 'comment');
    if (e.data.dispatch === 'pins' && Array.isArray(e.data.pins)) setPins(e.data.pins);
  }, true);
  say({ dispatch: 'ready' });
})();`;
