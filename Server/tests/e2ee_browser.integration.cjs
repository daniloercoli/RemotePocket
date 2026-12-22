// Manual native-browser integration target (not part of the dependency-free Node unit suite).
// Set NODE_PATH to the runtime's node_modules, or PLAYWRIGHT_MODULE to playwright-core.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");

async function main() {
  const iceServers = JSON.parse(process.env.E2EE_TEST_ICE_SERVERS || "[]");
  const iceTransportPolicy = process.env.E2EE_TEST_ICE_POLICY || "all";
  assert.ok(Array.isArray(iceServers), "E2EE_TEST_ICE_SERVERS must be a JSON array");
  assert.ok(["all", "relay"].includes(iceTransportPolicy), "E2EE_TEST_ICE_POLICY must be all or relay");
  const source = fs.readFileSync(path.join(__dirname, "../app/static/e2ee.js"));
  const server = http.createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    if (request.url === "/e2ee.js") {
      response.setHeader("Content-Type", "text/javascript; charset=utf-8"); response.end(source);
    } else {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end('<!doctype html><meta charset="utf-8"><title>E2EE local test</title><script src="/e2ee.js"></script>');
    }
  });
  await new Promise((resolve, reject) => {server.once("error", reject); server.listen(0, "127.0.0.1", resolve);});
  let browser;
  const results = [];
  try {
    browser = await chromium.launch({executablePath: process.env.CHROME_EXECUTABLE || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true});
    const first = await browser.newContext(), second = await browser.newContext();
    const consolePage = await first.newPage(), phonePage = await second.newPage();
    const origin = `http://127.0.0.1:${server.address().port}/`;
    await Promise.all([consolePage.goto(origin), phonePage.goto(origin)]);
    const publicBrowserId = await consolePage.evaluate(async () => {
      globalThis.browserIdentity = await RemotePocketE2EE.identity("owner-test");
      return browserIdentity.browserId;
    });
    const publicPhoneId = await phonePage.evaluate(async () => {
      globalThis.phoneIdentity = await RemotePocketE2EE.identity("phone-test");
      return phoneIdentity.browserId;
    });
    assert.notEqual(publicBrowserId, publicPhoneId);
    await consolePage.reload();
    const persisted = await consolePage.evaluate(async () => {
      globalThis.browserIdentity = await RemotePocketE2EE.identity("owner-test");
      return {id: browserIdentity.browserId, extractable: browserIdentity.privateKey.extractable};
    });
    assert.equal(persisted.id, publicBrowserId);
    assert.equal(persisted.extractable, false);
    await consolePage.evaluate(async pin => {
      await RemotePocketE2EE.pinDevice("owner-test", "dev_test", pin);
      if (await RemotePocketE2EE.getPin("owner-test", "dev_test") !== pin) throw new Error("pin persistence failed");
    }, publicPhoneId);
    results.push("real IndexedDB preserves nonextractable identity and explicit device pin");

    async function negotiate(sessionId, mode = "valid") {
      await consolePage.evaluate(async ({sessionId, mode, iceServers, iceTransportPolicy}) => {
        globalThis.session?.close();
        globalThis.offers = []; globalThis.controls = []; globalThis.frames = []; globalThis.failures = [];
        globalThis.automaticLease = true;
        globalThis.diagnostics = [];
        const pin = await RemotePocketE2EE.getPin("owner-test", "dev_test");
        globalThis.session = new RemotePocketE2EE.Session({sessionId, deviceId: "dev_test", identity: browserIdentity,
          devicePin: mode === "wrong-pin" ? "0".repeat(64) : pin,
          protocol: "rp-e2ee-v1", iceServers, iceTransportPolicy, leaseSeconds: 15,
          onDiagnostic: (event, value) => diagnostics.push({event, value}),
          onSignal: signal => {offers.push(signal); return true;},
          onControl: message => {
            controls.push(message);
            if (message.type === "heartbeat" && automaticLease) queueMicrotask(() => session.acknowledgeLease(15));
            return true;
          },
          onFrame: packet => frames.push(Array.from(new Uint8Array(packet))),
          onClose: message => failures.push(message)});
        await session.start();
      }, {sessionId, mode, iceServers, iceTransportPolicy});
      const offer = await consolePage.evaluate(() => offers[0]);
      const answer = await phonePage.evaluate(async ({offer, publicBrowserId, iceServers, iceTransportPolicy}) => {
        globalThis.peer?.close();
        globalThis.receivedInputs = [];
        globalThis.dataChannel = null;
        if (await RemotePocketE2EE.fingerprint(offer.publicKey) !== publicBrowserId ||
            !await RemotePocketE2EE.verify(offer.publicKey, await RemotePocketE2EE.transcript(offer), offer.signature)) {
          throw new Error("browser identity proof rejected");
        }
        globalThis.peer = new RTCPeerConnection({iceServers, iceTransportPolicy});
        peer.ondatachannel = event => {
          globalThis.dataChannel = event.channel;
          dataChannel.onmessage = event => receivedInputs.push(JSON.parse(event.data));
        };
        await peer.setRemoteDescription({type: "offer", sdp: offer.sdp});
        await peer.setLocalDescription(await peer.createAnswer());
        if (peer.iceGatheringState !== "complete") {
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("answer ICE gathering timeout")), 10000);
            peer.addEventListener("icegatheringstatechange", () => {
              if (peer.iceGatheringState === "complete") {clearTimeout(timeout); resolve();}
            });
          });
        }
        const message = {...offer, kind: "answer", publicKey: phoneIdentity.publicKeySpki, sdp: peer.localDescription.sdp};
        message.signature = await RemotePocketE2EE.sign(phoneIdentity, await RemotePocketE2EE.transcript(message));
        return message;
      }, {offer, publicBrowserId, iceServers, iceTransportPolicy});
      if (mode === "tampered-sdp") answer.sdp += "a=changed-after-signing:1\r\n";
      const accepted = await consolePage.evaluate(answer => session.acceptSignal(answer), answer);
      return {accepted, answer};
    }

    assert.equal((await negotiate("ses_native")).accepted, true);
    await Promise.all([
      consolePage.waitForFunction(() => session.ready, undefined, {timeout: 10000}),
      phonePage.waitForFunction(() => dataChannel?.readyState === "open", undefined, {timeout: 10000}),
    ]);
    const channelDescription = await phonePage.evaluate(() => ({label: dataChannel.label, ordered: dataChannel.ordered,
      maxRetransmits: dataChannel.maxRetransmits, state: peer.connectionState}));
    assert.equal(channelDescription.label, "rp-e2ee-v1");
    assert.equal(channelDescription.ordered, true);
    assert.equal(channelDescription.maxRetransmits, null);
    const observations = await consolePage.evaluate(() => diagnostics);
    assert.deepEqual(observations.map(item => item.event).filter(event => !["network", "candidate", "iceError"].includes(event)),
      ["local", "gathered", "sent", "answer", "verified", "applied", "ready"]);
    assert.ok(observations.some(item => item.event === "network" && item.value.dtls === "connected" && item.value.channel === "open"));
    assert.doesNotMatch(JSON.stringify(observations), /v=0|a=fingerprint|candidate:|\.local|ses_native|dev_test|[0-9a-f]{64}/);
    results.push("diagnostics follow native negotiation through DTLS and data channel without signal contents");
    await consolePage.waitForFunction(async () => (await session.connectionPath())?.route, undefined, {timeout: 5000});
    const pathStats = await consolePage.evaluate(() => session.connectionPath());
    if (!iceServers.length) assert.equal(pathStats.route, "p2p");
    if (iceTransportPolicy === "relay") assert.equal(pathStats.route, "turn");
    assert.ok(pathStats.rttMs === null || (Number.isFinite(pathStats.rttMs) && pathStats.rttMs >= 0));
    results.push(`session reports selected ${pathStats.route} path and RTT ${pathStats.rttMs ?? "unavailable"} ms`);
    if (iceTransportPolicy === "relay") {
      const selectedCandidates = async page => page.evaluate(async () => {
        const connection = globalThis.session?.pc || globalThis.peer;
        const stats = await connection.getStats();
        const pairs = [...stats.values()].filter(item => item.type === "transport" && item.selectedCandidatePairId)
          .map(item => stats.get(item.selectedCandidatePairId));
        if (!pairs.length) throw new Error("No selected ICE candidate pair in native getStats");
        return pairs.map(pair => ({local: stats.get(pair.localCandidateId)?.candidateType,
          remote: stats.get(pair.remoteCandidateId)?.candidateType}));
      });
      const candidates = await Promise.all([selectedCandidates(consolePage), selectedCandidates(phonePage)]);
      for (const peerCandidates of candidates) for (const pair of peerCandidates) {
        assert.equal(pair.local, "relay", "Selected local ICE candidate must be relay");
        assert.equal(pair.remote, "relay", "Selected remote ICE candidate must be relay");
      }
      results.push("both native peers selected only relay ICE candidates (verified with getStats)");
    }

    const sentPacket = await phonePage.evaluate(() => {
      const canvas = document.createElement("canvas"); canvas.width = 32; canvas.height = 24;
      const painter = canvas.getContext("2d"); painter.fillStyle = "#2468ac"; painter.fillRect(0, 0, 32, 24);
      const jpeg = Uint8Array.from(atob(canvas.toDataURL("image/jpeg", .7).split(",")[1]), character => character.charCodeAt(0));
      const metadata = new TextEncoder().encode(JSON.stringify({type: "screen_frame", sessionId: "ses_native", frameId: 1,
        width: 32, height: 24, format: "jpeg"}));
      const packet = new Uint8Array(4 + metadata.length + jpeg.length);
      new DataView(packet.buffer).setUint32(0, metadata.length, true); packet.set(metadata, 4); packet.set(jpeg, 4 + metadata.length);
      for (let offset = 0; offset < packet.length; offset += 200) {
        const payload = packet.subarray(offset, Math.min(offset + 200, packet.length));
        const message = new Uint8Array(16 + payload.length), view = new DataView(message.buffer);
        message.set([82, 80, 70, 49]); view.setUint32(4, 1, true); view.setUint32(8, packet.length, true); view.setUint32(12, offset, true);
        message.set(payload, 16); dataChannel.send(message);
      }
      return Array.from(packet);
    });
    await consolePage.waitForFunction(() => frames.length === 1);
    assert.deepEqual(await consolePage.evaluate(() => frames[0]), sentPacket);
    assert.equal(await consolePage.evaluate(() => session.sendInput({type: "input_text", sessionId: "ses_native", text: "caffè ☕"})), true);
    assert.equal(await consolePage.evaluate(() => session.sendInput({type: "input_global_action", sessionId: "ses_native", action: "BACK"})), true);
    await phonePage.waitForFunction(() => receivedInputs.length === 3);
    const inputs = await phonePage.evaluate(() => receivedInputs);
    const counters = await consolePage.evaluate(() => [session.receivedBytes, session.sentBytes]);
    assert.equal(counters[0], sentPacket.length + Math.ceil(sentPacket.length / 200) * 16);
    assert.equal(counters[1], inputs.reduce((total, input) => total + Buffer.byteLength(JSON.stringify(input)), 0));
    assert.deepEqual(inputs.map(message => message.seq), [1, 2, 3]);
    assert.deepEqual(inputs[0], {type: "frame_ack", sessionId: "ses_native", frameId: 1, seq: 1});
    assert.equal(inputs[1].text, "caffè ☕");
    assert.equal(inputs[2].action, "BACK");
    assert.equal(await consolePage.evaluate(() => controls.some(message => message.type === "frame_ack" || message.type.startsWith("input_"))), false);
    results.push("native browser-browser DTLS/SCTP delivers JPEG fragments, a receipt and sequenced controls");

    for (const mode of ["tampered-sdp", "wrong-pin"]) {
      assert.equal((await negotiate(`ses_${mode.replaceAll("-", "_")}`, mode)).accepted, false);
      assert.equal(await consolePage.evaluate(() => session.closed && !session.ready && session.pc.remoteDescription === null), true);
      assert.deepEqual(await consolePage.evaluate(() => diagnostics.map(item => item.event)
        .filter(event => ["answer", "verified", "applied", "ready"].includes(event))), ["answer"]);
      results.push(`${mode} rejected before applying remote SDP`);
    }

    assert.equal((await negotiate("ses_lease")).accepted, true);
    await consolePage.waitForFunction(() => session.ready);
    await consolePage.evaluate(() => {automaticLease = false;});
    await consolePage.waitForFunction(() => session.closed, undefined, {timeout: 20000});
    assert.equal(await consolePage.evaluate(() => !session.ready && session.channel.readyState === "closed"), true);
    results.push("expired server lease closes a live native data channel");
    console.log(JSON.stringify({passed: results.length, browser: await browser.version(), iceTransportPolicy, results}, null, 2));
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => {console.error(error); process.exitCode = 1;});
