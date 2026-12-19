'use strict';

/* Shared DOM helpers + per-site adapters.
   Loaded before content.js; exposes `LLM` on the content-script global. */

var LLM = (function () {
  /* ---------------- selectors ---------------- */

  function fastQueryAll(selector, root) {
    try {
      return Array.prototype.slice.call((root || document).querySelectorAll(selector));
    } catch (_) {
      return [];
    }
  }

  // Walks open shadow roots. Throttled by the caller; Gemini's <rich-textarea>
  // is the main reason this exists.
  function deepQueryAll(selector) {
    const out = [];
    const seen = new Set();
    const add = (root) => {
      for (const el of fastQueryAll(selector, root)) {
        if (seen.has(el)) continue;
        seen.add(el);
        out.push(el);
      }
    };
    const walk = (root) => {
      for (const el of fastQueryAll('*', root)) {
        if (!el.shadowRoot) continue;
        add(el.shadowRoot);
        walk(el.shadowRoot);
      }
    };
    add(document);
    walk(document);
    return out;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('[hidden]')) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
  }

  // Every site marks "cannot send yet" differently: real [disabled],
  // aria-disabled, a rotating `disabled` class, or data-visually-disabled.
  // The class heuristic is deliberately limited to elements with no native
  // disabled state — Claude's enabled send button carries a class with
  // "disabled" in it (verified in a live dump: testid=chat-input-send,
  // disabled=false), so trusting the class on a real <button> vetoes a control
  // that is actually ready.
  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    const visuallyDisabled = el.getAttribute('data-visually-disabled');
    if (visuallyDisabled !== null && visuallyDisabled !== 'false') return true;
    if (!hasNativeDisabled(el) && typeof el.className === 'string' && /(^|\s|-)disabled(\s|-|$)/.test(el.className)) return true;
    return !isVisible(el);
  }

  function hasNativeDisabled(el) {
    return typeof el.disabled === 'boolean' && el.matches('button, input, select, textarea, fieldset, optgroup, option');
  }

  function waitFor(fn, timeout, interval) {
    interval = interval || 200;
    return new Promise((resolve) => {
      let hit;
      try {
        hit = fn();
      } catch (_) {
        hit = null;
      }
      if (hit) return resolve(hit);
      const deadline = Date.now() + timeout;
      const id = setInterval(() => {
        let v;
        try {
          v = fn();
        } catch (_) {
          v = null;
        }
        if (v) {
          clearInterval(id);
          resolve(v);
        } else if (Date.now() > deadline) {
          clearInterval(id);
          resolve(null);
        }
      }, interval);
    });
  }

  /* ---------------- text input ---------------- */

  function elText(el) {
    if (!el) return '';
    const raw = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText;
    return String(raw || '')
      .replace(/\u200b/g, '')
      .trim();
  }

  function selectAll(el) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      try {
        el.select();
      } catch (_) {
        try {
          el.setSelectionRange(0, el.value.length);
        } catch (_) {
          /* selection is best effort */
        }
      }
      return;
    }
    const sel = getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function execInsert(el, text) {
    el.focus();
    selectAll(el);
    try {
      return document.execCommand('insertText', false, text);
    } catch (_) {
      return false;
    }
  }

  // ProseMirror / Lexical style editors: one <p> per line, then an InputEvent.
  function buildParagraphs(el, text) {
    el.focus();
    el.textContent = '';
    for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
      const p = document.createElement('p');
      if (line) p.appendChild(document.createTextNode(line));
      else p.appendChild(document.createElement('br'));
      el.appendChild(p);
    }
    el.dispatchEvent(
      new InputEvent('input', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: text }),
    );
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  // React-controlled <textarea>: bypass React's value tracker.
  function nativeValue(el, text) {
    el.focus();
    const previous = el.value;
    const proto = Object.getPrototypeOf(el);
    const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, text);
    else el.value = text;
    const tracker = el._valueTracker;
    if (tracker && typeof tracker.setValue === 'function') tracker.setValue(previous);
    el.dispatchEvent(
      new InputEvent('input', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: text }),
    );
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  function normalizeText(value) {
    return String(value || '')
      .replace(/\u200b/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function matches(el, text) {
    if (!el || !el.isConnected) return false;
    const got = normalizeText(elText(el));
    const want = normalizeText(text);
    if (!want) return got === '';
    return got === want;
  }

  function pasteInto(el, text) {
    el.focus();
    selectAll(el);
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
      const cd = ev.clipboardData;
      if (!cd || cd.getData('text/plain') !== text) {
        try {
          Object.defineProperty(ev, 'clipboardData', { value: dt });
        } catch (_) {
          /* leave the browser's clipboardData */
        }
      }
      el.dispatchEvent(ev);
      return true;
    } catch (_) {
      return false;
    }
  }

  // Ordered fill strategies; the first one that lands wins.
  function fillStrategies(text, el) {
    const nativeOrParagraphs = function (target) {
      if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') {
        nativeValue(target, text);
        return true;
      }
      buildParagraphs(target, text);
      return true;
    };
    const exec = function (target) {
      return !!execInsert(target, text);
    };
    const paste = function (target) {
      return pasteInto(target, text);
    };
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
      return [nativeOrParagraphs, exec, paste];
    }
    return [paste, exec, nativeOrParagraphs];
  }

  // `opts.start` skips strategies already tried, so a caller can retry with the
  // next one — needed when a strategy renders the text without the app's state
  // ever seeing it. `opts.only` runs a single strategy index.
  function fill(el, text, opts) {
    const strategies = fillStrategies(text, el);
    const start = (opts && opts.start) || 0;
    const end = opts && typeof opts.only === 'number' ? Math.min(strategies.length, opts.only + 1) : strategies.length;
    for (let i = start; i < end; i++) {
      try {
        strategies[i](el);
      } catch (_) {
        /* try the next one */
      }
      if (matches(el, text)) return { ok: true, strategy: i };
    }
    return { ok: false, strategy: -1 };
  }

  /* ---------------- submitting ---------------- */

  function collect(selectors, deep) {
    const out = [];
    const seen = new Set();
    for (const sel of selectors) {
      for (const el of deep ? deepQueryAll(sel) : fastQueryAll(sel)) {
        if (seen.has(el)) continue;
        seen.add(el);
        out.push(el);
      }
    }
    return out;
  }

  // Vendor test ids rotate between builds ("send-button" → something else), but
  // the accessible name and the control's position in the composer's footer do
  // not. Name match first, then the nearest anonymous control.
  const SEND_NAME = /send|submit|发送|送信|發送/i;
  const NOT_SEND = /mic|voice|attach|upload|file|image|camera|search|setting|menu|model|think|tool|dictat|audio|video|share|copy|regenerate|stop|new chat/i;
  let warnedNoSend = false;

  function accessibleName(el) {
    return [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].filter(Boolean).join(' ').trim();
  }

  // Last resort when every selector in `sends` missed: look inside the
  // composer's own footer. Geometry is bounded to the bottom-right corner so the
  // mic / attachment / model-picker controls next to it are not candidates.
  function nearbySend(input, deep) {
    if (!input) return null;
    const anchor = input.getBoundingClientRect();
    const pool = collect(['button', '[role="button"]', '[role="menuitem"]'], deep).filter((el) => {
      if (el === input || input.contains(el) || el.contains(input)) return false;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      if (isDisabled(el)) return false;
      const name = accessibleName(el);
      if (name && NOT_SEND.test(name)) return false;
      return r.bottom > anchor.bottom - 48 && r.top < anchor.bottom + 80 && r.right > anchor.right - 200;
    });
    if (!pool.length) return null;

    const score = (el) => {
      const r = el.getBoundingClientRect();
      return Math.abs(r.bottom - anchor.bottom) + Math.abs(r.right - anchor.right) * 0.4;
    };
    pool.sort((a, b) => score(a) - score(b));

    const named = pool.find((el) => {
      const name = accessibleName(el);
      return SEND_NAME.test(name) && !NOT_SEND.test(name);
    });
    if (named) return named;

    const anonymous = pool.find((el) => !accessibleName(el) && !NOT_SEND.test(el.className || ''));
    if (anonymous) return anonymous;

    // Reached once per findSend() poll, so keep it out of the error console and
    // say it only once per page load.
    if (!warnedNoSend) {
      warnedNoSend = true;
      console.log('[llm-url-prompt] no send control in the composer footer, only:', pool.map((el) => `${el.tagName}[${accessibleName(el) || el.className || '?'}]`).join(', '));
    }
    return null;
  }

  // Prefers the send button nearest the composer; DeepSeek's is a generic
  // div[role=button] and needs geometry to disambiguate.
  function pickSend(selectors, input, deep) {
    const all = collect(selectors, deep);
    if (!all.length) return nearbySend(input, deep);
    const enabled = all.filter((el) => !isDisabled(el));
    if (!enabled.length) return null;
    if (!input) return enabled[0];

    const anchor = input.getBoundingClientRect();
    const ay = anchor.top + anchor.height / 2;
    const axRight = anchor.right;
    let best = null;
    let bestScore = Infinity;

    for (const el of enabled) {
      const r = el.getBoundingClientRect();
      const dy = Math.abs(r.top + r.height / 2 - ay);
      const dx = Math.max(0, r.left - axRight);
      const score = dy + dx * 0.5;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  function clickSend(btn) {
    if (!btn) return false;
    try {
      btn.click();
      return true;
    } catch (_) {
      /* try requestSubmit as a fallback */
    }
    if (btn.tagName === 'BUTTON' && btn.type === 'submit' && btn.form) {
      try {
        btn.form.requestSubmit(btn);
        return true;
      } catch (_) {
        /* nothing left to try */
      }
    }
    return false;
  }

  /* ---------------- adapters ---------------- */

  const sites = [
    {
      id: 'chatgpt',
      label: 'ChatGPT',
      conversationPath: /^\/(c|g)\/[^/]+/,
      inputs: [
        '#prompt-textarea[contenteditable="true"]',
        'div#prompt-textarea.ProseMirror',
        '#composer [contenteditable="true"][role="textbox"]',
        '[contenteditable="true"][class*="ProseMirror"]',
        // signed-out SSR composer (real textarea)
        'textarea#mobile-composer-prompt',
        'textarea[name="prompt-textarea"]',
        '[data-composer-editor-host] [contenteditable="true"]',
      ],
      // NOTE: the hidden textarea.wcDTda_fallbackTextarea is a11y-only and
      // React does not observe it — writing there never enables send.
      sends: [
        'button[data-testid="send-button"]',
        'button#composer-submit-button',
        'button[data-composer-submit]',
        'button[aria-label="Send prompt"]',
        'button[aria-label="Send message"]',
      ],
      isEmpty: (el) => !elText(el),
      postFillDelay: 60,
    },
    {
      id: 'gemini',
      label: 'Gemini',
      conversationPath: /^\/app\/[^/]+/,
      inputs: [
        'rich-textarea .ql-editor[contenteditable="true"]',
        'input-area-v2 rich-textarea > div',
        '.ql-editor[contenteditable="true"]',
        'rich-textarea > .ql-editor',
        'div[contenteditable="true"][role="textbox"][aria-label*="Ask Gemini" i]',
        '.text-input-field_textarea .ql-editor',
        // simplified home composer
        'initial-input-area-container textarea',
        '.initial-input-area-container textarea',
        'textarea[aria-label*="Ask" i]',
      ],
      // Google uses data-test-id, not data-testid.
      sends: [
        'button[data-test-id="send-button"]',
        'button.send-button',
        '.send-button-container.visible button',
        'mat-icon[data-mat-icon-name="send"]',
        'button[aria-label*="Send" i]',
        'button[aria-label*="送信"]',
        'button[aria-label*="发送"]',
        'button[aria-label*="發送"]',
      ],
      isEmpty: (el) => el.classList.contains('ql-blank') || !elText(el),
      postFillDelay: 800,
      shadowHint: true,
    },
    {
      id: 'claude',
      label: 'Claude',
      conversationPath: /^\/chat\/[^/]+/,
      inputs: [
        'div.ProseMirror[contenteditable="true"][data-testid="chat-input"]',
        '[data-composer-editor] .ProseMirror[contenteditable="true"]',
        '.ProseMirror[contenteditable="true"][aria-label="Write your prompt to Claude"]',
        '[data-chat-input-container] [contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"][aria-label*="Claude" i]',
        // pre-hydration static composer
        'textarea#static-composer-input',
      ],
      sends: [
        'button[data-testid="chat-input-send"]',
        'button[data-testid="code-prompt-send"]',
        'button[aria-label="Send message"]',
        'button[aria-label*="Send" i]',
      ],
      isEmpty: (el) => el.getAttribute('data-doc-empty') === 'true' || !elText(el),
      postFillDelay: 60,
    },
    {
      id: 'deepseek',
      label: 'DeepSeek',
      conversationPath: /^\/a\/chat\/s\/[^/]+/,
      inputs: [
        'textarea[name="search"]',
        'textarea#chat-input',
        'textarea[data-testid="chat-input"]',
        'textarea[placeholder*="Send a message" i]',
        'textarea[contenteditable="true"]',
      ],
      sends: [
        '.ds-icon-button',
        'div[role="button"].ds-icon-button',
        'div[role="button"][aria-label*="send" i]',
        'button[type="submit"]',
        '.ds-button.ds-button--primary',
      ],
      isEmpty: (el) => !elText(el),
      postFillDelay: 800,
    },
  ];

  function matchSite(hostname) {
    return (
      sites.find((s) => s.id === 'chatgpt' && /(^|\.)chatgpt\.com$|(^|\.)chat\.openai\.com$/.test(hostname)) ||
      sites.find((s) => s.id === 'gemini' && /(^|\.)gemini\.google\.com$/.test(hostname)) ||
      sites.find((s) => s.id === 'claude' && /(^|\.)claude\.ai$/.test(hostname)) ||
      sites.find((s) => s.id === 'deepseek' && hostname === 'chat.deepseek.com')
    );
  }

  // Wider diagnostics: every control near the composer with all four
  // disabled-marker values plus geometry, for when sending fails.
  function describeComposerControls(input) {
    if (!input) return 'no composer';
    const a = input.getBoundingClientRect();
    return collect(['button', '[role="button"]', '[role="menuitem"]'], true)
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width && r.height && r.bottom > a.top - 20 && r.top < a.bottom + 120;
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        const cls = typeof el.className === 'string' ? el.className : '';
        return (
          `${el.tagName}[${el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent.trim().slice(0, 24) || cls.slice(0, 32)}] ` +
          `testid=${el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '-'} ` +
          `disabled=${el.disabled === true} ariaDisabled=${el.getAttribute('aria-disabled')} ` +
          `visualDisabled=${el.hasAttribute('data-visually-disabled')} disabledClass=${/(^|\s|-)disabled(\s|-|$)/.test(cls)} ` +
          `at(${Math.round(r.left)},${Math.round(r.top)})`
        );
      })
      .join(' | ');
  }

  return {
    sites,
    matchSite,
    fastQueryAll,
    deepQueryAll,
    waitFor,
    isVisible,
    isDisabled,
    elText,
    matches,
    fill,
    pickSend,
    collect,
    clickSend,
    nativeValue,
    describeComposerControls,
  };
})();
