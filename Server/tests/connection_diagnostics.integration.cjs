// Standalone browser test. The browser never contacts the portal, a phone or an ICE server.
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium, devices} = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = path.resolve(__dirname, "../app/static");
const origin = "https://console.test";
const fixture = {
  "/api/auth/config": {bootstrap_available: false, email_available: true, totp_available: true},
  "/api/auth/me": {username: "test-owner"},
  "/api/devices": {devices: [
    {id: "test-private-device", name: "Telefono di prova", status: "online"},
    {id: "second-device", name: "Secondo", status: "online"},
  ]},
  "/api/activity": {events: []},
  "/api/auth/sessions": {sessions: []},
};

async function check(browser, mobile, video = false) {
  const responses = structuredClone(fixture);
  if (video) responses["/api/devices"].devices[0].capabilities = {e2eeProtocol: "rp-e2ee-v2", mediaProjection: true};
  const page = await browser.newPage({...(mobile ? devices["Pixel 5"] : {viewport: {width: 1366, height: 768}}),
    locale: "it-IT", deviceScaleFactor: 1, serviceWorkers: "block"});
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.routeWebSocket("**/*", socket => socket.onMessage(() => {}));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, origin);
    if (url.pathname.startsWith("/api/")) return route.fulfill({json: responses[url.pathname] || {}});
    const file = url.pathname.startsWith("/static/") ? path.basename(url.pathname) : "console.html";
    return route.fulfill({path: path.join(root, file), headers: {"Content-Security-Policy": "default-src 'self'; img-src 'self' blob:"}});
  });
  await page.addInitScript(() => {
    const schedule = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 30000 && window.peer?.iceGatheringState === "gathering") window.expireICE = callback;
      return schedule(callback, delay, ...args);
    };
    const token = "test." + btoa(JSON.stringify({sub: "test-owner"})) + ".test";
    localStorage.setItem("mydesk.auth", JSON.stringify({access_token: token, session_id: "test-login"}));
    Object.defineProperty(navigator, "clipboard", {value: {writeText: async text => {window.copied = text;}}});
    window.RTCPeerConnection = class extends EventTarget {
      constructor() {
        super();
        this.iceGatheringState = "new";
        this.signalingState = "stable";
        this.iceConnectionState = this.connectionState = "new";
        window.peer = this;
      }
      addTransceiver(kind) {this.video = kind === "video"; return {};}
      createDataChannel() {
        const channel = this.channel = new EventTarget();
        channel.readyState = "connecting";
        channel.close = () => {channel.readyState = "closed"; channel.onclose();};
        return channel;
      }
      async createOffer() {
        const media = this.video ? "a=group:BUNDLE 0 1\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=recvonly\r\n" : "";
        return {type: "offer", sdp: "v=0\r\n" + media + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:1\r\na=fingerprint:sha-256 " + "12:".repeat(31) + "12\r\n"};
      }
      async setLocalDescription(description) {
        this.localDescription = description;
        // Chrome may replace the initial data transport when the answer bundles video and data.
        if (this.video) {
          this.initialTransport = Object.assign(new EventTarget(), {state: "new"});
          this.sctp = {transport: this.initialTransport};
        }
        this.signalingState = "have-local-offer";
        this.iceGatheringState = "gathering";
        this.dispatchEvent(new Event("icegatheringstatechange"));
        this.dispatchEvent(Object.assign(new Event("icecandidate"), {candidate: {type: "host", candidate: "private-name.local"}}));
        for (const [service, transport] of [["stun", ""], ["turn", "udp"], ["turn", "tcp"], ["turn", "tcp"]]) {
          this.dispatchEvent(Object.assign(new Event("icecandidateerror"), {
            url: service + ":private-server.test:3478?transport=" + transport, errorCode: 701, address: "192.0.2.10",
            errorText: (transport === "tcp" ? "Failed to establish connection" : "STUN host lookup received error.") + " private-error",
          }));
        }
      }
      async setRemoteDescription(description) {
        this.remoteDescription = description;
        this.signalingState = "stable";
        this.iceConnectionState = "checking";
        this.sctp = {transport: Object.assign(new EventTarget(), {state: "new"})};
        if (this.video) {
          this.canvas = document.createElement("canvas");
          this.ontrack({track: this.canvas.captureStream().getVideoTracks()[0]});
        }
        this.dispatchEvent(new Event("signalingstatechange"));
      }
      close() {this.connectionState = "closed"; this.onconnectionstatechange();}
    };
  });
  await page.goto(origin + "/app/devices");
  const card = page.locator('[data-id="test-private-device"]');
  const dialog = page.locator("#diagnosticDialog");
  const status = page.locator("#sessionDiagnostic");
  const details = page.locator("#diagnosticNetwork");
  const openButton = card.locator("[data-start]");
  await openButton.waitFor();
  await page.waitForFunction(() => state.ws?.readyState === WebSocket.OPEN);
  await openButton.click();
  await card.locator("[data-diagnostic]").click();
  assert.match(await dialog.innerText(), /missing_pin/);
  await page.keyboard.press("Escape");
  await page.evaluate(async () => {
    window.phone = await RemotePocketE2EE.createIdentity();
    await RemotePocketE2EE.pinDevice(e2eeAccountId(), "test-private-device", phone.browserId);
    window.offer = null;
    const original = sendWs;
    sendWs = message => {
      if (message.kind === "offer") window.offer = message;
      return original(message);
    };
    DeviceAuth.proof = async () => ({proof: "secret-proof", serverProof: "test-proof"});
  });

  async function begin(deny = false) {
    await card.locator("[data-password]").fill("never-copy-this");
    await openButton.click();
    await page.waitForFunction(() => !!state.pendingDeviceAuth.get("test-private-device")?.key);
    assert.equal(await page.evaluate(() => state.pendingDeviceAuth.get("test-private-device").video), video);
    await page.evaluate(async ({denied, video}) => {
      const deviceId = "test-private-device";
      const {clientNonce} = state.pendingDeviceAuth.get(deviceId);
      await handleWsMessage({type: "session_challenge", clientNonce, deviceId, iterations: 600000,
        nonce: clientNonce + "a".repeat(64), challengeId: "a".repeat(43)});
      if (denied) {
        handleWsMessage({type: "session_error", deviceId, code: "AUTH_FAILED", message: "private-server-error"});
        return;
      }
      window.offer = null;
      window.peer = null;
      handleWsMessage({type: "session_started", sessionId: "private-session", deviceId, serverProof: "test-proof",
        protocol: video ? "rp-e2ee-v2" : "rp-e2ee-v1", iceServers: [], iceTransportPolicy: "all", leaseSeconds: 15});
    }, {denied: deny, video});
    if (deny) return;
    await status.filter({hasText: "Raccolta"}).waitFor();
    await status.click();
    assert.match(await details.innerText(), /have-local-offer/);
    assert.equal(await page.locator("#diagnosticWarnings li").count(), 3);
    const warnings = await page.locator("#diagnosticWarnings").innerText();
    for (const service of ["STUN", "TURN UDP", "TURN TCP"]) assert.ok(warnings.includes(service + " 701"));
    assert.equal(await page.evaluate(() => window.offer), null);
  }

  await begin(true);
  await card.locator("[data-diagnostic]").click();
  assert.match(await dialog.innerText(), /AUTH_FAILED/);
  await page.keyboard.press("Escape");
  await begin();
  await page.evaluate(() => {
    window.oldReport = state.sessions.get("private-session").report;
    window.expireICE();
  });
  assert.match(await dialog.innerText(), /ice_timeout/);
  assert.match(await status.innerText(), /Interruzione.*Raccolta/);
  await page.click("#copyDiagnostic");
  const copied = await page.evaluate(() => window.copied);
  assert.match(copied, /Offerta locale creata/);
  assert.doesNotMatch(copied, /Offerta inviata|private|192\.0\.2|\.local|test-owner|never-copy-this|secret-proof|Telefono di prova|v=0|[0-9a-f]{64}/);
  const rect = await dialog.evaluate(el => [el.scrollWidth, el.clientWidth, el.getBoundingClientRect().right, window.innerWidth]);
  assert.ok(rect[0] <= rect[1] && rect[2] <= rect[3], "Dialog fits on screen");
  await dialog.evaluate(el => {el.scrollTop = 0;});
  if (process.env.RP_SCREENSHOTS) await page.screenshot({path: path.join(process.env.RP_SCREENSHOTS, mobile ? "touch.png" : "desktop.png")});
  await page.keyboard.press("Escape");
  await page.locator('[data-page="sessions"] .page-heading a').click();
  assert.match(await card.locator("[data-diagnostic]").innerText(), /Raccolta/);
  assert.equal(await page.locator('[data-id="second-device"] [data-diagnostic]').isVisible(), false);
  await begin();
  await page.evaluate(() => {
    handleWsMessage({type: "heartbeat_ack", sessionId: "private-session", leaseSeconds: 15});
    clearSession("WebSocket closed");
  });
  assert.match(await dialog.innerText(), /Collegamento WebSocket interrotto/);
  assert.match(await details.innerText(), /ws_closed/);
  await dialog.getByRole("button", {name: "Chiudi diagnostica"}).click();
  await page.locator('[data-page="sessions"] .page-heading a').click();
  await page.evaluate(() => renderDevices(state.devices));
  await begin();

  await page.evaluate(() => {
    oldReport("end", "ws_closed");
    peer.iceGatheringState = "complete";
    peer.dispatchEvent(new Event("icegatheringstatechange"));
  });
  await page.waitForFunction(() => window.offer?.kind === "offer");
  assert.match(await status.innerText(), /Risposta di Android/);
  assert.equal(await page.locator("#sendTextButton").isDisabled(), true);
  assert.equal(await page.evaluate(async live => {
    const sdp = offer.sdp.replaceAll("12:", "34:").replace("a=recvonly", "a=sendonly");
    const answer = {...offer, kind: "answer", publicKey: phone.publicKeySpki, sdp};
    answer.signature = await RemotePocketE2EE.sign(phone, await RemotePocketE2EE.transcript(answer, live));
    return handleWsMessage(answer);
  }, video), true);
  assert.match(await status.innerText(), /Connessione ICE/);
  await page.evaluate(() => {
    peer.iceConnectionState = "connected";
    peer.dispatchEvent(new Event("iceconnectionstatechange"));
  });
  assert.match(await status.innerText(), /DTLS/);
  await page.evaluate(() => {
    peer.sctp.transport.state = "connected";
    peer.sctp.transport.dispatchEvent(new Event("statechange"));
  });
  assert.match(await status.innerText(), /[Cc]anale dati/);
  const dtls = details.locator("dt", {hasText: /^DTLS$/}).locator("+ dd");
  assert.equal(await dtls.innerText(), "connected");
  if (video) {
    await page.evaluate(() => {
      peer.initialTransport.state = "failed";
      peer.initialTransport.dispatchEvent(new Event("statechange"));
    });
    assert.equal(await dtls.innerText(), "connected");
  }
  await page.evaluate(() => {
    peer.channel.readyState = "open";
    peer.channel.dispatchEvent(new Event("open"));
    peer.channel.onopen();
  });
  if (video) {
    assert.match(await status.innerText(), /Conferma Live HD/);
    assert.equal(await page.locator("#sendTextButton").isDisabled(), true);
    assert.equal(await page.locator("#screenVideo").evaluate(el => el.srcObject === null), true);
  }
  await page.evaluate(() => handleWsMessage({type: "e2ee_ready", sessionId: "private-session"}));
  assert.match(await status.innerText(), /[Ff]otogramma/);
  assert.match(await details.innerText(), /Ricevuta/);
  assert.match(await page.locator("#connectionEncryption").innerText(), /E2EE attiva/);
  if (video) {
    await page.evaluate(() => peer.canvas.getContext("2d").fillRect(0, 0, 16, 16));
    await page.locator("#screenVideo").waitFor({state: "visible"});
    assert.equal(await page.locator("#sendTextButton").isEnabled(), true);
  } else await page.evaluate(() => {
    const header = new TextEncoder().encode(JSON.stringify({type: "screen_frame", format: "jpeg", frameId: 1,
      width: 10, height: 10, sessionId: "private-session"}));
    const data = new Uint8Array(4 + header.length + 1);
    new DataView(data.buffer).setUint32(0, header.length, true);
    data.set(header, 4);
    handleBinaryMessage(data.buffer, "private-session");
  });
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => {throw new Error("blocked");};
  });
  assert.equal(await page.locator("#diagnosticSteps [data-step=done]").count(), video ? 16 : 15);
  assert.equal(await status.getAttribute("data-tone"), "ready");
  assert.match(await status.innerText(), /Schermo ricevuto.*Avvisi ICE/);
  await page.click("#copyDiagnostic");
  const fallback = await page.locator("#diagnosticText").inputValue();
  assert.match(fallback, /Offerta inviata/);
  assert.match(fallback, /DTLS · connected/);
  assert.equal(fallback.includes("Condivisione Live HD avviata"), video);
  assert.doesNotMatch(fallback, /private|192\.0\.2|\.local|test-owner|never-copy-this|secret-proof|v=0|[0-9a-f]{64}/);
  if (video) {
    await page.evaluate(() => handleWsMessage({type: "session_end", sessionId: "private-session", reason: "projection_stopped"}));
    assert.match(await details.innerText(), /projection_stopped/);
    assert.equal(await page.locator("#sendTextButton").isDisabled(), true);
  }
  await page.evaluate(() => clearCredentials());
  await dialog.waitFor({state: "hidden"});
  assert.equal(await page.locator("#diagnosticText").inputValue(), "");
  assert.equal(await status.textContent(), "");
  assert.deepEqual(errors, []);
  await page.close();
  console.log((mobile ? "Mobile" : "Desktop") + (video ? " Live HD" : " Standard") + " · diagnostics, ICE failure, successful retry, privacy and logout OK");
}

async function main() {
  const browser = await chromium.launch({executablePath: process.env.CHROME_EXECUTABLE ||
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true});
  try {
    await check(browser, false);
    await check(browser, true);
    await check(browser, false, true);
    await check(browser, true, true);
  } finally {await browser.close();}
}
main().catch(error => {console.error(error); process.exitCode = 1;});
