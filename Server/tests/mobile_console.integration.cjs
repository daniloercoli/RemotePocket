// Standalone test. Requires playwright-core and a local Chrome installation.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const {chromium, devices} = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = path.resolve(__dirname, "../app/static");
const output = process.env.RP_SCREENSHOTS;
const fixture = {
  "/api/auth/config": {bootstrap_available: false, email_available: true, totp_available: true},
  "/api/auth/me": {username: "Luca"},
  "/api/devices": {devices: [
    {id: "demo-01", name: "Galaxy di Luca", status: "online", connection_mode: "continuous"},
    {id: "demo-02", name: "Tablet di casa", status: "offline", connection_mode: "on_demand"},
  ]},
  "/api/activity": {events: []},
  "/api/auth/sessions": {sessions: []},
  "/api/activity/summary": {devices: 2, connected_devices: 1, active_sessions: 0, sessions_started: 1, authentication_failures: 0},
};
const server = http.createServer((request, response) => {
  const {pathname} = new URL(request.url, "http://localhost");
  if (pathname.startsWith("/api/")) {
    response.setHeader("Content-Type", "application/json");
    return response.end(JSON.stringify(fixture[pathname] || {}));
  }
  const asset = pathname.startsWith("/static/") || ["/mobile-worker.js", "/console.webmanifest"].includes(pathname)
    ? path.basename(pathname) : "console.html";
  const type = {html: "text/html", css: "text/css", js: "text/javascript", svg: "image/svg+xml",
    png: "image/png", webmanifest: "application/manifest+json"}[asset.split(".").pop()];
  if (!type || !fs.existsSync(path.join(root, asset))) {response.writeHead(404); return response.end();}
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' blob:; connect-src 'self'");
  response.setHeader("Content-Type", type);
  response.end(fs.readFileSync(path.join(root, asset)));
});

async function shot(page, name) {
  if (output) await page.screenshot({path: path.join(output, name + ".png"), animations: "disabled"});
}
async function open(page, origin, errors) {
  page.setDefaultTimeout(5000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", event => { if (event.type() === "error") errors.push(event.text()); });
  await page.routeWebSocket("**/*", () => {});
  await page.addInitScript(() => localStorage.setItem("mydesk.auth", JSON.stringify({access_token: "demo", session_id: "demo"})));
  await page.goto(origin + "/app/devices");
  await page.locator(".device-card").first().waitFor();
}
async function checkDeviceFilters(page, mobile) {
  const search = page.locator("#deviceSearch");
  const visible = page.locator(".device-card:visible h3");
  const nav = mobile ? ".phone-tabs" : ".sidebar";
  const home = page.locator(nav + ' a[href="/app"]');
  const list = page.locator(nav + ' a[href="/app/devices"]');
  const tablet = page.locator('.device-card[data-id="demo-02"]');
  const names = ["Galaxy di Luca", "Tablet di casa"];
  // A password manager may write silently or dispatch input without a user edit.
  await home.click();
  await search.evaluate(field => {field.value = "owner@example.org";});
  await list.click();
  assert.deepEqual(await visible.allTextContents(), names);
  assert.equal(await search.inputValue(), "");
  assert.equal(await search.evaluate(field => field.form?.getAttribute("role")), "search");
  await search.evaluate(field => {
    field.value = "owner@example.org";
    field.dispatchEvent(new Event("input", {bubbles: true}));
  });
  assert.equal(await search.inputValue(), "");
  assert.deepEqual(await visible.allTextContents(), names);

  await search.fill("tablet");
  await search.evaluate(field => {
    field.value = "owner@example.org";
    field.dispatchEvent(new Event("input", {bubbles: true}));
  });
  assert.equal(await search.inputValue(), "tablet");
  await search.press("Enter");
  await page.click("#refreshButton");
  await page.waitForFunction(() => !state.devicesLoading);
  assert.deepEqual(await visible.allTextContents(), [names[1]]);
  await page.selectOption("#deviceStatus", "online");
  assert.equal(await visible.count(), 0);
  await page.click("#clearDeviceFilters");
  assert.deepEqual(await visible.allTextContents(), names);

  await search.fill("Galaxy");
  await page.selectOption("#deviceStatus", "online");
  await home.click();
  await page.locator("#dashboardDevices .device-summary").filter({hasText: names[1]}).locator("a").click();
  assert.deepEqual(await visible.allTextContents(), names);
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.inputValue("#deviceStatus"), "");
  assert.ok(await tablet.evaluate(card => card === document.activeElement));
  assert.ok(await tablet.locator("[data-device-settings]").evaluate(details => details.open));
  assert.ok(await tablet.locator("[data-authorize]").isVisible());
  await tablet.locator("summary").click();
}
async function connect(page) {
  await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1080; canvas.height = 2400;
    const c = canvas.getContext("2d");
    c.fillStyle = "#e9eff8"; c.fillRect(0, 0, 1080, 2400);
    c.fillStyle = "#182f48"; c.font = "70px sans-serif"; c.fillText("Impostazioni", 60, 200);
    c.font = "48px sans-serif";
    ["Rete e Internet", "Dispositivi connessi", "App", "Notifiche", "Batteria", "Memoria", "Audio", "Display"].forEach((label, i) => {
      c.fillStyle = "white"; c.fillRect(46, 320 + i * 195, 988, 180);
      c.fillStyle = "#1d3957"; c.fillText(label, 100, 426 + i * 195);
    });
    const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(canvas.toDataURL("image/jpeg").split(",")[1]), ch => ch.charCodeAt(0))], {type: "image/jpeg"}));
    window.inputs = [];
    state.sessions.set("session", {sessionId: "session", deviceId: "demo-01", frameWidth: 1080, frameHeight: 2400,
      frameId: 1, lastFrameUrl: url, e2ee: {ready: true, sendInput: m => {window.inputs.push(m); return true;},
        close() {}, connectionPath: async () => ({route: "p2p", rttMs: 91})}});
    selectSession("session");
    RemotePocketUI.sessionOpened();
  });
  await page.locator("#screenImage").waitFor();
  await page.evaluate(() => document.getElementById("screenImage").decode());
}
async function main() {
  const errors = [];
  const browser = await chromium.launch({executablePath: process.env.CHROME_EXECUTABLE || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true});
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port;
    for (const mobile of [false, true]) {
      const prefix = mobile ? "touch-" : "desktop-";
      const page = await browser.newPage({locale: "it-IT", isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce",
        userAgent: mobile ? devices["Pixel 5"].userAgent : undefined,
        viewport: mobile ? {width: 390, height: 844} : {width: 1440, height: 960}});
      await open(page, origin, errors);
      if (mobile) await page.locator("#phoneExpand").waitFor({state: "attached"});
      await shot(page, prefix + "devices");
      await checkDeviceFilters(page, mobile);
      await connect(page);
      if (mobile) await page.locator(".phone-player").waitFor();
      await shot(page, prefix + "session");
      if (mobile) await checkMobile(page, errors);
      else {
        assert.equal(await page.locator('link[rel="manifest"]').count(), 0);
        assert.equal(await page.locator(".device-passwords").count(), 0);
        assert.equal(await page.evaluate(() => typeof globalThis.RemotePocketDevicePasswords), "undefined");
        await page.locator("#screenImage").click();
        assert.equal(await page.evaluate(() => inputs.at(-1).type), "input_tap");
      }
      await page.close();
      console.log(prefix + "checks OK");
    }
    const pc = await browser.newPage({viewport: {width: 1440, height: 960}});
    await pc.goto(origin + "/login");
    await pc.locator("#credentialsSubmit").waitFor();
    assert.equal(await pc.locator(".phone-passwords, .phone-save-password").count(), 0);
    assert.equal(await pc.evaluate(() => typeof globalThis.RemotePocketPasswords), "undefined");
    await pc.close();
    await checkPasswords(browser, origin, errors);
    await checkManualDevices(browser, origin, errors);
    // Cover Safari-specific instructions and the installed launch mode in Chromium.
    // This exercises UI branches only, not the WebKit engine or a physical iPhone.
    for (const installed of [false, true]) {
      const apple = await browser.newPage({...devices["iPhone 13"], locale: "it-IT"});
      apple.setDefaultTimeout(5000);
      apple.on("pageerror", e => errors.push(e.message));
      await apple.addInitScript(flag => {
        Object.defineProperty(navigator, "standalone", {value: flag});
        Object.defineProperty(window, "PasswordCredential", {value: undefined});
      }, installed);
      await apple.goto(origin + "/login");
      await apple.locator("#phoneExpand").waitFor({state: "attached"});
      const install = apple.locator("#authShell .install-console");
      await apple.locator(".phone-passwords summary").waitFor();
      assert.equal(await apple.locator(".phone-save-password").isVisible(), false);
      assert.equal(await apple.locator("#phonePickPassword").isVisible(), false);
      assert.equal(await apple.locator("#password").getAttribute("autocomplete"), "current-password");
      assert.match(await apple.locator(".phone-passwords details").textContent(), /Face ID/);
      await shot(apple, installed ? "installed-login" : "iphone-login");
      if (installed) assert.equal(await install.count(), 0);
      else {
        await install.tap();
        assert.match(await apple.locator(".phone-install[open]").textContent(), /Safari.*Condividi.*schermata Home/s);
      }
      await apple.close();
    }
    assert.deepEqual(errors, []);
  } finally {server.close(); await browser.close();}
}
async function checkPasswords(browser, origin, errors) {
  // A test double replaces the OS account chooser in this isolated context.
  // Never read from, or write test credentials to, the user's password manager.
  const page = await browser.newPage({...devices["Pixel 5"], locale: "it-IT", deviceScaleFactor: 1});
  page.setDefaultTimeout(6000);
  page.on("pageerror", error => errors.push(error.message));
  await page.routeWebSocket("**/*", () => {});
  await page.addInitScript(() => {
    window.testManager = {gets: [], saves: [], result: null};
    window.PasswordCredential = class {
      constructor({id, password}) {this.type = "password"; this.id = id; this.password = password;}
    };
    Object.defineProperty(navigator, "credentials", {value: {
      get(options) {
        testManager.gets.push(options);
        if (testManager.delay) return new Promise(resolve => {testManager.finish = resolve;});
        return Promise.resolve(testManager.result);
      },
      async store(entry) {
        if (testManager.fail) throw new DOMException("Test", "NotAllowedError");
        testManager.saves.push({id: entry.id, password: entry.password});
      },
    }});
  });
  const password = "Test!ConsoleMobile2026", id = "mobile@example.test";
  const token = "test." + Buffer.from(JSON.stringify({sub: "test-owner"})).toString("base64url") + ".test";
  const success = {access_token: token, refresh_token: "mock-refresh", session_id: "mock-session"};
  let secondFactor = false, logins = 0;
  await page.route("**/api/auth/login", route => {
    const body = route.request().postDataJSON();
    logins++;
    if (body.username !== id || body.password !== password) return route.fulfill({status: 401, json: {detail: "Accesso negato"}});
    return route.fulfill({json: secondFactor ? {mfa_required: true, challenge_token: "test-" + logins} : success});
  });
  await page.route("**/api/auth/mfa/verify", route => route.request().postDataJSON().code === "123456"
    ? route.fulfill({json: success}) : route.fulfill({status: 401, json: {detail: "Codice non valido"}}));
  const opt = page.locator("#credentialsForm .phone-save-password input"), pick = page.locator("#phonePickPassword");
  const submit = page.locator("#credentialsSubmit"), saved = () => page.evaluate(() => testManager.saves);
  const user = page.locator("#username"), field = page.locator("#password");
  const enter = async (value, optIn) => {
    await user.fill(id);
    await field.fill(value);
    if (optIn) await opt.check();
    await submit.tap();
  };
  await page.goto(origin + "/login");
  await pick.waitFor();
  await shot(page, "android-login");
  assert.equal(await opt.isChecked(), false);
  assert.deepEqual(await page.evaluate(() => testManager.gets), []);
  await pick.tap();
  await page.locator("#phonePasswordStatus").waitFor();
  assert.equal(await field.inputValue(), "");
  assert.equal(logins, 0);
  await page.evaluate(() => {testManager.delay = true;});
  await pick.tap();
  await user.fill("different");
  await page.evaluate(() => {
    testManager.finish({type: "password", id: "other", password: "discarded"});
    testManager.delay = false;
  });
  assert.equal(await user.inputValue(), "different");
  assert.equal(await field.inputValue(), "");
  await enter("wrong", true);
  await page.locator("#authStatus").filter({hasText: "Accesso negato"}).waitFor();
  assert.deepEqual(await saved(), []);
  assert.equal(await opt.isChecked(), false);
  await page.evaluate(data => {testManager.result = data;}, {type: "password", id, password});
  await page.locator('[data-reveal="password"]').tap();
  await pick.tap();
  assert.equal(await field.inputValue(), password);
  assert.equal(await field.getAttribute("type"), "password");
  assert.equal(await user.inputValue(), id);
  assert.equal(logins, 1);
  assert.deepEqual(await page.evaluate(() => testManager.gets.at(-1)), {password: true, mediation: "required"});
  await user.fill("another-account");
  assert.equal(await field.inputValue(), "");
  await pick.tap();
  await page.locator("#registrationLink a").tap();
  assert.equal(await field.inputValue(), "");
  assert.equal(await pick.isVisible(), false);
  assert.equal(await opt.isVisible(), false);
  await page.locator("#signInLink a").tap();
  await pick.tap();
  await submit.tap();
  await page.locator("#appShell").waitFor();
  assert.deepEqual(await saved(), []);
  await page.reload();
  await page.locator("#appShell").waitFor();
  assert.deepEqual(await page.evaluate(() => testManager.gets), []);
  assert.equal(logins, 2);
  await page.locator("#logoutButton").tap();
  await pick.waitFor();
  secondFactor = true;
  await enter(password, true);
  await page.locator("#loginCode").waitFor();
  assert.deepEqual(await saved(), []);
  await page.locator("#loginCode").fill("111111");
  await page.locator("#verifyMfaButton").tap();
  await page.locator("#mfaStatus").filter({hasText: "Codice non valido"}).waitFor();
  assert.deepEqual(await saved(), []);
  await page.locator("#loginCode").fill("123456");
  await page.locator("#verifyMfaButton").tap();
  await page.locator("#appShell").waitFor();
  assert.deepEqual(await saved(), [{id, password}]);
  assert.equal(await page.evaluate(secret => JSON.stringify([localStorage, sessionStorage]).includes(secret), password), false);
  await page.locator("#logoutButton").tap();
  await pick.waitFor();
  await enter(password, true);
  await page.locator("#mfaLogin .back-link").tap();
  await pick.waitFor();
  await enter(password, false);
  await page.locator("#loginCode").fill("123456");
  await page.locator("#verifyMfaButton").tap();
  await page.locator("#appShell").waitFor();
  assert.equal((await saved()).length, 1);
  secondFactor = false;
  await page.locator("#logoutButton").tap();
  await pick.waitFor();
  await enter(password, true);
  await page.locator("#appShell").waitFor();
  assert.equal((await saved()).length, 2);
  const deviceAlias = await checkDevicePasswords(page, {id, password});
  await page.locator("#logoutButton").tap();
  await pick.waitFor();
  const previous = logins;
  await pick.tap();
  assert.equal(await field.inputValue(), "");
  await user.fill(deviceAlias);
  await field.fill("NotAnAccountPassword!");
  await submit.tap();
  assert.equal(logins, previous);
  assert.equal(await field.inputValue(), "");
  await page.evaluate(() => {testManager.fail = true;});
  await enter(password, true);
  await page.locator("#appShell").waitFor();
  assert.equal((await saved()).length, 2);
  await page.close();
  console.log("Account chooser, opt-in, MFA, refused saving and session restore OK");
}

async function checkDevicePasswords(page, account) {
  await page.locator('.phone-tabs a[href="/app/devices"]').tap();
  const first = page.locator('.device-card[data-id="demo-01"]'), second = page.locator('.device-card[data-id="demo-02"]');
  const code = card => card.locator(".device-passwords small").textContent();
  const pick = card => card.locator("[data-pick-device]");
  const field = card => card.locator("[data-password]");
  const opt = first.locator(".phone-save-password input");
  await pick(first).waitFor();
  const id = await code(first), other = await code(second);
  assert.match(id, /^RP-Dispositivo:/);
  assert.notEqual(id, other);
  assert.equal(await opt.isChecked(), false);
  await page.evaluate(() => renderDevices(state.devices.map(d => ({...d, name: "Telefono"}))));
  assert.equal(await code(first), id);
  assert.equal(await code(second), other);
  await first.evaluate(card => card.scrollIntoView({block: "center"}));
  await shot(page, "device-passwords");
  const select = entry => page.evaluate(e => {testManager.result = {type: "password", ...e};}, entry);
  await select(account);
  await pick(first).tap();
  assert.equal(await field(first).inputValue(), "");
  const secret = "Fixture-Device-A!";
  await select({id, password: secret});
  await pick(second).tap();
  assert.equal(await field(second).inputValue(), "");
  await pick(first).tap();
  assert.equal(await field(first).inputValue(), secret);
  assert.equal(await field(second).inputValue(), "");
  assert.equal(await opt.isChecked(), false);
  assert.equal(await page.evaluate(() => state.pendingDevices.size), 0);
  assert.equal(await page.evaluate(s => JSON.stringify([localStorage, sessionStorage]).includes(s), secret), false);
  await select({id: other, password: "Other-Device!"});
  await pick(first).tap();
  assert.equal(await field(first).inputValue(), "");
  await select({id, password: secret});
  await pick(first).tap();
  await page.evaluate(() => {testManager.result = null;});
  await pick(first).tap();
  assert.equal(await field(first).inputValue(), "");
  await select({id, password: secret});
  await pick(first).tap();
  assert.equal(await field(first).inputValue(), secret);
  await page.locator('.phone-tabs a[href="/app"]').tap();
  assert.equal(await field(first).inputValue(), "");
  await page.locator('.phone-tabs a[href="/app/devices"]').tap();
  // No trusted fingerprint yet. Submission must not save the supplied password.
  await field(first).fill(secret);
  await opt.check();
  const n = await page.evaluate(() => testManager.saves.length);
  await first.locator("[data-start]").tap();
  await first.locator("[data-error]").filter({hasText: "impronta"}).waitFor();
  assert.equal(await field(first).inputValue(), "");
  assert.equal(await opt.isChecked(), false);
  assert.equal(await page.evaluate(() => testManager.saves.length), n);
  // A late picker result cannot fill a different card or an edited field.
  await page.evaluate(() => {testManager.delay = true;});
  await pick(first).tap();
  await field(first).fill("Manual");
  await page.evaluate(() => {testManager.finish(testManager.result); testManager.delay = false;});
  assert.equal(await field(first).inputValue(), "Manual");
  await first.locator("[data-password-guide]").tap();
  await checkDeviceDialog(page, first, id, secret);
  await page.evaluate(() => renderDevices(state.devices.map(d => ({...d, status: "revoked", revoked_at: "2026-01-01"}))));
  assert.equal(await field(first).inputValue(), "");
  assert.equal(await pick(first).isVisible(), false);
  return id;
}
async function checkDeviceDialog(page, card, alias, secret) {
  const dialog = page.locator(".device-password-guide[open]");
  assert.equal(await dialog.locator("code").textContent(), alias);
  assert.equal(await dialog.locator("form").getAttribute("method"), "dialog");
  await shot(page, "device-password-guide");
  const fill = async name => {
    await dialog.locator('[name="username"]').fill(name);
    await dialog.locator('[name="password"]').fill(secret);
    await dialog.locator('[type="submit"]').tap();
  };
  await fill("some-other-account");
  assert.equal(await dialog.locator('[name="password"]').inputValue(), "");
  await fill(alias);
  assert.equal(await card.locator("[data-password]").inputValue(), secret);
  await dialog.waitFor({state: "detached"});
}
async function checkManualDevices(browser, origin, errors) {
  const page = await browser.newPage({...devices["iPhone 13"], deviceScaleFactor: 1, locale: "it-IT"});
  page.setDefaultTimeout(5000);
  page.on("pageerror", e => errors.push(e.message));
  await page.routeWebSocket("**/*", () => {});
  await page.addInitScript(() => {
    Object.defineProperty(window, "PasswordCredential", {value: undefined});
    const owner = sessionStorage.getItem("testOwner") || "first";
    const access_token = "test." + btoa(JSON.stringify({sub: owner})) + ".test";
    localStorage.setItem("mydesk.auth", JSON.stringify({access_token, session_id: "mobile-test"}));
  });
  await page.goto(origin + "/app/devices");
  const card = page.locator(".device-card").first();
  const alias = await card.locator(".device-passwords small").textContent();
  assert.equal(await card.locator(".phone-save-password").isVisible(), false);
  await card.locator("[data-pick-device]").tap();
  await checkDeviceDialog(page, card, alias, "Manual-Device-Secret!");
  await page.evaluate(() => sessionStorage.setItem("testOwner", "second"));
  await page.reload();
  assert.notEqual(await card.locator(".device-passwords small").textContent(), alias);
  assert.equal(await card.locator("[data-password]").inputValue(), "");
  await page.close();
  console.log("Per-device password separation, native chooser and manual autofill checks OK");
}

async function checkMobile(page, errors) {
  const button = id => page.locator("#phone" + id);
  const image = page.locator("#screenImage");
  const count = () => page.evaluate(() => inputs.length);
  const last = () => page.evaluate(() => inputs.at(-1));
  assert.equal(await page.locator('link[rel="manifest"]').getAttribute("href"), "/console.webmanifest");
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration("/"))?.active);
  const rect = await image.boundingBox();
  assert.ok(rect.height > 700);
  await image.tap();
  assert.equal(await count(), 1);
  assert.equal((await last()).type, "input_tap");
  assert.ok(Math.abs((await last()).x - 540) < 4);
  await page.mouse.move(160, 300);
  await page.mouse.down();
  await page.mouse.move(185, 500);
  await page.mouse.up();
  assert.equal((await last()).type, "input_swipe");
  // Exercise the same handlers with two simultaneous pointer IDs. Synthetic
  // events have no native capture, so send them directly to the image.
  await page.evaluate(() => {
    const image = document.getElementById("screenImage"), stage = document.getElementById("remoteScreen");
    stage.setPointerCapture = () => {};
    try {
      function finger(type, pointerId, clientX, clientY) {
        image.dispatchEvent(new PointerEvent("pointer" + type, {bubbles: true, cancelable: true, button: 0,
          pointerType: "touch", isPrimary: pointerId === 1, pointerId, clientX, clientY}));
      }
      finger("down", 1, 150, 400); finger("down", 2, 240, 400);
      finger("move", 1, 105, 400); finger("move", 2, 285, 400);
      finger("move", 1, 140, 400); finger("move", 2, 320, 400);
      finger("up", 2, 320, 400); finger("up", 1, 140, 400);
      finger("down", 1, 150, 400); finger("cancel", 1, 150, 400); finger("up", 1, 150, 400);
    } finally {delete stage.setPointerCapture;}
  });
  assert.equal(await count(), 2);
  assert.equal(await button("Zoom").textContent(), "200%");
  const zoomed = await image.boundingBox();
  assert.equal(zoomed.width, rect.width * 2);
  await page.touchscreen.tap(195, 400);
  assert.ok(Math.abs((await last()).x - (195 - zoomed.x) / zoomed.width * 1080) < 3);
  await button("Zoom").tap();
  assert.equal((await image.boundingBox()).width, rect.width);
  await button("Pad").tap();
  await page.mouse.move(150, 330);
  await page.mouse.down();
  await page.mouse.move(210, 390);
  await page.mouse.up();
  assert.equal(await count(), 3);
  await page.touchscreen.tap(150, 300);
  assert.ok((await last()).x > 650);
  await button("Pad").tap();
  await button("Type").tap();
  await page.locator("#textInput").fill("Testo di prova");
  await page.locator("#sendTextButton").tap();
  assert.equal(await count(), 5);
  assert.equal((await last()).text, "Testo di prova");
  await page.locator('[data-phone-action="HOME"]').tap();
  assert.equal((await last()).action, "HOME");
  await button("Options").tap();
  await shot(page, "tools");
  await button("Hide").tap();
  assert.equal(await page.locator(".phone-dock").isVisible(), false);
  await button("Reveal").tap();
  for (const [width, height] of [[320, 568], [844, 390], [1024, 768], [390, 844]]) {
    await page.setViewportSize({width, height});
    await page.waitForFunction(h => Math.abs(document.querySelector(".phone-player").offsetHeight - h) <= 1, height);
    const dock = await page.locator(".phone-dock").boundingBox(), r = await image.boundingBox();
    assert.ok(r.height > 210 && r.width > 90 && r.y >= 0 && dock.x + dock.width <= width + 1);
    assert.ok(r.y + r.height <= dock.y + 1 || r.x + r.width <= dock.x + 1);
    if (width === 844) await shot(page, "landscape");
  }
  await button("Reduce").tap();
  await button("Expand").waitFor();
  assert.equal(await page.evaluate(() => state.sessions.size), 1);
  await button("Expand").tap();
  await page.locator(".phone-player").waitFor();
  await button("End").tap();
  await page.locator(".phone-player").waitFor({state: "detached"});
  assert.equal(await page.evaluate(() => state.sessions.get("session").closing), true);
  await page.locator('.phone-tabs a[href="/app/devices"]').tap();
  await page.locator("#menuButton").tap();
  await page.locator(".sidebar .install-console").tap();
  await page.locator(".phone-install[open]").waitFor();
  await shot(page, "install");
  await page.locator(".phone-install button").tap();
  await page.locator("#menuButton").tap();
  for (const [width, height] of [[320, 568], [360, 720], [430, 932], [844, 390], [768, 1024]]) {
    await page.setViewportSize({width, height});
    for (const path of ["/app", "/app/devices", "/app/account", "/app/help", "/app/sessions"]) {
      await page.evaluate(path => document.querySelector('.sidebar a[href="' + path + '"]').click(), path);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.equal(overflow, 0, path + " overflows by " + overflow + " at " + width);
    }
    await page.evaluate(() => document.querySelector('.sidebar a[href="/app/devices"]').click());
    if (width === 320) await shot(page, "compact");
  }
  // Let the last /app/devices refresh finish before deliberately disconnecting.
  await page.waitForFunction(() => !state.devicesLoading);
  assert.deepEqual(errors, []);
  await page.context().setOffline(true);
  const offline = await page.goto(new URL("/app/devices", page.url()).href);
  assert.equal(offline.status(), 503);
  // Chromium also logs the deliberate offline navigation status.
  if (errors.length && /server responded with a status of 503/.test(errors[0])) errors.shift();
  assert.equal(await page.locator("h1").textContent(), "Connessione assente");
  assert.deepEqual(await page.evaluate(() => caches.keys()), []);
}
main().catch(error => {console.error(error); process.exitCode = 1;});
