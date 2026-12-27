const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../app/static/console.js"), "utf8");
const jpeg = new Uint8Array([0xff, 0xd8, 0, 0xfe, 0xff, 0xd9]);

function frame(overrides = {}) {
  const header = new TextEncoder().encode(JSON.stringify({
    type: "screen_frame", sessionId: "session", frameId: 1,
    width: 100, height: 200, format: "jpeg", note: "caffè ☕", ...overrides,
  }));
  const buffer = new ArrayBuffer(4 + header.length + jpeg.length);
  new DataView(buffer).setUint32(0, header.length, true);
  new Uint8Array(buffer, 4, header.length).set(header);
  new Uint8Array(buffer, 4 + header.length).set(jpeg);
  return buffer;
}

function consoleApp() {
  const elements = new Map();
  const blobs = new Map();
  const revoked = [];
  const storage = new Map();
  const intervals = [];
  const events = new Map();
  const controls = [];
  let nextUrl = 0;
  class FakeWebSocket {
    static OPEN = 1;
    constructor() { this.binaryType = "blob"; this.readyState = 1; this.sent = []; }
    close() { this.readyState = 3; }
    send(message) { this.sent.push(JSON.parse(message)); }
    deliver(data) {
      // Emulate the browser default so a missing binaryType assignment fails.
      this.onmessage({ data: data instanceof ArrayBuffer && this.binaryType === "blob"
        ? new Blob([data]) : data });
    }
  }
  const scope = vm.createContext({
    Blob, ArrayBuffer, Uint8Array, DataView, TextDecoder,
    setInterval(callback, delay) { const timer = {callback, delay}; intervals.push(timer); return timer; },
    clearInterval(timer) { timer.cancelled = true; }, setTimeout() {}, clearTimeout() {},
    addEventListener(name, callback) { events.set(name, callback); },
    console: { info() {}, debug() {}, error() {} },
    localStorage: { getItem: key => storage.get(key), removeItem(key) {storage.delete(key);}, setItem(key,value) {storage.set(key,value);} },
    navigator: {locks: {request: (_name, work) => work()}},
    location: { protocol: "http:", host: "localhost" },
    WebSocket: FakeWebSocket,
    RemotePocketE2EE: {Session: class {async start() {} close() {this.ready = false;}}},
    URL: {
      createObjectURL(blob) {
        const url = `blob:frame-${++nextUrl}`;
        blobs.set(url, blob);
        return url;
      },
      revokeObjectURL: (url) => revoked.push(url),
    },
    document: {
      hidden: false,
      addEventListener(name, callback) { events.set(`document:${name}`, callback); },
      createElement() { return { setAttribute() {}, appendChild() {} }; },
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, { appendChild() {}, removeAttribute(name) { delete this[name]; } });
        return elements.get(id);
      },
      querySelectorAll(selector) {
        return selector === "[data-action]" ? [this.getElementById("wakeScreen")] : [];
      },
    },
  });
  vm.runInContext(source, scope);
  vm.runInContext("state.token = 'test'; connectConsoleWs();", scope);
  const ws = vm.runInContext("state.ws", scope);
  const start = (socket = ws, sessionId = "session") => {
    vm.runInContext("state.pendingDeviceAuth.set('device', {ws: state.ws, serverProof: 'test-server-proof', e2eeIdentity: {}, devicePin: 'a'.repeat(64)})", scope);
    socket.deliver(JSON.stringify({
      type: "session_started", sessionId, deviceId: "device", serverProof: "test-server-proof",
    }));
    const session = vm.runInContext(`state.sessions.get(${JSON.stringify(sessionId)})`, scope);
    session.e2ee = {ready: true, sendInput(message) {controls.push(JSON.parse(JSON.stringify(message))); return true;}, close() {this.ready = false;}};
  };
  const deliverFrame = packet => {
    let sessionId = "session";
    try {sessionId = JSON.parse(new TextDecoder().decode(new Uint8Array(packet, 4, new DataView(packet).getUint32(0, true)))).sessionId;} catch (_) {}
    scope.framePacket = packet;
    vm.runInContext(`handleBinaryMessage(framePacket, ${JSON.stringify(sessionId)})`, scope);
  };
  return { ws, scope, elements, blobs, revoked, start, intervals, events, controls, deliverFrame };
}

test("wake works on the verified JPEG channel before the first frame and stays out of Live", () => {
  const {scope, elements, controls, start, deliverFrame} = consoleApp();
  start();
  const button = elements.get("wakeScreen");
  button.dataset = {action: "WAKE_SCREEN"};
  vm.runInContext("showSession()", scope);
  assert.equal(button.hidden, false);
  assert.equal(elements.get("screenStandby").hidden, false);
  assert.equal(elements.get("standbyTitle").textContent, "In attesa dello schermo");
  button.onclick();
  assert.deepEqual(controls, [{type: "input_global_action", sessionId: "session", action: "WAKE_SCREEN"}]);
  deliverFrame(frame({displayState: "off"}));
  assert.equal(elements.get("frameInfo").textContent, "Schermo spento");
  assert.equal(elements.get("standbyTitle").textContent, "Schermo spento");
  deliverFrame(frame({frameId: 2, displayState: "locked"}));
  assert.equal(elements.get("screenStandby").hidden, true);
  assert.match(elements.get("frameInfo").textContent, /Telefono bloccato/);
  deliverFrame(frame({frameId: 3, displayState: "on"}));
  assert.match(elements.get("frameInfo").textContent, /frame 3/);
  vm.runInContext('state.sessions.get("session").video = true; showSession()', scope);
  assert.equal(button.hidden, true);
  button.onclick();
  assert.equal(controls.length, 1);
});

test("live stats follow the selected session, ignore stale answers and stop on close", async () => {
  const {scope, elements, intervals} = consoleApp();
  const run = script => vm.runInContext(script, scope);
  const text = id => elements.get(id).textContent;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  let now = 1000, answer;
  scope.performance = {now: () => now};
  scope.first = {ready: true, receivedBytes: 500, sentBytes: 150, close() {this.ready = false;},
    connectionPath: () => new Promise(resolve => {answer = resolve;})};
  scope.second = {...scope.first, connectionPath: async () => ({route: "turn", rttMs: 42})};
  run(`
    state.sessions.set("a", {sessionId: "a", e2ee: first});
    state.sessions.set("b", {sessionId: "b", e2ee: second});
    selectSession("a"); showSession(); showSession();
  `);
  assert.equal(intervals.filter(timer => timer.delay === 2000).length, 1);
  const old = intervals.at(-1);
  assert.equal(text("connectionBandwidth"), "—");
  assert.equal(text("connectionRoute"), "—");
  run('selectSession("b")');
  await flush();
  assert.equal(old.cancelled, true);
  answer({route: "p2p", rttMs: 1});
  await flush();
  assert.equal(text("connectionRoute"), "Relay TURN");
  assert.equal(text("connectionRtt"), "42 ms");
  assert.equal(text("connectionEncryption"), "E2EE attiva");
  now += 2500;
  scope.second.receivedBytes += 312500;
  scope.second.sentBytes += 62500;
  const active = intervals.at(-1);
  active.callback();
  await flush();
  assert.equal(text("connectionBandwidth"), "1,2 Mbit/s");
  assert.match(elements.get("connectionBandwidth").title, /1 Mbit\/s.*200 kbit\/s/);
  scope.second.connectionPath = async () => ({route: "p2p", rttMs: 0});
  now += 2000;
  active.callback();
  await flush();
  assert.equal(text("connectionBandwidth"), "0 bit/s");
  assert.equal(text("connectionRoute"), "P2P diretto");
  assert.equal(text("connectionRtt"), "<1 ms");
  scope.second.connectionPath = async () => { throw Error("unavailable"); };
  now += 2000;
  active.callback();
  await flush();
  assert.equal(text("connectionRoute"), "—");
  assert.equal(text("connectionRtt"), "—");
  assert.equal(text("connectionEncryption"), "E2EE attiva");
  elements.get("endSessionButton").onclick();
  assert.equal(active.cancelled, true);
  assert.equal(elements.get("connectionStats").hidden, true);
  run('clearSession("logout")');
  assert.equal(elements.get("connectionStats").hidden, true);
});

function inputApp() {
  const app = consoleApp();
  app.start();
  app.deliverFrame(frame({width: 1000, height: 2000}));
  const image = app.elements.get("screenImage");
  image.getBoundingClientRect = () => ({left: 50, top: 30, width: 250, height: 500});
  let captured;
  image.setPointerCapture = id => { captured = id; };
  image.hasPointerCapture = id => captured === id;
  image.releasePointerCapture = id => { if (captured === id) captured = undefined; };
  const pointer = (phase, x, y, overrides = {}) => image[`onpointer${phase}`]?.({
    pointerId: 7, button: 0, isPrimary: true, clientX: x, clientY: y,
    timeStamp: phase === "down" ? 100 : 550, currentTarget: image,
    preventDefault() {}, ...overrides,
  });
  return {...app, image, pointer, captured: () => captured};
}

test("a tap and a captured drag send distinct controls at remote screen coordinates", () => {
  const app = inputApp();
  app.pointer("down", 100, 130);
  assert.equal(app.captured(), 7);
  app.pointer("up", 101, 131);
  assert.deepEqual(app.controls, [{type: "input_tap", sessionId: "session",
    x: 204, y: 404, screenWidth: 1000, screenHeight: 2000}]);
  app.pointer("down", 100, 130);
  app.pointer("move", 250, 430);
  app.pointer("up", 250, 430);
  assert.deepEqual(app.controls[1], {type: "input_swipe", sessionId: "session",
    from: {x: 200, y: 400}, to: {x: 800, y: 1600}, durationMs: 450});
  assert.equal(app.controls.length, 2); // The compatibility click must not send another tap.
  assert.deepEqual(app.ws.sent, []); // Controls never traverse the relay WebSocket.
  assert.equal(app.image.onclick, undefined);
  assert.equal(app.captured(), undefined);
});

test("swipes captured outside the image clamp coordinates and protocol duration", () => {
  const app = inputApp();
  app.pointer("down", 100, 130);
  app.pointer("up", 900, -100, {timeStamp: 30000});
  assert.deepEqual(app.controls, [{type: "input_swipe", sessionId: "session",
    from: {x: 200, y: 400}, to: {x: 999, y: 0}, durationMs: 10000}]);
});

for (const cancellation of ["pointercancel", "lostcapture", "blur", "hidden", "session-switch", "session-end", "disconnect", "rotation"]) {
  test(`an interrupted gesture never controls the device after ${cancellation}`, () => {
    const app = inputApp();
    app.pointer("down", 100, 130);
    if (cancellation === "pointercancel") app.pointer("cancel", 200, 230);
    if (cancellation === "lostcapture") app.image.onlostpointercapture?.({pointerId: 7});
    if (cancellation === "blur") app.events.get("blur")?.();
    if (cancellation === "hidden") { app.scope.document.hidden = true; app.events.get("document:visibilitychange")?.(); }
    if (cancellation === "session-switch") {
      app.start(app.ws, "other");
      vm.runInContext("selectSession('session')", app.scope);
    }
    if (cancellation === "session-end") app.ws.deliver(JSON.stringify({type: "session_end", sessionId: "session"}));
    if (cancellation === "disconnect") app.ws.onclose();
    if (cancellation === "rotation") app.deliverFrame(frame({frameId: 2, width: 2000, height: 1000}));
    app.pointer("up", 250, 430);
    assert.deepEqual(app.controls, []);
    assert.equal(app.captured(), undefined);
  });
}

test("secondary buttons and pointers cannot replace or finish a primary gesture", () => {
  const app = inputApp();
  app.pointer("down", 100, 130, {button: 2});
  app.pointer("up", 100, 130, {button: 2});
  assert.deepEqual(app.controls, []);
  app.pointer("down", 100, 130);
  app.pointer("down", 200, 230, {pointerId: 8, isPrimary: false});
  app.pointer("up", 200, 230, {pointerId: 8, isPrimary: false});
  app.pointer("cancel", 200, 230, {pointerId: 8});
  app.pointer("up", 100, 130);
  assert.equal(app.controls.length, 1);
  assert.equal(app.controls[0].type, "input_tap");
});

test("a drag returning to its start does not become an accidental tap", () => {
  const app = inputApp();
  app.pointer("down", 100, 130);
  app.pointer("move", 200, 230);
  app.pointer("up", 101, 131);
  assert.deepEqual(app.controls, []);
});

test("a layout change during a gesture discards its stale coordinates", () => {
  const app = inputApp();
  app.pointer("down", 100, 130);
  app.image.getBoundingClientRect = () => ({left: 80, top: 30, width: 250, height: 500});
  app.pointer("up", 250, 430);
  assert.deepEqual(app.controls, []);
});

test("six visible consoles leave room in the shared device-list budget", () => {
  // Each window starts with an HTTP list and a WebSocket watch request.
  let requests = 6 * 2;
  const apps = Array.from({length: 6}, () => consoleApp());
  for (const app of apps) app.scope.refreshDevices = async () => { requests++; };
  for (let elapsed = 1000; elapsed < 60000; elapsed += 1000) {
    for (const app of apps) for (const timer of app.intervals) {
      if (elapsed % timer.delay === 0) timer.callback();
    }
  }
  assert.ok(requests <= 24, `${requests} automatic lists leave no manual refresh budget`);
  const app = apps[0];
  const before = requests;
  app.scope.document.hidden = true;
  app.intervals[0].callback();
  app.scope.document.hidden = false;
  vm.runInContext("state.token = ''", app.scope);
  app.intervals[0].callback();
  assert.equal(requests, before);
});

test("authenticated data-channel frames render the exact JPEG with UTF-8 metadata", async () => {
  const app = consoleApp();
  app.start();
  app.deliverFrame(frame());
  const image = app.elements.get("screenImage");
  assert.equal(image.hidden, false);
  assert.equal(app.elements.get("screenEmpty").hidden, true);
  assert.equal(app.elements.get("frameInfo").textContent, "frame 1 - 100x200");
  const blob = app.blobs.get(image.src);
  assert.equal(blob.type, "image/jpeg");
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), jpeg);
  assert.equal(vm.runInContext("state.frameWidth", app.scope), 100);
  assert.equal(vm.runInContext("state.frameHeight", app.scope), 200);
});

test("plaintext WebSocket screenshots close all channels instead of being displayed", () => {
  const app = consoleApp();
  app.start();
  app.ws.deliver(frame());
  assert.equal(app.ws.readyState, 3);
  assert.equal(vm.runInContext("state.sessions.size", app.scope), 0);
  assert.equal(app.blobs.size, 0);
});

test("controls and screenshots require the authenticated channel for the same session", () => {
  const app = consoleApp();
  app.start();
  vm.runInContext("state.sessions.get('session').e2ee.ready = false; sendWs({type:'input_text',sessionId:'session',text:'private'})", app.scope);
  app.deliverFrame(frame());
  assert.deepEqual(app.controls, []);
  assert.deepEqual(app.ws.sent, []);
  assert.equal(app.blobs.size, 0);
  app.scope.framePacket = frame();
  vm.runInContext("state.sessions.get('session').e2ee.ready = true; handleBinaryMessage(framePacket, 'other-session')", app.scope);
  assert.equal(app.blobs.size, 0);
});

test("invalid binary packets leave the displayed frame intact", () => {
  const app = consoleApp();
  app.start();
  app.deliverFrame(frame());
  const firstUrl = app.elements.get("screenImage").src;
  const wrongLength = frame();
  new DataView(wrongLength).setUint32(0, 0xffffffff, true);
  for (const buffer of [new ArrayBuffer(0), new ArrayBuffer(4), wrongLength,
    frame({ width: 0 }), frame({ height: true }), frame({ format: "png" }),
    frame({ frameId: -1 }), frame({ type: "heartbeat" })]) {
    app.deliverFrame(buffer);
    assert.equal(app.elements.get("screenImage").src, firstUrl);
  }
  assert.equal(app.blobs.size, 1);
});

test("frames from absent, other or ended sessions are ignored", () => {
  const app = consoleApp();
  app.deliverFrame(frame());
  app.start();
  app.deliverFrame(frame({ sessionId: "other" }));
  app.ws.deliver(JSON.stringify({ type: "session_end", sessionId: "session", reason: "user_closed" }));
  app.deliverFrame(frame());
  assert.equal(app.blobs.size, 0);
  assert.equal(app.elements.get("screenImage").hidden, true);
});

test("object URLs are released on replacement, session end and disconnect", () => {
  const app = consoleApp();
  app.start();
  app.deliverFrame(frame());
  app.deliverFrame(frame({ frameId: 2 }));
  assert.deepEqual(app.revoked, ["blob:frame-1"]);
  app.ws.deliver(JSON.stringify({ type: "session_end", sessionId: "session", reason: "user_closed" }));
  assert.deepEqual(app.revoked, ["blob:frame-1", "blob:frame-2"]);
  assert.equal(app.elements.get("screenImage").src, undefined);
  app.start();
  app.deliverFrame(frame());
  app.ws.onclose();
  assert.deepEqual(app.revoked, ["blob:frame-1", "blob:frame-2", "blob:frame-3"]);
  assert.equal(vm.runInContext("state.sessionId", app.scope), "");
});

test("events from a replaced socket cannot clear the new session", () => {
  const app = consoleApp();
  vm.runInContext("connectConsoleWs();", app.scope);
  const current = vm.runInContext("state.ws", app.scope);
  app.start(current, "new-session");
  app.deliverFrame(frame({ sessionId: "new-session" }));
  app.ws.onclose();
  app.ws.deliver(JSON.stringify({ type: "session_end", reason: "old-socket" }));
  assert.equal(vm.runInContext("state.sessionId", app.scope), "new-session");
  assert.equal(app.elements.get("screenImage").hidden, false);
  assert.deepEqual(app.revoked, []);
});


test("logout refreshes an expired access token before revoking the session", async () => {
  const app = consoleApp();
  const requests = [];
  app.scope.fetch = async (url, options) => {
    requests.push({ url, options });
    const expired = requests.length === 1;
    return { ok: !expired, status: expired ? 401 : 200,
      json: async () => url === "/api/auth/refresh"
        ? { access_token: "renewed-access", refresh_token: "rotated-refresh" }
        : { detail: "Expired" } };
  };
  vm.runInContext("saveTokens({access_token: 'test', refresh_token: 'original-refresh'});", app.scope);
  await vm.runInContext("logout()", app.scope);
  assert.deepEqual(requests.map(r => r.url), ["/api/auth/logout", "/api/auth/refresh", "/api/auth/logout"]);
  assert.equal(requests[2].options.headers.Authorization, "Bearer renewed-access");
  assert.equal(JSON.parse(requests[2].options.body).refresh_token, "rotated-refresh");
  assert.equal(vm.runInContext("state.token", app.scope), "");
  assert.equal(vm.runInContext("state.refreshToken", app.scope), "");
});

test("logout clears local credentials and reports an unconfirmed server revocation", async () => {
  const app = consoleApp();
  app.scope.fetch = async () => { throw new Error("network unavailable"); };
  vm.runInContext("saveTokens({access_token: 'test', refresh_token: 'original-refresh'});", app.scope);
  await assert.rejects(vm.runInContext("logout()", app.scope), /revoca sul server non confermata/);
  assert.equal(vm.runInContext("state.token", app.scope), "");
  assert.equal(vm.runInContext("state.refreshToken", app.scope), "");
});


test("three sessions keep separate frames and closing A preserves B", () => {
  const app = consoleApp();
  for (const id of ["A", "B", "C"]) { app.start(app.ws, id); app.deliverFrame(frame({sessionId: id})); }
  vm.runInContext("selectSession('B')", app.scope);
  const before = app.elements.get("screenImage").src;
  app.ws.deliver(JSON.stringify({type: "session_end", sessionId: "A", reason: "closed"}));
  assert.equal(app.elements.get("screenImage").src, before);
  assert.equal(vm.runInContext("state.sessions.size", app.scope), 2);
  app.deliverFrame(frame({sessionId: "C", frameId: 2}));
  assert.equal(app.elements.get("screenImage").src, before);
  assert.equal(app.revoked.length, 2);
});

test("concurrent HTTP requests share a single refresh", async () => {
  const app = consoleApp(); let refreshes = 0;
  vm.runInContext("saveTokens({access_token: 'test', refresh_token: 'refresh'});", app.scope);
  app.scope.fetch = async (url, options) => {
    if (url === "/api/auth/refresh") { refreshes++; return {ok:true,json:async()=>({access_token:"new",refresh_token:"next"})}; }
    const ok = options.headers.Authorization === "Bearer new";
    return {ok,status:ok?200:401,json:async()=>({})};
  };
  await Promise.all([vm.runInContext("getJson('/a')", app.scope), vm.runInContext("getJson('/b')", app.scope)]);
  assert.equal(refreshes, 1);
});

test("a refresh completing after logout cannot restore credentials", async () => {
  const app = consoleApp(); let resolveFetch;
  app.scope.fetch = (url) => url === '/api/auth/refresh'
    ? new Promise(resolve => { resolveFetch = resolve; })
    : Promise.resolve({ok:true,json:async()=>({})});
  vm.runInContext("saveTokens({access_token: 'test', refresh_token: 'old-refresh'});", app.scope);
  const pending = vm.runInContext("refreshAuth()", app.scope);
  vm.runInContext("state.authEpoch += 1; state.token = ''; state.refreshToken = '';", app.scope);
  resolveFetch({ok:true,json:async()=>({access_token:'stale-access',refresh_token:'stale-refresh'})});
  await assert.rejects(pending, /Autenticazione sostituita/);
  assert.equal(vm.runInContext("state.token", app.scope), '');
  assert.equal(vm.runInContext("state.refreshToken", app.scope), '');
});

test("uncertain mutations are never replayed", async () => {
  const app = consoleApp(); let calls = 0;
  app.scope.fetch = async () => { calls++; throw new Error('Response lost'); };
  await assert.rejects(vm.runInContext("postJson('/api/devices/test/revoke', {})", app.scope), /Response lost/);
  assert.equal(calls, 1);
});
