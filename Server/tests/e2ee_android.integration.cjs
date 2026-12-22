/* Opt-in real browser <-> Android instrumentation integration. See docs/e2ee.md. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {spawn, execFileSync} = require("node:child_process");
const {chromium, devices} = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const mobile = process.env.E2EE_TEST_MOBILE === "1";
const video = process.env.E2EE_TEST_VIDEO || "";
assert.ok(["", "accept", "deny", "lock", "repeat"].includes(video));
const profile = video ? "rp-e2ee-v2" : "rp-e2ee-v1";
const localTurn = process.env.E2EE_TEST_LOCAL_TURN_SECRET || "";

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
    MYDESK_WEBRTC_ICE_SERVERS: "[]", MYDESK_WEBRTC_ICE_TRANSPORT_POLICY: localTurn ? "relay" : "all",
    MYDESK_WEBRTC_TURN_URLS: localTurn ? '["turn:127.0.0.1:19348?transport=tcp"]' : "[]",
    MYDESK_WEBRTC_TURN_SECRET: localTurn, MYDESK_TRACING_ENABLED: "false"},
});
pythonProcess.stdout.pipe(backendLog); pythonProcess.stderr.pipe(backendLog);
let browser, instrumentation, page;
let instrumentOutput = "";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const shell = (...args) => execFileSync(adb, ["-s", serial, "shell", ...args], {windowsHide: true, encoding: "utf8", timeout: 15000});
const appId = "com.ercoliconsulting.mydesk";
const sharing = () => shell("dumpsys", "media_projection").includes(appId);
const openApp = () => shell("am", "start", "-W", "-n", appId + "/.MainActivity");

// Exercise the real consent dialogs only on the dedicated API 35 test emulator.
async function tapButton(id) {
  const button = () => instrumentOutput.split(/\r?\n/).find(line => line.includes("E2EE_BUTTON " + id + " "));
  if (id.endsWith("mode_live")) {
    await delay(2000);
    for (let i = 0; i < 4 && !button(); i++) {
      shell("input", "swipe", "500", "1750", "500", "850", "350");
      await delay(1500);
    }
  }
  const line = await until(button, 10000);
  await delay(500);
  shell("input", "tap", ...line.trim().split(" ").slice(-2));
}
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
      "-e", "video", video ? "1" : "0", "-e", "repeat", video === "repeat" ? "1" : "0",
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
    if (video) {
      openApp();
      await tapButton(appId + ":id/mode_live");
      await page.waitForFunction(id => state.devices.find(d => d.id === id)?.capabilities?.e2eeProtocol === "rp-e2ee-v2",
        deviceId, {timeout: 10000});
    }
    shell("am", "start", "-a", "android.settings.SETTINGS");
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
    if (video) {
      await page.waitForFunction(() => !document.getElementById("videoPending").hidden);
      assert.equal(sharing(), false);
      assert.equal(await page.evaluate(() => {
        const s = state.sessions.get(state.activeSessionId);
        sendWs({type: "input_global_action", sessionId: s.sessionId, action: "HOME"});
        return s.e2ee.seq === 0 && !s.frameWidth && !s.lastFrameUrl && !s.projectionReady;
      }), true);
      openApp();
      await tapButton(appId + ":id/projection_allow");
      await tapButton(video === "deny" ? "android:id/button2" : "android:id/button1");
      if (video === "deny") {
        await page.waitForFunction(() => !state.sessions.size, null, {timeout: 8000});
        assert.equal(sharing(), false);
        assert.ok(!instrumentOutput.includes("E2EE_HARNESS_ACTIVE"));
        assert.deepEqual(pageErrors, []);
        console.log("Live HD denied on Android. No active session, projection or fallback.");
        return;
      }
    }
    await until(() => instrumentOutput.includes("E2EE_HARNESS_ACTIVE"), 10000);
    await page.waitForFunction(() => [...state.sessions.values()].some(session => session.video
      ? session.frameWidth && session.projectionReady && !document.getElementById("screenVideo").hidden
      : session.frameId > 0 && session.lastFrameUrl), null, {timeout: 30000});
    const firstFrameAfterMs = Date.now() - sessionStartedAt;
    let stall, scroll;
    if (video) {
      assert.equal(sharing(), true);
      shell("am", "start", "-a", "android.settings.SETTINGS");
      await until(() => resumedActivity().includes("com.android.settings"), 5000);
      const orientation = landscape => page.waitForFunction(horizontal => {
        const s = state.sessions.get(state.activeSessionId);
        return s?.frameWidth && (s.frameWidth > s.frameHeight) === horizontal;
      }, landscape, {timeout: 10000});
      try {
        shell("wm", "user-rotation", "lock", "1");
        await orientation(true);
        await delay(800);
      } finally { shell("wm", "user-rotation", "lock", "0"); }
      await orientation(false);
      await delay(1200);
      const screen = page.locator("#screenVideo");
      await screen.scrollIntoViewIfNeeded();
      const rect = await screen.boundingBox();
      assert.ok(rect && rect.height > rect.width);
      assert.equal(await page.evaluate(() => state.sessions.get(state.activeSessionId).e2ee.seq), 0);
      const frames = () => page.evaluate(() => {
        const quality = document.getElementById("screenVideo").getVideoPlaybackQuality();
        return quality.totalVideoFrames - quality.droppedVideoFrames;
      });
      const baseline = await frames(), started = Date.now();
      const x = rect.x + rect.width * 0.5;
      for (const [from, to] of [[0.78, 0.29], [0.29, 0.78]]) {
        await page.mouse.move(x, rect.y + rect.height * from);
        await page.mouse.down();
        await page.mouse.move(x, rect.y + rect.height * to, {steps: 10});
        await page.mouse.up();
        await delay(1100);
      }
      scroll = {frames: (await frames()) - baseline, elapsedMs: Date.now() - started};
      assert.ok(scroll.frames > 1, "No new video during remote gestures");
      // Tap the title area, then verify the control channel still accepts Home.
      await page.mouse.click(x, rect.y + rect.height * 0.10);
      assert.equal(await page.evaluate(() => state.sessions.get(state.activeSessionId).e2ee.seq), 3);
      await page.screenshot({path: path.join(lab, "video.png"), fullPage: true, scale: "css"});
    } else {
      // Before the first user command, only frame receipts advance the channel sequence.
      // A fourth frame proves that Android continued past the initial receipt.
      await page.waitForFunction(() => [...state.sessions.values()].some(session =>
        session.e2ee?.seq >= 4 && session.frameId >= 4), null, {timeout: 15000});
      // Hold one receipt on this disposable peer. Keep the event loop, heartbeats
      // and screen capture running, then inspect the very next complete frame.
      stall = await page.evaluate(async () => {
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
    }
    const stats = await page.evaluate(async mobile => {
      const session = [...state.sessions.values()][0];
      const report = await session.e2ee.pc.getStats();
      const transport = [...report.values()].find(item => item.type === "transport");
      const certificates = [...report.values()].filter(item => item.type === "certificate");
      const result = {sessionId: session.sessionId, frameId: session.frameId, sequence: session.e2ee.seq, width: session.frameWidth, height: session.frameHeight,
        route: (await session.e2ee.connectionPath())?.route,
        dtlsState: transport?.dtlsState, certificateCount: certificates.length, dataChannel: session.e2ee.channel.readyState};
      if (session.video) {
        const inbound = [...report.values()].find(item => item.type === "inbound-rtp" && item.kind === "video");
        result.codec = report.get(inbound?.codecId)?.mimeType;
        result.decoded = inbound?.framesDecoded;
      }
      if (!mobile && !sendWs({type: "input_global_action", sessionId: session.sessionId, action: "HOME"})) throw new Error("Input was not sent");
      return result;
    }, mobile);
    if (mobile) await page.locator('.phone-player [data-phone-action="HOME"]').tap({timeout: 5000});
    assert.equal(stats.dtlsState, "connected");
    assert.equal(stats.route, localTurn ? "turn" : "p2p");
    assert.equal(stats.dataChannel, "open");
    assert.ok(stats.certificateCount >= 2);
    assert.ok(stats.width > 0 && stats.height > 0);
    if (video) {
      assert.equal(stats.frameId, -1);
      assert.equal(stats.sequence, 3);
      assert.ok(stats.decoded > 0);
      assert.match(stats.codec, /^video\/(VP8|H264)$/i);
    } else assert.ok(stats.frameId > 0);
    await until(() => {const activity = resumedActivity(); return activity && !activity.includes("com.android.settings");}, 5000);
    await page.screenshot({path: path.join(lab, "console.png"), fullPage: true});
    assert.ok(websocketTypes.includes("e2ee_signal"));
    assert.ok(!websocketTypes.some(type => type === "BINARY_CONTENT" || type === "screen_frame" || type === "frame_ack" || type?.startsWith("input_")), "Content leaked onto WebSocket");
    // End the session from Android or drop authorization while DTLS is still open.
    await page.evaluate(() => {globalThis.e2eeTestPeer = [...state.sessions.values()][0].e2ee;});
    if (video === "repeat") {
      openApp();
      await tapButton(appId + ":id/projection_stop");
    } else if (video === "lock") shell("input", "keyevent", "KEYCODE_SLEEP");
    else await page.evaluate(() => state.ws.close());
    await page.waitForFunction(() => e2eeTestPeer.closed && e2eeTestPeer.pc.connectionState === "closed");
    if (video) await until(() => !sharing(), 8000);
    if (video === "repeat") {
      await page.waitForFunction(id => !state.sessions.size && state.devices.find(d => d.id === id)?.status === "online", deviceId);
      await page.evaluate(({deviceId, devicePassword}) =>
        startDeviceSession(deviceId, {value: devicePassword}), {deviceId, devicePassword});
      await page.waitForFunction(() => !document.getElementById("videoPending").hidden);
      assert.equal(sharing(), false);
      assert.equal(await page.evaluate(() => document.getElementById("screenVideo").srcObject), null);
      await tapButton(appId + ":id/projection_deny");
      await page.waitForFunction(() => !state.sessions.size, null, {timeout: 8000});
      assert.equal(sharing(), false);
    }
    assert.deepEqual(pageErrors, []);
    const report = {result: "passed", profile, android: "API 35 emulator x86_64", browser: await browser.version(),
      network: localTurn ? "local TURN over TCP, relay only" : "local host candidates, mDNS disabled only in the emulator harness",
      checks: ["real Android Keystore identity verified by browser", "browser identity approved by explicit test fixture",
        "signed SDP in both directions", "native DTLS/SCTP connected",
        video ? "MediaProjection approved, decoded and rotated" : "actual Android screenshot received",
        "HOME input executed on Android through DataChannel", "no screenshot/input payload on WSS",
        video === "repeat" ? "local stop and fresh consent on reconnect" :
          video === "lock" ? "screen lock closes E2EE" : "WSS loss closes E2EE"],
      timings: {authenticatedAfterMs, firstFrameAfterMs}, stall, scroll, stats, pageErrors};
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
    if (video === "lock") {
      shell("input", "keyevent", "KEYCODE_WAKEUP");
      shell("wm", "dismiss-keyguard");
    }
    if (video) shell("wm", "user-rotation", "free");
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
