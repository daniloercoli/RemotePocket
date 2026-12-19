/* Opt-in real browser <-> Android instrumentation integration. See docs/e2ee.md. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {spawn, execFileSync} = require("node:child_process");
const {chromium, devices} = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const mobile = process.env.E2EE_TEST_MOBILE === "1";

const root = path.resolve(__dirname, "../..");
const lab = path.join(root, ".e2ee-lab", `android-${Date.now()}`);
fs.mkdirSync(lab, {recursive: true});
const port = Number(process.env.E2EE_TEST_PORT || 8765);
const origin = `http://localhost:${port}`;
const python = process.env.E2EE_TEST_PYTHON || (process.platform === "win32" ? path.join(root, "Server/.venv/Scripts/python.exe") : "python3");
const adb = process.env.E2EE_TEST_ADB || "adb";
const serial = process.env.E2EE_TEST_SERIAL || "emulator-5554";
assert.match(serial, /^emulator-[0-9]+$/, "The configuration-replacing fixture requires a disposable emulator");
const chromePath = process.env.E2EE_TEST_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const backendLog = fs.createWriteStream(path.join(lab, "backend.log"));
const pythonProcess = spawn(python, ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", String(port), "--no-access-log"], {
  cwd: path.join(root, "Server"), windowsHide: true,
  env: {...process.env, MYDESK_DATABASE_URL: `sqlite+pysqlite:///${path.join(lab, "test.db").replace(/\\/g, "/")}`,
    MYDESK_SECRET_KEY: crypto.randomBytes(48).toString("base64url"),
    MYDESK_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64").replace(/\+/g, "-").replace(/\//g, "_"),
    MYDESK_PUBLIC_BASE_URL: origin, MYDESK_CORS_ALLOWED_ORIGINS: origin,
    MYDESK_RATE_LIMIT_ENABLED: "false", MYDESK_CHECK_PASSWORD_BREACHES: "false",
    MYDESK_WEBRTC_ICE_SERVERS: "[]", MYDESK_WEBRTC_ICE_TRANSPORT_POLICY: "all",
    MYDESK_WEBRTC_TURN_URLS: "[]", MYDESK_WEBRTC_TURN_SECRET: "", MYDESK_TRACING_ENABLED: "false"},
});
pythonProcess.stdout.pipe(backendLog); pythonProcess.stderr.pipe(backendLog);
let browser, instrumentation, page;
let instrumentOutput = "";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await check(); if (result) return result; await delay(100); }
  throw new Error("Integration condition timed out");
}
async function post(url, body, token) {
  const response = await fetch(origin + url, {method: "POST", headers: {"Content-Type": "application/json", ...(token ? {Authorization: `Bearer ${token}`} : {})}, body: JSON.stringify(body)});
  const data = await response.json();
  assert.equal(response.status, 200, `${url}: ${JSON.stringify(data)}`);
  return data;
}

(async () => {
  try {
    await until(async () => {try {return (await fetch(origin + "/api/health")).ok;} catch {return false;}});
    const login = await post("/api/auth/bootstrap", {username: "e2ee_lab", password: `Locale!Pioppo7-${crypto.randomBytes(10).toString("hex")}`});
    const ownerId = JSON.parse(Buffer.from(login.access_token.split(".")[1], "base64url")).sub;
    const code = await post("/api/pairing-codes", {}, login.access_token);
    const devicePassword = "Test!Dispositivo9Pioppo";
    const device = await post("/api/devices/pair", {pairing_code: code.code, name: "E2EE emulator", device_password: devicePassword});
    const deviceId = device.device_id || device.id;
    const deviceToken = device.device_token || device.token;
    assert.ok(deviceId && deviceToken, "Pairing response missing device credentials");
    // The emulator cannot resolve the host's multicast .local candidates through
    // its user-mode NAT. Reveal host candidates only in this disposable lab;
    // production browsers keep their defaults and use configured STUN/TURN.
    browser = await chromium.launch({headless: true, ...(fs.existsSync(chromePath) ? {executablePath: chromePath} : {}),
      args: ["--no-sandbox", "--disable-features=WebRtcHideLocalIpsWithMdns"]});
    page = await browser.newPage(mobile ? devices["Pixel 5"] : {});
    if (mobile) {
      // Only the OS chooser is simulated. The app, challenge and secure session are real.
      await page.addInitScript(expected => {
        window.testOffers = [];
        window.PasswordCredential = class {
          constructor({id, password}) {this.id = id; this.password = password;}
        };
        Object.defineProperty(navigator, "credentials", {value: {
          async store(credential) {
            const session = state.sessions.get(state.activeSessionId);
            testOffers.push({matched: credential.password === expected, alias: credential.id, verified: !!session?.e2ee?.ready});
          },
        }});
      }, devicePassword);
    }
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    const websocketTypes = [];
    page.on("websocket", ws => {
      const inspect = ({payload}) => {if (typeof payload === "string") {try {websocketTypes.push(JSON.parse(payload).type);} catch {}} else websocketTypes.push("BINARY_CONTENT");};
      ws.on("framesent", inspect); ws.on("framereceived", inspect);
    });
    await page.addInitScript(tokens => {
      localStorage.setItem("mydesk.auth", JSON.stringify(tokens));
      localStorage.setItem("mydesk.ownerToken", tokens.access_token);
      localStorage.setItem("mydesk.refreshToken", tokens.refresh_token);
    }, login);
    await page.goto(origin);
    await page.waitForFunction(() => typeof RemotePocketE2EE !== "undefined" && state.ws?.readyState === 1);
    const publicKey = await page.evaluate(async id => (await RemotePocketE2EE.identity(id)).publicKeySpki, ownerId);
    const adbArgs = ["-s", serial, "shell", "am", "instrument", "-w", "-r", "-e", "class",
      "com.ercoliconsulting.mydesk.network.E2eeInstrumentationTest#testBrowserInteropHarness",
      "-e", "deviceId", deviceId, "-e", "deviceToken", deviceToken,
      "-e", "backendUrl", `http://10.0.2.2:${port}`, "-e", "browserPublicKey", publicKey,
      "-e", "holdSeconds", "60", "com.ercoliconsulting.mydesk.test/android.test.InstrumentationTestRunner"];
    instrumentation = spawn(adb, adbArgs, {windowsHide: true});
    const instrumentationLog = fs.createWriteStream(path.join(lab, "instrumentation.log"));
    const collect = data => {instrumentOutput += data.toString(); instrumentationLog.write(data);};
    instrumentation.stdout.on("data", collect); instrumentation.stderr.on("data", collect);
    instrumentation.on("close", () => instrumentationLog.end());
    const deviceFingerprint = await until(() => instrumentOutput.match(/E2EE_HARNESS_READY ([a-f0-9]{64})/)?.[1], 45000);
    // APK reinstall/instrumentation can reset this setting. Enable the service
    // after the test has installed its disposable configuration, not beforehand.
    const component = "com.ercoliconsulting.mydesk/com.ercoliconsulting.mydesk.accessibility.MyDeskAccessibilityService";
    execFileSync(adb, ["-s", serial, "shell", "settings", "put", "secure", "enabled_accessibility_services", component], {windowsHide: true});
    execFileSync(adb, ["-s", serial, "shell", "settings", "put", "secure", "accessibility_enabled", "1"], {windowsHide: true});
    await until(async () => {
      const response = await fetch(origin + "/api/devices", {headers: {Authorization: `Bearer ${login.access_token}`}});
      const list = (await response.json()).devices;
      return list.some(item => item.id === deviceId && item.status === "online" && item.capabilities.e2eeProtocol === "rp-e2ee-v1");
    });
    execFileSync(adb, ["-s", serial, "shell", "am", "start", "-a", "android.settings.SETTINGS"], {windowsHide: true});
    const resumedActivity = () => execFileSync(adb, ["-s", serial, "shell", "dumpsys", "activity", "activities"], {windowsHide: true, encoding: "utf8"})
      .split(/\r?\n/).find(line => line.includes("topResumedActivity")) || "";
    await until(() => resumedActivity().includes("com.android.settings"), 5000);
    const sessionStartedAt = Date.now();
    await page.evaluate(({ownerId, deviceId, deviceFingerprint}) =>
      RemotePocketE2EE.pinDevice(ownerId, deviceId, deviceFingerprint), {ownerId, deviceId, deviceFingerprint});
    let alias;
    if (mobile) {
      await page.locator('.phone-tabs a[href="/app/devices"]').tap({timeout: 5000});
      const card = page.locator(`.device-card[data-id="${deviceId}"]`);
      alias = await card.locator(".device-passwords small").textContent({timeout: 5000});
      await card.locator("[data-password]").fill(devicePassword);
      await card.locator(".phone-save-password input").check();
      assert.equal(await page.evaluate(() => testOffers.length), 0);
      await card.locator("[data-start]").tap({timeout: 5000});
    } else {
      await page.evaluate(({deviceId, devicePassword}) =>
        startDeviceSession(deviceId, {value: devicePassword}), {deviceId, devicePassword});
    }
    await page.waitForFunction(() => [...state.sessions.values()].some(session => session.e2ee?.ready), null, {timeout: 60000});
    const authenticatedAfterMs = Date.now() - sessionStartedAt;
    if (mobile) assert.deepEqual(await page.evaluate(() => testOffers), [{matched: true, alias, verified: true}]);
    await until(() => instrumentOutput.includes("E2EE_HARNESS_ACTIVE"), 5000);
    await page.waitForFunction(() => [...state.sessions.values()].some(session => session.frameId > 0 && session.lastFrameUrl), null, {timeout: 30000});
    const firstFrameAfterMs = Date.now() - sessionStartedAt;
    // Before the first user command, only frame receipts advance the channel sequence.
    // A fourth frame proves that Android continued past the initial receipt.
    await page.waitForFunction(() => [...state.sessions.values()].some(session =>
      session.e2ee?.seq >= 4 && session.frameId >= 4), null, {timeout: 15000});
    // Hold one receipt on this disposable peer. Keep the event loop, heartbeats
    // and screen capture running, then inspect the very next complete frame.
    const stall = await page.evaluate(async () => {
      const {e2ee} = [...state.sessions.values()][0];
      const channel = e2ee.channel, send = channel.send, onFrame = e2ee.onFrame;
      const receipts = [];
      try {
        channel.send = function (payload) {
          if (JSON.parse(payload).type === "frame_ack") receipts.push(payload);
          else send.call(this, payload);
        };
        await new Promise(resolve => setTimeout(resolve, 10000));
        if (receipts.length !== 1) throw new Error(`Expected one outstanding receipt, saw ${receipts.length}`);
        channel.send = send;
        const held = JSON.parse(receipts[0]).frameId;
        const resumed = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("No frame after receipt")), 5000);
          e2ee.onFrame = packet => {
            onFrame(packet);
            clearTimeout(timeout);
            resolve(e2ee.lastFrameId);
          };
          send.call(channel, receipts[0]);
        });
        return {held, resumed, skipped: resumed - held - 1};
      } finally {
        channel.send = send;
        e2ee.onFrame = onFrame;
      }
    });
    assert.ok(stall.skipped > 0, "Android replayed the next old capture after a ten-second stall");
    const stats = await page.evaluate(async mobile => {
      const session = [...state.sessions.values()][0];
      const report = await session.e2ee.pc.getStats();
      const transport = [...report.values()].find(item => item.type === "transport");
      const certificates = [...report.values()].filter(item => item.type === "certificate");
      const result = {sessionId: session.sessionId, frameId: session.frameId, receipts: session.e2ee.seq, width: session.frameWidth, height: session.frameHeight,
        dtlsState: transport?.dtlsState, certificateCount: certificates.length, dataChannel: session.e2ee.channel.readyState};
      if (!mobile && !session.e2ee.sendInput({type: "input_global_action", sessionId: session.sessionId, action: "HOME"})) throw new Error("Input was not sent");
      return result;
    }, mobile);
    if (mobile) await page.locator('.phone-player [data-phone-action="HOME"]').tap({timeout: 5000});
    assert.equal(stats.dtlsState, "connected");
    assert.equal(stats.dataChannel, "open");
    assert.ok(stats.certificateCount >= 2);
    assert.ok(stats.frameId > 0 && stats.width > 0 && stats.height > 0);
    await until(() => {const activity = resumedActivity(); return activity && !activity.includes("com.android.settings");}, 5000);
    await page.screenshot({path: path.join(lab, "console.png"), fullPage: true});
    assert.ok(websocketTypes.includes("e2ee_signal"));
    assert.ok(!websocketTypes.some(type => type === "BINARY_CONTENT" || type === "screen_frame" || type === "frame_ack" || type?.startsWith("input_")), "Content leaked onto WebSocket");
    // Drop authorization transport while native DataChannel is still open.
    await page.evaluate(() => {globalThis.e2eeTestPeer = [...state.sessions.values()][0].e2ee; state.ws.close();});
    await page.waitForFunction(() => e2eeTestPeer.closed && e2eeTestPeer.pc.connectionState === "closed");
    assert.deepEqual(pageErrors, []);
    const report = {result: "passed", profile: "rp-e2ee-v1", android: "API 35 emulator x86_64", browser: await browser.version(),
      network: "local host candidates; mDNS disabled only in the emulator harness",
      checks: ["real Android Keystore identity verified by browser", "browser identity approved by explicit test fixture", "signed SDP in both directions", "native DTLS/SCTP connected", "actual Android screenshot received", "HOME input executed on Android through DataChannel", "no screenshot/input payload on WSS", "WSS loss closes E2EE"],
      timings: {authenticatedAfterMs, firstFrameAfterMs}, stall, stats, pageErrors};
    fs.writeFileSync(path.join(lab, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({...report, artifacts: lab}, null, 2));
  } catch (error) {
    if (page && !page.isClosed()) {
      try {
        const diagnostic = await page.evaluate(() => ({
          log: document.getElementById("log")?.textContent,
          errors: [...document.querySelectorAll("[data-error]")].map(node => node.textContent),
          sessions: [...state.sessions.values()].map(item => ({id: item.sessionId, ready: item.e2ee?.ready,
            closed: item.e2ee?.closed, answerReceived: item.e2ee?.answerReceived,
            answerVerified: item.e2ee?.answerVerified, connection: item.e2ee?.pc?.connectionState,
            ice: item.e2ee?.pc?.iceConnectionState, frameId: item.frameId})),
        }));
        fs.writeFileSync(path.join(lab, "failure.json"), JSON.stringify(diagnostic, null, 2));
        await page.screenshot({path: path.join(lab, "failure.png"), fullPage: true});
      } catch {}
    }
    throw error;
  } finally {
    if (browser) await browser.close();
    if (instrumentation && instrumentation.exitCode === null) {
      // Only the project app in the disposable test emulator is stopped.
      try {execFileSync(adb, ["-s", serial, "shell", "am", "force-stop", "com.ercoliconsulting.mydesk"], {windowsHide: true});} catch {}
      instrumentation.kill();
    }
    pythonProcess.kill();
    backendLog.end();
  }
})().catch(error => {console.error(error.stack || error); console.error(`Artifacts: ${lab}`); process.exitCode = 1;});
