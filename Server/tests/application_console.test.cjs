const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const tick = () => new Promise(setImmediate);
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
};

// A small DOM/constraint-validation harness shared by the actual three scripts.
// Read the real HTML so form membership, input types and attributes stay realistic.
// Like browsers, form validation ignores disabled controls, but not hidden ones.
function app(hash = '', options = {}) {
  class Element {
    constructor(tagName, attrs = {}) {
      this.tagName = tagName.toUpperCase();
      this.attrs = {...attrs}; this.dataset = {}; this.children = []; this.parentElement = null;
      this.value = ''; this._text = ''; this.customValidity = ''; this.listeners = new Map();
      this.className = attrs.class || ''; this.type = attrs.type || '';
      this.hidden = 'hidden' in attrs; this.disabled = 'disabled' in attrs; this.required = 'required' in attrs;
      for (const [key, value] of Object.entries(attrs)) {
        if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
      }
      this.classList = {
        add: name => { this.className = [...new Set([...this.className.split(/\s+/), name])].join(' ').trim(); },
        remove: name => { this.className = this.className.split(/\s+/).filter(value => value !== name).join(' '); },
        toggle: name => {
          const present = this.className.split(/\s+/).includes(name);
          this.classList[present ? 'remove' : 'add'](name); return !present;
        },
      };
    }
    get textContent() { return this._text; }
    set textContent(value) { this._text = value; this.children = []; }
    set innerHTML(value) { this.textContent = value; }
    get innerHTML() { return this._text; }
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    replaceChildren(...children) { this.textContent = ''; children.forEach(child => this.appendChild(child)); }
    getAttribute(name) { return this.attrs[name] ?? null; }
    setAttribute(name, value) { this.attrs[name] = value; }
    removeAttribute(name) { delete this.attrs[name]; }
    addEventListener(name, listener) {
      if (!this.listeners.has(name)) this.listeners.set(name, []);
      this.listeners.get(name).push(listener);
    }
    focus() {} close() { this.open = false; } showModal() { this.open = true; }
    setCustomValidity(message) { this.customValidity = message; }
    get willValidate() { return !this.disabled && ['INPUT', 'TEXTAREA', 'SELECT'].includes(this.tagName); }
    reportValidity() {
      if (this.tagName === 'FORM') return this.querySelectorAll('input,textarea,select').every(field => field.reportValidity());
      if (!this.willValidate) return true;
      if (this.customValidity || (this.required && !this.value)) return false;
      return !this.value || this.type !== 'email' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.value);
    }
    matches(selector) {
      const excluded = selector.match(/:not\(([^)]+)\)/);
      if (excluded && this.matches(excluded[1])) return false;
      selector = selector.replace(/:not\([^)]+\)/g, '');
      const tag = selector.match(/^[a-z][\w-]*/i)?.[0];
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      const id = selector.match(/#([\w-]+)/)?.[1];
      if (id && this.attrs.id !== id) return false;
      for (const match of selector.matchAll(/\.([\w-]+)/g)) if (!this.className.split(/\s+/).includes(match[1])) return false;
      for (const [, name, , value] of selector.matchAll(/\[([\w-]+)(?:=(["'])(.*?)\2)?\]/g)) {
        const actual = ['hidden', 'disabled', 'required', 'open'].includes(name) ? this[name] ? '' : null : this.getAttribute(name);
        if (actual === null || (value !== undefined && actual !== value)) return false;
      }
      return true;
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
    querySelectorAll(selector) {
      const selectors = selector.split(',').map(value => value.trim().split(/\s+(?:>\s+)?/));
      const matches = (node, parts) => {
        if (!node.matches(parts.at(-1))) return false;
        let ancestor = node.parentElement;
        for (let index = parts.length - 2; index >= 0; index--) {
          while (ancestor && !ancestor.matches(parts[index])) ancestor = ancestor.parentElement;
          if (!ancestor) return false;
          ancestor = ancestor.parentElement;
        }
        return true;
      };
      const result = [];
      const visit = node => {
        if (selectors.some(parts => matches(node, parts))) result.push(node);
        node.children.forEach(visit);
      };
      this.children.forEach(visit); return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  const document = new Element('document'), elements = new Map();
  const stack = [document], voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const html = fs.readFileSync(path.join(__dirname, '../app/static/console.html'), 'utf8');
  for (const [, closing, tag, raw] of html.matchAll(/<(\/)?([a-z][\w-]*)([^>]*?)>/gi)) {
    if (closing) {
      const index = stack.findLastIndex(node => node.tagName === tag.toUpperCase());
      if (index > 0) stack.length = index;
      continue;
    }
    const attrs = Object.fromEntries([...raw.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)].map(([, key, value]) => [key, value || '']));
    const node = stack.at(-1).appendChild(new Element(tag, attrs));
    if (attrs.id) elements.set(attrs.id, node);
    if (!voidTags.has(tag.toLowerCase()) && !raw.endsWith('/')) stack.push(node);
  }
  document.getElementById = id => {
    assert.ok(elements.has(id), `Missing HTML element: ${id}`); return elements.get(id);
  };
  document.createElement = tag => new Element(tag);
  document.hidden = false;
  const $ = document.getElementById;
  const location = {}, requests = [], storage = new Map();
  const setLocation = address => {
    const url = new URL(address, 'http://localhost' + (location.pathname || '/'));
    for (const key of ['pathname', 'search', 'hash', 'protocol', 'host']) location[key] = url[key];
  };
  setLocation('/' + hash);
  const context = vm.createContext({URL, URLSearchParams, Blob, Intl, document, location, console,
    history: {replaceState: (_state, _unused, address) => setLocation(address), pushState: (_state, _unused, address) => setLocation(address)},
    navigator: {locks: {request: (_name, work) => work()}},
    localStorage: {getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key)},
    addEventListener() {}, window: {addEventListener() {}, scrollTo() {}},
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() {},
    WebSocket: class { static OPEN = 1; close() {} send() {} },
    fetch: async (url, request) => {
      if (url === '/api/auth/config') return {ok: true, json: async () => ({bootstrap_available: false, email_available: true, totp_available: true})};
      requests.push({url, body: request.body && JSON.parse(request.body)});
      if (options.fetch) return options.fetch(url, request);
      return {ok: true, json: async () => ({message: 'Email accodata.', devices: []})};
    },
  });
  for (const file of ['console.js', 'account.js', 'application.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static', file), 'utf8'), context, {filename: file});
  }
  const event = target => ({target, button: 0, preventDefault() {}});
  const click = id => $(id).onclick(event($(id)));
  const navigate = async address => {
    const anchor = new Element('a', {href: address, 'data-route': ''});
    for (const listener of document.listeners.get('click') || []) listener(event(anchor));
    await tick();
  };
  const input = (id, value) => {
    const field = $(id); field.value = value;
    for (const listener of field.listeners.get('input') || []) listener(event(field));
  };
  return {$, requests, location, click, input, navigate, run: code => vm.runInContext(code, context)};
}

test('a hidden reset-password mismatch cannot block requesting another recovery email', async () => {
  const a = app('#reset=reset-link'); await tick();
  a.input('newPassword', 'Foresta!Blu9Orizzonte');
  a.input('newPasswordConfirm', 'Montagna!Verde7Sentiero');
  await a.click('consumeReset');
  assert.equal(a.requests.length, 0);
  assert.match(a.$('newPasswordConfirm').customValidity, /non coincidono/);

  await a.navigate('/login'); await a.navigate('/forgot-password');
  a.input('recoveryEmail', 'owner@example.com');
  await a.click('requestReset');
  assert.deepEqual(a.requests, [{url: '/api/auth/password-reset-request', body: {email: 'owner@example.com'}}]);
  assert.equal(a.run('linkToken'), 'reset-link');
  assert.equal(a.$('recoveryStatus').textContent, 'Email accodata.');
});

for (const action of ['reset', 'verify']) test(`a hidden malformed email cannot block an explicit ${action} confirmation`, async () => {
  const a = app(`#${action}=email-link`); await tick();
  await a.navigate('/login'); await a.navigate('/forgot-password');
  a.input('recoveryEmail', 'malformed-email');
  await a.click('requestReset');
  assert.equal(a.requests.length, 0);

  await a.navigate(action === 'reset' ? '/reset-password' : '/verify-email');
  if (action === 'reset') {
    a.input('newPassword', 'Foresta!Blu9Orizzonte');
    a.input('newPasswordConfirm', 'Foresta!Blu9Orizzonte');
  }
  await a.click(action === 'reset' ? 'consumeReset' : 'consumeVerify');
  assert.equal(a.requests.length, 1);
  assert.equal(a.requests[0].url, action === 'reset' ? '/api/auth/password-reset' : '/api/auth/email-verify');
  assert.equal(a.requests[0].body.token, 'email-link');
  assert.equal(a.run('linkToken'), '');
});

test('changing recovery mode keeps an already submitted reset alive', async () => {
  const result = deferred();
  const a = app('#reset=pending-link', {fetch: () => result.promise}); await tick();
  a.input('newPassword', 'Foresta!Blu9Orizzonte');
  a.input('newPasswordConfirm', 'Foresta!Blu9Orizzonte');
  const pending = a.click('consumeReset');
  assert.equal(a.requests[0].body.token, 'pending-link');
  await a.navigate('/forgot-password');
  assert.equal(a.run('linkToken'), 'pending-link');
  result.resolve({ok: true, json: async () => ({})}); await pending;
  assert.equal(a.run('linkToken'), '');
  assert.match(a.$('recoveryStatus').textContent, /Password aggiornata/);
  assert.equal(a.requests.length, 1);
});
