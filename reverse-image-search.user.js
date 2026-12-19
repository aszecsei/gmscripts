// ==UserScript==
// @name         Reverse Image Search Menu
// @namespace    gmscripts
// @version      1.0.0
// @description  Right-click any image to search for it on Google Lens, Bing, Yandex, TinEye, SauceNAO and more.
// @match        *://*/*
// @run-at       document-start
// @grant        GM_openInTab
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addElement
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  // Menu order. "%s" is replaced with the URL-encoded image address.
  // `on` is the default; the Settings panel overrides it per engine.
  const ENGINES = [
    { id: 'google', name: 'Google Lens', on: true, url: 'https://lens.google.com/uploadbyurl?url=%s' },
    { id: 'bing', name: 'Bing Visual Search', on: true, url: 'https://www.bing.com/images/search?view=detailv2&iss=sbi&form=SBIVSP&sbisrc=UrlPaste&q=imgurl:%s' },
    { id: 'yandex', name: 'Yandex Images', on: true, url: 'https://yandex.com/images/search?rpt=imageview&url=%s' },
    { id: 'tineye', name: 'TinEye', on: true, url: 'https://tineye.com/search?url=%s' },
    { id: 'saucenao', name: 'SauceNAO', on: true, url: 'https://saucenao.com/search.php?url=%s' },
    { id: 'iqdb', name: 'IQDB', on: false, url: 'https://iqdb.org/?url=%s' },
    { id: 'ascii2d', name: 'ascii2d', on: false, url: 'https://ascii2d.net/search/url/%s' },
    { id: 'tracemoe', name: 'trace.moe (anime scenes)', on: false, url: 'https://trace.moe/?url=%s' },
  ];

  const TRIGGERS = {
    click: 'Right-click',
    alt: 'Alt + right-click',
    ctrl: 'Ctrl + right-click',
  };

  // Images smaller than this (CSS px) in either dimension keep the browser menu: icons, emoji, spacers.
  const MIN_IMAGE_SIZE = 24;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XLINK_NS = 'http://www.w3.org/1999/xlink';
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  // ---------------------------------------------------------------- settings

  function loadSettings() {
    const saved = GM_getValue('settings', null) || {};
    return {
      trigger: Object.hasOwn(TRIGGERS, saved.trigger) ? saved.trigger : 'click',
      engines: Object.assign({}, saved.engines),
    };
  }

  function updateSettings(change) {
    const settings = loadSettings();
    change(settings);
    GM_setValue('settings', settings);
  }

  const engineOn = (engine, settings) => settings.engines[engine.id] ?? engine.on;
  const searchUrl = (engine, imageUrl) => engine.url.replace('%s', () => encodeURIComponent(imageUrl));

  function triggerMatches(e, trigger) {
    if (e.shiftKey) return false;
    if (trigger === 'alt') return e.altKey;
    if (trigger === 'ctrl') return e.ctrlKey;
    return true;
  }

  // ------------------------------------------------------- image detection

  function findImage(e) {
    const target = e.composedPath()[0];
    if (!target || target.nodeType !== 1) return null;
    if (target.isContentEditable || target.closest('input, textarea, select')) return null;

    const direct = imageFromElement(target);
    if (direct) return direct;

    // A keyboard-opened menu reports coordinates that are not on the target; don't guess.
    const { clientX: x, clientY: y } = e;
    const r = target.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) return null;

    const selection = getSelection();
    if (selection && !selection.isCollapsed && selection.containsNode(target, true)) return null;

    // Sites often cover images with transparent overlays or paint them as CSS backgrounds.
    // Look through the elements under the pointer, but stop at the first one holding text,
    // so right-clicking text over a picture keeps the browser menu.
    const root = target.getRootNode();
    const stack = typeof root.elementsFromPoint === 'function' ? root.elementsFromPoint(x, y) : document.elementsFromPoint(x, y);
    for (const el of stack) {
      if (el === host || el === document.body || el === document.documentElement) break;
      const found = imageFromElement(el);
      if (found) return found;
      if (hasText(el)) break;
      const bg = backgroundImageOf(el);
      if (bg) return bg;
    }
    return null;
  }

  function imageFromElement(el) {
    if (el.localName === 'img') {
      if (!bigEnough(el)) return null;
      const data = el.dataset;
      return describe(
        [
          largestFromSrcset(el.getAttribute('srcset')),
          el.currentSrc,
          el.src,
          largestFromSrcset(data.srcset),
          data.src,
          data.lazySrc,
          data.original,
        ],
        el.currentSrc || el.src,
      );
    }
    if (el.localName === 'image' && el.namespaceURI === SVG_NS) {
      const href = el.getAttribute('href') || el.getAttributeNS(XLINK_NS, 'href');
      return href && bigEnough(el) ? describe([href], href) : null;
    }
    return null;
  }

  function backgroundImageOf(el) {
    const bg = getComputedStyle(el).backgroundImage;
    if (!bg || !bg.includes('url(') || !bigEnough(el)) return null;
    const m = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)\s]*))\s*\)/.exec(bg);
    if (!m) return null;
    const url = (m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, '$1');
    return describe([url], url);
  }

  function bigEnough(el) {
    const r = el.getBoundingClientRect();
    return r.width >= MIN_IMAGE_SIZE && r.height >= MIN_IMAGE_SIZE;
  }

  function hasText(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentNode && node.parentNode.localName;
      if (parent !== 'script' && parent !== 'style' && parent !== 'noscript' && node.data.trim()) return true;
    }
    return false;
  }

  // Picks the highest-resolution candidate: engines match better on larger images.
  // Follows the HTML srcset grammar, so URLs that contain commas survive.
  function largestFromSrcset(srcset) {
    if (!srcset) return null;
    let best = null;
    let bestScore = 0;
    let i = 0;
    while (i < srcset.length) {
      while (i < srcset.length && /[\s,]/.test(srcset[i])) i++;
      const start = i;
      while (i < srcset.length && !/\s/.test(srcset[i])) i++;
      let url = srcset.slice(start, i);
      let descriptor = '';
      if (url.endsWith(',')) {
        url = url.replace(/,+$/, '');
      } else {
        const descStart = i;
        while (i < srcset.length && srcset[i] !== ',') i++;
        descriptor = srcset.slice(descStart, i).trim().split(/\s+/)[0];
      }
      if (!url) continue;
      const m = /^(\d*\.?\d+)[wx]$/i.exec(descriptor || '1x');
      const score = m ? parseFloat(m[1]) : 0;
      if (score > bestScore) {
        best = url;
        bestScore = score;
      }
    }
    return best;
  }

  function toAbsolute(url) {
    if (typeof url !== 'string' || !url.trim()) return null;
    try {
      return new URL(url.trim(), document.baseURI).href;
    } catch (_) {
      return null;
    }
  }

  function describe(candidates, display) {
    const urls = candidates.map(toAbsolute).filter(Boolean);
    const web = urls.find((u) => /^https?:/i.test(u));
    const url = web || urls[0];
    if (!url) return null;
    const info = {
      url,
      display: toAbsolute(display) || url,
      searchable: Boolean(web),
      local: false,
      scheme: url.slice(0, url.indexOf(':') + 1),
      name: 'Embedded image',
      sub: url.slice(0, url.indexOf(':') + 1) + ' URL',
    };
    if (web) {
      const u = new URL(web);
      const file = u.pathname.split('/').filter(Boolean).pop();
      info.local = isPrivateHost(u.hostname);
      info.name = file ? safeDecode(file) : u.hostname;
      info.sub = u.hostname;
    }
    return info;
  }

  function isPrivateHost(h) {
    return (
      (!h.includes('.') && !h.includes(':')) ||
      /\.(local|localhost|internal|lan|home\.arpa)$/i.test(h) ||
      /^(127|10)\.\d+\.\d+\.\d+$/.test(h) ||
      /^(192\.168|169\.254)\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      /^\[(::1\]|f[cd][0-9a-f]{2}:|fe80:)/i.test(h)
    );
  }

  function safeDecode(s) {
    try {
      return decodeURIComponent(s);
    } catch (_) {
      return s;
    }
  }

  // ------------------------------------------------------------------ actions

  function openTab(url, background) {
    GM_openInTab(url, { active: !background, insert: true, setParent: true });
  }

  // ----------------------------------------------------------------------- UI

  const CSS = `
    .panel {
      all: initial;
      --bg: #ffffff;
      --fg: #1d1d1f;
      --muted: #6e6e76;
      --hover: rgba(0, 0, 0, 0.07);
      --border: rgba(0, 0, 0, 0.13);
      --warn: #8a5300;
      --accent: #2f6fed;
      --on-accent: #ffffff;
      display: block;
      box-sizing: border-box;
      min-width: 230px;
      max-width: 320px;
      max-height: calc(100vh - 8px);
      overflow-y: auto;
      padding: 4px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
      color: var(--fg);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.2), 0 2px 6px rgba(0, 0, 0, 0.1);
      font: 13px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      color-scheme: light;
      direction: ltr;
      text-align: left;
      cursor: default;
      user-select: none;
      -webkit-user-select: none;
      outline: none;
    }
    @media (prefers-color-scheme: dark) {
      .panel {
        --bg: #2a2a2e;
        --fg: #ececf1;
        --muted: #a2a2ad;
        --hover: rgba(255, 255, 255, 0.09);
        --border: rgba(255, 255, 255, 0.14);
        --warn: #f2b860;
        --accent: #8ab4f8;
        --on-accent: #10213f;
        color-scheme: dark;
      }
    }
    *, *::before, *::after { box-sizing: border-box; }

    .head { display: flex; align-items: center; gap: 10px; padding: 6px 8px 6px 6px; }
    .thumb { flex: none; width: 44px; height: 44px; object-fit: cover; border-radius: 5px; background: var(--hover); }
    .meta { flex: 1; min-width: 0; }
    .title, .sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .title { font-weight: 600; }
    .sub { color: var(--muted); font-size: 12px; }
    .note { margin: 0 8px 6px; color: var(--warn); font-size: 12px; }
    .group { padding: 6px 10px 2px; color: var(--muted); font-size: 11px; }
    .empty { padding: 4px 10px 6px; color: var(--muted); }
    .sep { height: 1px; margin: 4px 6px; background: var(--border); }
    .hint { padding: 4px 10px 3px; color: var(--muted); font-size: 11px; }

    .item {
      all: unset;
      box-sizing: border-box;
      display: flex;
      align-items: center;
      gap: 16px;
      width: 100%;
      padding: 6px 10px;
      border-radius: 5px;
      white-space: nowrap;
      cursor: default;
    }
    .item:focus { background: var(--hover); }
    .item:disabled { color: var(--muted); opacity: 0.6; }
    .label { overflow: hidden; text-overflow: ellipsis; }
    .key { margin-left: auto; color: var(--muted); font-size: 12px; }

    .panel[role="dialog"] { width: 290px; max-width: none; padding: 12px 14px; }
    .panel[role="dialog"] .group { padding-left: 0; padding-right: 0; }
    .heading { margin-bottom: 2px; font-size: 14px; font-weight: 600; }
    .checks { padding: 2px 0 4px; }
    .check { display: flex; align-items: center; gap: 8px; padding: 3px 0; cursor: pointer; }
    .check input { margin: 0; accent-color: var(--accent); }
    select {
      width: 100%;
      margin-top: 4px;
      padding: 4px 6px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg);
      color: inherit;
      font: inherit;
    }
    .settings-hint { margin-top: 6px; color: var(--muted); font-size: 12px; }
    .actions { display: flex; justify-content: flex-end; margin-top: 12px; }
    .btn {
      all: unset;
      padding: 5px 16px;
      border-radius: 6px;
      background: var(--accent);
      color: var(--on-accent);
      font-weight: 600;
      cursor: pointer;
    }
    .btn:focus-visible, select:focus-visible, .check input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
  `;

  let host = null;
  let panel = null;
  let usePopover = false;
  let isOpen = false;
  let view = null; // 'menu' | 'settings'
  let current = null; // image info for the open menu; null when settings were opened from the extension
  let anchor = null; // {x, y} the menu was opened at
  let lastFocus = null;
  let passNextUntil = 0;
  const actions = new WeakMap();

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'role' || k.startsWith('aria-')) el.setAttribute(k, v);
      else el[k] = v;
    }
    for (const child of children) if (child != null && child !== false) el.append(child);
    return el;
  }

  function setImportant(el, styles) {
    for (const [k, v] of Object.entries(styles)) el.style.setProperty(k, v, 'important');
  }

  function addStyle(root, css) {
    // GM_addElement gets past pages whose Content-Security-Policy blocks inline <style>.
    if (typeof GM_addElement === 'function') {
      try {
        if (GM_addElement(root, 'style', { textContent: css })) return;
      } catch (_) {}
    }
    root.append(h('style', { textContent: css }));
  }

  function createHost() {
    host = document.createElement('reverse-image-search-menu');
    usePopover = typeof host.showPopover === 'function';
    if (usePopover) host.setAttribute('popover', 'manual');
    setImportant(host, {
      position: 'fixed',
      inset: 'auto',
      left: '0',
      top: '0',
      width: 'auto',
      height: 'auto',
      'max-width': 'none',
      'max-height': 'none',
      margin: '0',
      padding: '0',
      border: '0',
      background: 'none',
      overflow: 'visible',
      'z-index': '2147483647',
      transform: 'none',
      opacity: '1',
      visibility: 'visible',
      'pointer-events': 'auto',
    });
    const root = host.attachShadow({ mode: 'open' });
    addStyle(root, CSS);
    panel = h('div', { className: 'panel', tabIndex: -1 });
    root.append(panel);

    panel.addEventListener('click', onPanelClick);
    panel.addEventListener('auxclick', onPanelClick);
    panel.addEventListener('mousedown', (e) => {
      if (e.button === 1) e.preventDefault(); // no autoscroll on middle-click
    });
    panel.addEventListener('mouseover', (e) => {
      const item = view === 'menu' && e.target.closest('.item');
      if (item && !item.disabled) item.focus({ preventScroll: true });
    });
    panel.addEventListener('mouseleave', () => {
      if (view === 'menu') panel.focus({ preventScroll: true });
    });
  }

  // The menu must live inside a fullscreen element or open modal dialog, or it is hidden or inert.
  function mountPoint() {
    const fullscreen = document.fullscreenElement;
    if (fullscreen) return /^(img|video|canvas|iframe|embed|object)$/.test(fullscreen.localName) ? null : fullscreen;
    let modal = null;
    try {
      modal = document.querySelector('dialog:modal');
    } catch (_) {}
    return modal || document.documentElement;
  }

  function open(point, render) {
    const parent = mountPoint();
    if (!parent) return false;
    if (!host) createHost();
    lastFocus = deepActiveElement();
    parent.append(host);
    if (usePopover) {
      try {
        host.showPopover(); // top layer: above page popovers and every z-index
      } catch (_) {}
    }
    isOpen = true;
    anchor = point;
    render();
    return true;
  }

  function close(restoreFocus) {
    if (!isOpen) return;
    isOpen = false;
    view = null;
    host.remove();
    panel.replaceChildren();
    const previous = lastFocus;
    lastFocus = null;
    if (restoreFocus && previous && previous.isConnected && typeof previous.focus === 'function') {
      previous.focus({ preventScroll: true });
    }
  }

  function place() {
    const vw = Math.min(innerWidth, document.documentElement.clientWidth || innerWidth);
    const vh = Math.min(innerHeight, document.documentElement.clientHeight || innerHeight);
    const { width: w, height: ht } = panel.getBoundingClientRect();
    let left;
    let top;
    if (anchor) {
      left = anchor.x + 1 + w <= vw - 4 ? anchor.x + 1 : anchor.x - w - 1;
      top = anchor.y + 1 + ht <= vh - 4 ? anchor.y + 1 : anchor.y - ht - 1;
    } else {
      left = (vw - w) / 2;
      top = (vh - ht) / 3;
    }
    left = Math.max(4, Math.min(left, vw - w - 4));
    top = Math.max(4, Math.min(top, vh - ht - 4));
    setImportant(host, { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` });
  }

  function deepActiveElement() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  const fromUI = (e) => Boolean(host) && e.composedPath().includes(host);

  function item(label, { key, disabled, title, run, keepOpen }) {
    const button = h(
      'button',
      { className: 'item', type: 'button', role: 'menuitem', tabIndex: -1, disabled, title },
      h('span', { className: 'label' }, label),
      key ? h('span', { className: 'key' }, key) : null,
    );
    if (key) button.dataset.key = key.toLowerCase();
    actions.set(button, { run, keepOpen });
    return button;
  }

  const separator = () => h('div', { className: 'sep', role: 'separator' });

  function renderMenu() {
    view = 'menu';
    const info = current;
    const settings = loadSettings();
    const engines = ENGINES.filter((engine) => engineOn(engine, settings));
    const cannotSearch = !info.searchable;

    const thumb = h('img', { className: 'thumb', alt: '', decoding: 'async' });
    thumb.addEventListener('error', () => thumb.remove());
    thumb.src = info.display;

    const children = [
      h(
        'div',
        { className: 'head', role: 'none' },
        thumb,
        h(
          'div',
          { className: 'meta' },
          h('div', { className: 'title', title: info.searchable ? info.url : null }, info.name),
          h('div', { className: 'sub' }, info.sub),
        ),
      ),
    ];
    if (cannotSearch) {
      children.push(h('div', { className: 'note', role: 'none' }, `Search engines can't fetch ${info.scheme} images by URL.`));
    } else if (info.local) {
      children.push(h('div', { className: 'note', role: 'none' }, 'This image is on a private network. Online search engines probably can\'t reach it.'));
    }

    children.push(separator(), h('div', { className: 'group', role: 'none' }, 'Search with'));
    if (!engines.length) children.push(h('div', { className: 'empty', role: 'none' }, 'No search engines enabled.'));
    engines.forEach((engine, i) => {
      children.push(
        item(engine.name, {
          key: i < 9 ? String(i + 1) : '',
          disabled: cannotSearch,
          run: (background) => openTab(searchUrl(engine, info.url), background),
        }),
      );
    });
    if (engines.length > 1) {
      children.push(
        item('Search all', {
          key: 'A',
          disabled: cannotSearch,
          title: 'Opens every enabled engine in a background tab',
          run: () => engines.forEach((engine) => openTab(searchUrl(engine, info.url), true)),
        }),
      );
    }

    children.push(
      separator(),
      item('Open image in new tab', { run: (background) => openTab(info.url, background) }),
      item('Copy image address', { run: () => GM_setClipboard(info.url, 'text') }),
      separator(),
      item('Settings…', { keepOpen: true, run: renderSettings }),
    );
    if (settings.trigger === 'click') {
      children.push(h('div', { className: 'hint', role: 'none' }, 'Shift + right-click for the browser menu'));
    }

    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', 'Reverse image search');
    panel.replaceChildren(...children);
    place();
    panel.focus({ preventScroll: true });
  }

  function renderSettings() {
    view = 'settings';
    const settings = loadSettings();

    const checks = ENGINES.map((engine) => {
      const box = h('input', { type: 'checkbox', checked: engineOn(engine, settings) });
      box.addEventListener('change', () => updateSettings((s) => (s.engines[engine.id] = box.checked)));
      return h('label', { className: 'check' }, box, h('span', null, engine.name));
    });

    const select = h(
      'select',
      { 'aria-label': 'Show this menu on' },
      ...Object.entries(TRIGGERS).map(([value, label]) => h('option', { value }, label)),
    );
    select.value = settings.trigger;
    select.addEventListener('change', () => updateSettings((s) => (s.trigger = select.value)));

    const done = h('button', { className: 'btn', type: 'button' }, 'Done');
    done.addEventListener('click', () => {
      if (current) renderMenu();
      else close(true);
    });

    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Reverse image search settings');
    panel.replaceChildren(
      h('div', { className: 'heading' }, 'Reverse image search'),
      h('div', { className: 'group' }, 'Search engines'),
      h('div', { className: 'checks' }, ...checks),
      h('div', { className: 'group' }, 'Show this menu on'),
      select,
      h('div', { className: 'settings-hint' }, 'Shift + right-click always opens the browser menu.'),
      h('div', { className: 'actions' }, done),
    );
    place();
    checks[0].querySelector('input').focus({ preventScroll: true });
  }

  function activate(button, background, viaKeyboard) {
    const action = actions.get(button);
    if (!action || button.disabled) return;
    if (!action.keepOpen) close(viaKeyboard);
    action.run(background);
  }

  function onPanelClick(e) {
    if (view !== 'menu') return;
    if (e.type === 'auxclick' && e.button !== 1) return;
    const button = e.target.closest('.item');
    if (!button) return;
    e.preventDefault();
    activate(button, e.type === 'auxclick' || e.ctrlKey || e.metaKey, false);
  }

  function onKey(e) {
    if (!isOpen) return;
    const inside = fromUI(e);
    if (e.type !== 'keydown') {
      if (inside) e.stopImmediatePropagation(); // keep page hotkeys quiet while the menu has focus
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      close(true);
      return;
    }
    if (!inside) return;
    e.stopImmediatePropagation();
    if (view !== 'menu') return; // form controls in Settings handle their own keys

    const items = [...panel.querySelectorAll('.item:not(:disabled)')];
    if (!items.length) return;
    const i = items.indexOf(host.shadowRoot.activeElement);
    const down = () => items[(i + 1) % items.length];
    const up = () => items[i <= 0 ? items.length - 1 : i - 1];
    let next = null;
    switch (e.key) {
      case 'ArrowDown':
        next = down();
        break;
      case 'ArrowUp':
        next = up();
        break;
      case 'Tab':
        next = e.shiftKey ? up() : down();
        break;
      case 'Home':
        next = items[0];
        break;
      case 'End':
        next = items[items.length - 1];
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        if (i >= 0) activate(items[i], e.ctrlKey || e.metaKey, true);
        return;
      default: {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const match = items.find((b) => b.dataset.key === e.key.toLowerCase());
        if (match) {
          e.preventDefault();
          activate(match, false, true);
        }
        return;
      }
    }
    e.preventDefault();
    next.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------ events

  function onContextMenu(e) {
    if (isOpen) {
      if (fromUI(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      close(false);
    }
    // A right-click while the menu was open asks for the browser menu.
    if (Date.now() < passNextUntil) {
      passNextUntil = 0;
      return;
    }
    if (!triggerMatches(e, loadSettings().trigger)) return;
    const info = findImage(e);
    if (!info) return;

    const target = e.composedPath()[0];
    const r = target.getBoundingClientRect();
    const onTarget = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    const point = onTarget ? { x: e.clientX, y: e.clientY } : { x: r.left + r.width / 2, y: r.top + r.height / 2 };

    current = info;
    if (!open(point, renderMenu)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onPointerDown(e) {
    if (!isOpen || fromUI(e)) return;
    if (e.button === 2 || (IS_MAC && e.button === 0 && e.ctrlKey)) passNextUntil = Date.now() + 1000;
    close(false);
  }

  function openSettingsFromExtension() {
    close(false);
    current = null;
    open(null, renderSettings);
  }

  const closeQuietly = () => close(false);
  window.addEventListener('contextmenu', onContextMenu, true);
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKey, true);
  window.addEventListener('keypress', onKey, true);
  window.addEventListener('wheel', (e) => isOpen && !fromUI(e) && close(false), { capture: true, passive: true });
  window.addEventListener(
    'scroll',
    (e) => {
      if (isOpen && (e.target === document || e.target === document.documentElement)) close(false);
    },
    { capture: true, passive: true },
  );
  window.addEventListener('resize', closeQuietly);
  window.addEventListener('blur', closeQuietly);
  document.addEventListener('fullscreenchange', closeQuietly);

  if (window.top === window.self) GM_registerMenuCommand('Settings…', openSettingsFromExtension);
})();
