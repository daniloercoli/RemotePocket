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
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() {}, clearInterval() {}, performance,
    WebSocket: class { static OPEN = 1; close() {} send() {} },
    fetch: async (url, request) => {
      if (url === '/api/auth/config') return {ok: true, json: async () => ({bootstrap_available: false, email_available: true, totp_available: true, ...options.config})};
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

const publicConfig = {email_verification_required: true, unverified_account_ttl_minutes: 30};
const submit = (a, id) => a.$(id).onsubmit({preventDefault() {}});

test('Android download is offered on login and dashboard only with a staged APK', async () => {
  const missing = app('');
  const enabled = app('', {config: {android_download: {version: '0.3.0', size_bytes: 42000000}}});
  await tick();
  for (const id of ['loginAndroid', 'dashboardAndroid']) {
    assert.equal(missing.$(id).hidden, true);
    const link = enabled.$(id);
    assert.equal(link.hidden, false);
    assert.equal(link.getAttribute('href'), '/download/RemotePocket.apk');
    assert.equal(link.querySelector('img').src, '/download/android.svg');
    assert.equal(link.querySelector('.apk-details').textContent, 'APK · v0.3.0 · 42 MB');
  }
});

for (const path of ['/setup', '/register']) test(path + ' requires verification and never logs in automatically', async () => {
  const a = app('', {
    config: {...publicConfig, bootstrap_available: path === '/setup'},
    fetch: async () => ({ok: true, status: 202, json: async () => ({verification_required: true, message: 'Controlla la posta.'})}),
  });
  await tick(); await a.navigate(path);
  assert.equal(a.$('email').required, true);
  assert.equal(a.$('emailOptional').hidden, true);
  a.input('username', 'visitor');
  a.input('password', 'Foresta!Blu9Orizzonte');
  a.input('passwordConfirm', 'Foresta!Blu9Orizzonte');
  a.input('email', 'visitor@example.com');
  await submit(a, 'credentialsForm');
  assert.deepEqual(a.requests.map(item => item.url), [path === '/setup' ? '/api/auth/bootstrap' : '/api/auth/register']);
  assert.equal(a.location.pathname, '/verify-email');
  assert.equal(a.$('pendingRegistration').hidden, false);
  assert.match(a.$('verificationInstructions').textContent, /10 minuti/);
  assert.match(a.$('registrationExpiry').textContent, /30 minuti dalla registrazione/);
  assert.equal(a.$('registrationEmail').value, 'visitor@example.com');
  assert.equal(a.$('password').value + a.$('passwordConfirm').value, '');
  assert.equal(a.run('state.token || state.refreshToken'), '');
  await submit(a, 'resendRegistrationForm');
  assert.deepEqual(a.requests.at(-1), {url: '/api/auth/registration-verification-request', body: {email: 'visitor@example.com'}});
  assert.equal(a.$('registrationStatus').textContent, 'Controlla la posta.');
});

test('the console respects a shorter signup lifetime than the email link', async () => {
  const a = app('', {config: {...publicConfig, unverified_account_ttl_minutes: 1}});
  await tick(); await a.navigate('/verify-email');
  assert.match(a.$('verificationInstructions').textContent, /un minuto/);
  assert.match(a.$('registrationExpiry').textContent, /un minuto dalla registrazione/);
  assert.equal(a.$('resendRegistrationForm').hidden, true);
});

test('a rate limited signup displays the server delay without retrying', async () => {
  const a = app('', {config: publicConfig, fetch: async () => ({
    ok: false, status: 429, headers: {get: name => name === 'Retry-After' ? '601' : null},
    json: async () => ({detail: 'Rate limit exceeded'}),
  })});
  await tick(); await a.navigate('/register');
  a.input('username', 'visitor'); a.input('email', 'visitor@example.com');
  a.input('password', 'Foresta!Blu9Orizzonte'); a.input('passwordConfirm', 'Foresta!Blu9Orizzonte');
  await submit(a, 'credentialsForm');
  assert.equal(a.location.pathname, '/register');
  assert.equal(a.requests.length, 1);
  assert.match(a.$('authStatus').textContent, /11 minuti/);
  assert.equal(a.$('email').value, 'visitor@example.com');
  assert.equal(a.$('password').value, '');
});

test('one login field accepts an email and keeps the existing rate limit feedback', async () => {
  const a = app('', {config: publicConfig, fetch: async () => ({
    ok: false, status: 429, headers: {get: name => name === 'Retry-After' ? '39' : null},
    json: async () => ({detail: 'Rate limit exceeded'}),
  })});
  await tick(); await a.navigate('/register');
  assert.equal(a.$('username').maxLength, 30);
  assert.equal(a.$('username').pattern, '[a-zA-Z0-9_]{3,30}');
  await a.navigate('/login');
  assert.equal(a.$('usernameLabel').textContent, 'Nome utente o email');
  assert.equal(a.$('username').maxLength, 255);
  assert.equal(a.$('email').disabled, true);
  const address = 'visitor.long.address+desk@example.com';
  a.input('username', address); a.input('password', 'Foresta!Blu9Orizzonte');
  await submit(a, 'credentialsForm');
  assert.deepEqual(a.requests, [{url: '/api/auth/login', body: {username: address, password: 'Foresta!Blu9Orizzonte'}}]);
  assert.match(a.$('authStatus').textContent, /39 secondi/);
  assert.equal(a.$('password').value, '');
  await a.navigate('/setup');
  assert.equal(a.$('usernameLabel').textContent, 'Nome utente');
  assert.equal(a.$('username').maxLength, 30);
});

test('a pending login opens resend without revealing an address', async () => {
  const a = app('', {config: publicConfig, fetch: async () => ({
    ok: false, status: 403, json: async () => ({code: 'email_verification_required', detail: 'Verifica email'}),
  })});
  await tick(); await a.navigate('/login');
  assert.equal(a.$('pendingLink').hidden, false);
  a.input('username', 'visitor'); a.input('password', 'Foresta!Blu9Orizzonte');
  await submit(a, 'credentialsForm');
  assert.equal(a.location.pathname, '/verify-email');
  assert.equal(a.$('registrationEmail').value, '');
  assert.equal(a.$('pendingRegistration').hidden, false);
  await a.navigate('/login');
  a.input('username', 'visitor@example.com'); a.input('password', 'Foresta!Blu9Orizzonte');
  await submit(a, 'credentialsForm');
  assert.equal(a.location.pathname, '/verify-email');
  assert.equal(a.$('registrationEmail').value, 'visitor@example.com');
});

test('public registration requires email delivery but existing logins remain available', async () => {
  const a = app('', {config: {...publicConfig, email_available: false}});
  await tick(); await a.navigate('/register');
  assert.equal(a.$('registrationUnavailable').hidden, false);
  assert.equal(a.$('credentialsSubmit').disabled, true);
  await a.navigate('/verify-email');
  assert.equal(a.$('resendRegistration').disabled, true);
  await a.navigate('/login');
  assert.equal(a.$('email').required, false);
  assert.equal(a.$('credentialsSubmit').disabled, false);
});

test('a verification fragment requires explicit confirmation or can be replaced', async () => {
  const a = app('#verify=old-link', {config: publicConfig});
  await tick();
  assert.equal(a.location.hash, '');
  assert.equal(a.$('consumeVerify').hidden, false);
  assert.equal(a.$('pendingRegistration').hidden, true);
  assert.equal(a.requests.length, 0);
  await a.click('newVerificationLink');
  assert.equal(a.run('linkToken'), '');
  assert.equal(a.$('pendingRegistration').hidden, false);
  assert.equal(a.requests.length, 0);
});

test('the pairing warning links to existing devices without creating a code', async () => {
  const a = app(); await tick();
  a.run('state.token = "local-owner"');
  await a.navigate('/app');
  a.$('deviceSearch').value = 'unrelated';
  a.$('deviceStatus').value = 'online';
  a.run(`
    for (const listener of document.listeners.get('click')) {
      listener({target: document.querySelector('[data-pairing]'), button: 0, preventDefault() {}});
    }
  `);
  assert.equal(a.$('pairingDialog').open, true);
  assert.ok(a.$('pairingDialog').querySelector('.notice.warning'));
  a.run(`
    for (const listener of document.listeners.get('click')) {
      listener({target: $('pairingDialog').querySelector('a[href="/app/devices"]'), button: 0, preventDefault() {}});
    }
  `);
  await tick();
  assert.equal(a.location.pathname, '/app/devices');
  assert.equal(a.$('pairingDialog').open, false);
  assert.equal(a.$('deviceSearch').value, '');
  assert.equal(a.$('deviceStatus').value, '');
  assert.deepEqual(a.requests.map(item => item.url), ['/api/devices']);
});

test('the waiting session shows both full fingerprints only until verification', async () => {
  const a = app(); await tick();
  a.run(fs.readFileSync(path.join(__dirname, '../app/static/e2ee.js'), 'utf8'));
  await a.run(`
    RemotePocketE2EE.Session.prototype.start = async function () {};
    const pendingSession = {sessionId: 'session', deviceId: 'phone'};
    state.sessions.set('session', pendingSession);
    selectSession('session');
    beginSessionE2ee(pendingSession, {}, {
      e2eeIdentity: {browserId: 'abcd'.repeat(16)}, devicePin: '1234'.repeat(16)
    });
  `);
  const waiting = a.$('screenEmpty');
  assert.equal(waiting.querySelector('code').textContent, Array(16).fill('abcd').join(' '));
  assert.equal(waiting.querySelectorAll('code')[1].textContent, Array(16).fill('1234').join(' '));
  assert.equal(a.$('connectionStats').hidden, false);
  assert.equal(a.$('connectionEncryption').textContent, 'In verifica');
  assert.equal(a.$('connectionRoute').textContent, '—');
  assert.equal(a.$('sendTextButton').disabled, true);
  a.run('pendingSession.e2ee.ready = true; pendingSession.e2ee.onReady()');
  assert.equal(waiting.querySelector('code'), null);
  assert.equal(a.$('connectionEncryption').textContent, 'E2EE attiva');
  assert.equal(a.$('sendTextButton').disabled, false);
});

test('Live HD needs Android readiness and a decoded frame, and detaches on tab change', async () => {
  const a = app(); await tick();
  a.run(`
    const sent = [];
    const live = {sessionId: 'live', deviceId: 'phone', video: true, stream: {}, closing: false,
      e2ee: {ready: true, sendInput: msg => sent.push(msg), close() {this.ready = false;}}};
    const swipe = () => sendWs({type: 'input_swipe', sessionId: 'live'});
    state.sessions.set('live', live);
    state.sessions.set('other', {sessionId: 'other', deviceId: 'second'});
    selectSession('live');
    swipe();
  `);
  const video = a.$('screenVideo');
  assert.equal(video.hidden, true);
  assert.equal(a.$('videoPending').hidden, false);
  assert.equal(a.$('sendTextButton').disabled, true);
  a.run("handleWsMessage({type: 'e2ee_ready', sessionId: 'live'}); swipe()");
  assert.ok(video.srcObject);
  assert.equal(a.run('sent.length'), 0);
  Object.assign(video, {readyState: 2, videoWidth: 720, videoHeight: 1600});
  video.onloadeddata();
  assert.equal(a.$('videoPending').hidden, true);
  assert.equal(a.$('sendTextButton').disabled, false);
  assert.equal(video.hidden, false);
  a.run('swipe()');
  assert.equal(a.run('sent[0].screenWidth'), 720);
  assert.equal(a.run('sent[0].screenHeight'), 1600);
  const late = video.onresize;
  a.run("selectSession('other')");
  assert.equal(video.srcObject, null);
  assert.equal(video.hidden, true);
  late();
  assert.equal(a.run('state.frameWidth'), 0);
  a.run("selectSession('live'); swipe()");
  assert.equal(a.run('sent.length'), 1);
  Object.assign(video, {videoWidth: 1600, videoHeight: 720});
  video.onloadeddata();
  assert.equal(a.run('state.frameWidth'), 1600);
  a.run("closeSession('live')");
  assert.equal(video.srcObject, null);
  assert.equal(video.hidden, true);
});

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
