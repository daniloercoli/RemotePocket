const test = require("node:test");
const assert = require("node:assert/strict");
const {webcrypto, createHash, createPublicKey, verify: verifySignature} = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../app/static/e2ee.js"), "utf8");

// Models committed structured-clone records and serialized transactions across tabs.
function persistentStorage() {
  const stores = new Map();
  let queue = Promise.resolve();
  const db = {
    objectStoreNames: {contains: name => stores.has(name)},
    createObjectStore(name) {stores.set(name, new Map());}, close() {},
    transaction(name) {
      const operations = [];
      const tx = {objectStore() {
        return {
          get(key) {
            const request = {};
            operations.push(() => {request.result = structuredClone(stores.get(name).get(key)); request.onsuccess?.();});
            return request;
          },
          add(value, key) {operations.push(() => {
            if (stores.get(name).has(key)) throw new Error("duplicate key");
            stores.get(name).set(key, structuredClone(value));
          });},
          put(value, key) {operations.push(() => stores.get(name).set(key, structuredClone(value)));},
          delete(key) {operations.push(() => stores.get(name).delete(key));},
        };
      }};
      queue = queue.then(() => {
        try {while (operations.length) operations.shift()(); tx.oncomplete?.();}
        catch (error) {tx.error = error; tx.onabort?.();}
      });
      return tx;
    },
  };
  return {stores, open() {
    const request = {};
    queueMicrotask(() => {request.result = db; request.onupgradeneeded?.(); request.onsuccess?.();});
    return request;
  }};
}

function load(storage = persistentStorage(), additions = {}) {
  const scope = vm.createContext({crypto: webcrypto, indexedDB: storage, TextEncoder,
    TextDecoder, Uint8Array, ArrayBuffer, DataView, btoa, atob, console, ...additions});
  vm.runInContext(source, scope);
  return {scope, storage, api: vm.runInContext("RemotePocketE2EE", scope)};
}

const offerSdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 " + "12:".repeat(31) + "12\r\na=setup:actpass\r\n";
const answerSdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 " + "34:".repeat(31) + "34\r\na=setup:active\r\n";

function nativeChannelHarness() {
  let now = 100000, nextTimer = 0;
  const timers = new Map(), peers = [];
  class ClockDate extends Date {static now() {return now;}}
  const schedule = (callback, delay, repeat = false) => {
    const id = ++nextTimer; timers.set(id, {callback, due: now + delay, delay, repeat}); return id;
  };
  const clear = id => timers.delete(id);
  class PeerConnection {
    constructor(configuration) {this.configuration = configuration; this.iceGatheringState = "complete"; peers.push(this);}
    createDataChannel(label, options) {
      this.channel = {label, options, readyState: "connecting", bufferedAmount: 0, sent: [],
        send(value) {this.sent.push(JSON.parse(value));},
        close() {this.readyState = "closed"; this.onclose?.();},
        open() {this.readyState = "open"; this.onopen?.();},
        deliver(data) {this.onmessage?.({data});},
      };
      return this.channel;
    }
    async createOffer() {return {type: "offer", sdp: offerSdp};}
    async setLocalDescription(description) {this.localDescription = description;}
    async setRemoteDescription(description) {this.remoteDescription = description;}
    close() {this.connectionState = "closed"; this.onconnectionstatechange?.();}
  }
  return {peers, timers, environment: {RTCPeerConnection: PeerConnection, Date: ClockDate,
    setTimeout: (callback, delay) => schedule(callback, delay), setInterval: (callback, delay) => schedule(callback, delay, true),
    clearTimeout: clear, clearInterval: clear},
    advance(delay) {
      now += delay;
      for (const [id, timer] of [...timers]) {
        if (timer.due > now || !timers.has(id)) continue;
        if (timer.repeat) timer.due = now + timer.delay; else timers.delete(id);
        timer.callback();
      }
    },
  };
}

async function negotiatingSession(onDiagnostic) {
  const native = nativeChannelHarness();
  const {api} = load(undefined, native.environment);
  const browser = await api.createIdentity(), phone = await api.createIdentity();
  const offers = [], controls = [], frames = [], failures = [];
  let ready = 0;
  const session = new api.Session({sessionId: "ses_test", deviceId: "dev_test", identity: browser,
    devicePin: phone.browserId, protocol: "rp-e2ee-v1", iceServers: [], iceTransportPolicy: "all", leaseSeconds: 15,
    onSignal: value => {offers.push(value); return true;}, onControl: value => {controls.push(value); return true;},
    onDiagnostic, onFrame: value => frames.push(value), onReady: () => ready++, onClose: value => failures.push(value)});
  await session.start();
  const answer = async changes => {
    const message = {type: "e2ee_signal", kind: "answer", sessionId: "ses_test", deviceId: "dev_test",
      publicKey: phone.publicKeySpki, browserKeyId: browser.browserId, nonce: offers[0].nonce,
      offerHash: offers[0].offerHash, sdp: answerSdp, ...changes};
    message.signature = await api.sign(phone, await api.transcript(message));
    return message;
  };
  const open = async () => {await session.acceptSignal(await answer()); native.peers[0].channel.open();};
  return {api, native, session, browser, phone, offers, controls, frames, failures, answer, open, ready: () => ready};
}

test("failing diagnostic observer cannot interrupt negotiation or enable early input", async () => {
  const events = [];
  const app = await negotiatingSession(event => {events.push(event); throw new Error("observer unavailable");});
  assert.equal(app.session.ready, false);
  await app.open();
  assert.equal(app.ready(), 1);
  assert.equal(app.failures.length, 0);
  assert.ok(events.includes("sent") && events.includes("verified") && events.includes("ready"));
  app.session.close();
});

function framePacket(frameId = 1, sessionId = "ses_test") {
  const header = Buffer.from(JSON.stringify({type: "screen_frame", sessionId, frameId, width: 10, height: 20, format: "jpeg"}));
  const packet = Buffer.alloc(4 + header.length + 4);
  packet.writeUInt32LE(header.length); header.copy(packet, 4); packet.set([255, 216, 255, 217], 4 + header.length);
  return packet;
}

function chunk(packet, frameId = 1, offset = 0, size = packet.length - offset) {
  const bytes = new Uint8Array(16 + size), view = new DataView(bytes.buffer);
  bytes.set([82, 80, 70, 49]); view.setUint32(4, frameId, true);
  view.setUint32(8, packet.length, true); view.setUint32(12, offset, true);
  bytes.set(packet.subarray(offset, offset + size), 16);
  return bytes.buffer;
}

test("browser identity is P-256, nonextractable and identified by the public SPKI hash", async () => {
  const {api} = load();
  const identity = await api.createIdentity();
  assert.equal(identity.privateKey.extractable, false);
  assert.equal(identity.privateKey.algorithm.namedCurve, "P-256");
  assert.equal(identity.browserId, createHash("sha256").update(Buffer.from(identity.publicKeySpki, "base64")).digest("hex"));
  await assert.rejects(webcrypto.subtle.exportKey("pkcs8", identity.privateKey));
});

test("ECDSA proofs use canonical Base64URL P1363 signatures and reject altered transcripts", async () => {
  const {api} = load();
  const identity = await api.createIdentity(), other = await api.createIdentity();
  const transcript = JSON.stringify(["test-domain", "device", "session", "utf8: caffè ☕"]);
  const signature = await api.sign(identity, transcript);
  assert.equal(api.decode(signature).length, 64);
  assert.ok(await api.verify(identity.publicKeySpki, transcript, signature));
  const publicKey = createPublicKey({key: Buffer.from(identity.publicKeySpki, "base64url"), format: "der", type: "spki"});
  assert.ok(verifySignature("sha256", Buffer.from(transcript), {key: publicKey, dsaEncoding: "ieee-p1363"}, Buffer.from(signature, "base64url")));
  assert.equal(await api.verify(identity.publicKeySpki, transcript + " ", signature), false);
  assert.equal(await api.verify(other.publicKeySpki, transcript, signature), false);
  assert.equal(await api.verify(identity.publicKeySpki, transcript, signature + "="), false);
  assert.equal(await api.verify(identity.publicKeySpki, transcript, api.encode(new Uint8Array(63))), false);
});

test("two tabs initializing concurrently adopt the same committed identity", async () => {
  const storage = persistentStorage();
  const first = load(storage), second = load(storage);
  const [a, b] = await Promise.all([first.api.identity("owner"), second.api.identity("owner")]);
  assert.equal(a.browserId, b.browserId);
  assert.equal(storage.stores.get("identities").size, 1);
  const reloaded = load(storage);
  assert.equal((await reloaded.api.identity("owner")).browserId, a.browserId);
  assert.notEqual((await reloaded.api.identity("other-owner")).browserId, a.browserId);
});

test("corrupted identities fail closed without replacement", async () => {
  const storage = persistentStorage();
  const first = load(storage);
  const identity = await first.api.identity("owner");
  const key = JSON.stringify(["owner"]);
  storage.stores.get("identities").set(key, {...identity, browserId: "0".repeat(64)});
  const reloaded = load(storage);
  await assert.rejects(reloaded.api.identity("owner"), /incoerente/);
  assert.equal(storage.stores.get("identities").get(key).browserId, "0".repeat(64));
  assert.equal(storage.stores.get("identities").size, 1);
});

test("device pins are explicit, persistent and scoped to account and device", async () => {
  const storage = persistentStorage(), {api} = load(storage);
  assert.equal(await api.getPin("owner", "phone"), null);
  const pin = "ab12".repeat(16);
  await api.pinDevice("owner", "phone", api.formatFingerprint(pin).toUpperCase());
  assert.equal(await load(storage).api.getPin("owner", "phone"), pin);
  assert.equal(await api.getPin("other-owner", "phone"), null);
  assert.equal(await api.getPin("owner", "other-phone"), null);
  await assert.rejects(api.pinDevice("owner", "phone", "not an Android fingerprint"));
  assert.equal(await api.getPin("owner", "phone"), pin);
  const identity = await api.identity("owner");
  await api.pinDevice("owner", "other-phone", pin);
  await api.pinDevice("other-owner", "phone", pin);
  await api.forgetPin("owner", "phone");
  assert.equal(await load(storage).api.getPin("owner", "phone"), null);
  assert.equal(await api.getPin("owner", "other-phone"), pin);
  assert.equal(await api.getPin("other-owner", "phone"), pin);
  assert.equal((await load(storage).api.identity("owner")).browserId, identity.browserId);
});

test("unavailable local persistence cannot silently fall back to an ephemeral identity", async () => {
  const {api} = load(undefined, {indexedDB: undefined});
  await assert.rejects(api.identity("owner"), /storage del sito/);
});

test("public-key base64 rejects noncanonical and oversized encodings", () => {
  const {api} = load();
  assert.deepEqual([...api.decode("AQID")], [1, 2, 3]);
  assert.deepEqual([...api.decode("AQI")], [1, 2]);
  for (const value of ["", "AQID\n", "AQI=", "A===", "AB", "A".repeat(5500)]) {
    assert.throws(() => api.decode(value));
  }
});

test("v2 binds exactly one Android video track to the authenticated data transport", async () => {
  const {api} = load();
  const sdp = ["v=0", "a=group:BUNDLE 0 1", "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "a=mid:0", "a=recvonly", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "a=mid:1",
    "a=fingerprint:sha-256 " + "12:".repeat(31) + "12", ""].join("\r\n");
  const message = {kind: "offer", deviceId: "dev_test", sessionId: "ses_test", sdp,
    nonce: "b".repeat(64), browserKeyId: "a".repeat(64), offerHash: "c".repeat(64)};
  assert.match(await api.transcript(message, true), /^RP-E2EE-SDP-2\noffer\n/);
  assert.match(await api.transcript({...message, kind: "answer", sdp: sdp.replace("recvonly", "sendonly")}, true),
    /^RP-E2EE-SDP-2\nanswer\n/);
  await assert.rejects(api.transcript(message));
  await assert.rejects(api.transcript({...message, kind: "answer"}, true));
  for (const invalid of [offerSdp, sdp.replace("recvonly", "sendrecv"), sdp.replace("video 9", "video 0"),
    sdp.replace("UDP/TLS/RTP/SAVPF", "RTP/AVP"), sdp.replace("BUNDLE 0 1", "BUNDLE 0"),
    sdp.replace("mid:0", "mid:1"), sdp + "m=audio 9 UDP/TLS/RTP/SAVPF 96\r\n",
    sdp + "a=fingerprint:sha-256 " + "23:".repeat(31) + "23\r\n"]) {
    await assert.rejects(api.transcript({...message, sdp: invalid}, true));
  }
});

test("SDP signatures bind both identities, session, nonce, offer hash and exact SDP bytes", async () => {
  const app = await negotiatingSession(), offer = app.offers[0];
  const hash = createHash("sha256").update(offerSdp).digest("hex");
  assert.equal(offer.offerHash, hash);
  const expected = `RP-E2EE-SDP-1\noffer\ndev_test\nses_test\n${app.browser.browserId}\n${offer.nonce}\n${hash}\n${hash}\n`;
  assert.equal(await app.api.transcript(offer), expected);
  assert.ok(await app.api.verify(offer.publicKey, expected, offer.signature));
  assert.equal(app.session.sendInput({type: "input_text", sessionId: "ses_test", text: "private"}), false);
  await app.open();
  assert.equal(app.ready(), 1);
  assert.equal(app.session.ready, true);
  assert.equal(app.native.peers[0].channel.label, "rp-e2ee-v1");
  assert.equal(app.native.peers[0].channel.options.ordered, true);
  assert.deepEqual(JSON.parse(JSON.stringify(app.controls)), [{type: "e2ee_ready", sessionId: "ses_test"}]);
  app.session.sendInput({type: "input_text", sessionId: "ses_test", text: "private"});
  app.session.sendInput({type: "input_global_action", sessionId: "ses_test", action: "BACK"});
  assert.deepEqual(app.native.peers[0].channel.sent.map(value => value.seq), [1, 2]);
  assert.equal(app.offers.length, 1);
  assert.equal(app.controls.some(value => value.type.startsWith("input_")), false);
});

test("the signed profile permits one data-only media section and one SHA-256 fingerprint", async () => {
  const app = await negotiatingSession(), offer = app.offers[0];
  for (const sdp of [offerSdp + "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n", offerSdp + "\0",
    offerSdp.replace("m=application", "m=audio"), offerSdp + "a=fingerprint:sha-256 " + "56:".repeat(31) + "56\r\n"]) {
    await assert.rejects(app.api.transcript({...offer, sdp}));
  }
});

for (const field of ["sessionId", "deviceId", "browserKeyId", "nonce", "offerHash", "sdp", "signature", "publicKey"]) {
  test(`altering an authenticated answer's ${field} fails closed`, async () => {
    const app = await negotiatingSession(), message = await app.answer();
    if (["browserKeyId", "nonce", "offerHash"].includes(field)) message[field] = "0".repeat(64);
    else if (field === "sdp") message.sdp += "a=extra:changed\r\n";
    else if (field === "signature") message.signature = app.api.encode(new Uint8Array(64));
    else if (field === "publicKey") message.publicKey = app.browser.publicKeySpki;
    else message[field] = "other";
    assert.equal(await app.session.acceptSignal(message), false);
    assert.equal(app.session.closed, true);
    assert.equal(app.session.ready, false);
    assert.equal(app.native.peers[0].remoteDescription, undefined);
    assert.equal(app.failures.length, 1);
  });
}

test("replaying a verified answer terminates the channel", async () => {
  const app = await negotiatingSession(), answer = await app.answer();
  assert.equal(await app.session.acceptSignal(answer), true);
  app.native.peers[0].channel.open();
  assert.equal(await app.session.acceptSignal(answer), false);
  assert.equal(app.session.closed, true);
});

test("the selected ICE pair alone determines the route and round-trip time", async () => {
  const app = await negotiatingSession();
  assert.equal(await app.session.connectionPath(), null);
  await app.open();
  const pc = app.native.peers[0];
  const pair = {type: "candidate-pair", state: "succeeded", localCandidateId: "l", remoteCandidateId: "r", currentRoundTripTime: .0436};
  const stats = new Map([
    ["unused", {...pair, nominated: true, localCandidateId: "relay"}],
    ["relay", {candidateType: "relay"}],
    ["t", {type: "transport", selectedCandidatePairId: "current"}],
    ["current", pair], ["l", {candidateType: "host", address: "private"}], ["r", {candidateType: "srflx"}],
  ]);
  pc.getStats = async () => stats;
  const read = async () => ({...await app.session.connectionPath()});
  assert.deepEqual(await read(), {route: "p2p", rttMs: 44});
  pair.remoteCandidateId = "relay";
  pair.currentRoundTripTime = 0;
  assert.deepEqual(await read(), {route: "turn", rttMs: 0});
  pair.localCandidateId = "relay";
  pair.remoteCandidateId = "r";
  delete pair.currentRoundTripTime;
  assert.deepEqual(await read(), {route: "turn", rttMs: null});
  pair.localCandidateId = "missing";
  assert.deepEqual(await read(), {route: null, rttMs: null});
  stats.delete("t");
  assert.equal((await read()).route, null);
  pair.selected = true;
  pair.localCandidateId = "l";
  assert.equal((await read()).route, "p2p");
  pc.getStats = async () => { throw Error("unavailable"); };
  assert.deepEqual(await read(), {route: null, rttMs: null});
  pc.sctp = {transport: {iceTransport: {getSelectedCandidatePair: () => ({local: {type: "host"}, remote: {type: "relay"}})}}};
  assert.deepEqual(await read(), {route: "turn", rttMs: null});
  assert.equal(app.session.ready, true);
  const late = app.session.connectionPath();
  app.session.close();
  assert.equal(await late, null);
});

test("screen chunks reassemble within one authenticated session and release their buffer", async () => {
  const app = await negotiatingSession(); await app.open();
  const packet = framePacket(), channel = app.native.peers[0].channel;
  channel.deliver(chunk(packet, 1, 0, 20));
  assert.equal(app.frames.length, 0);
  channel.deliver(chunk(packet, 1, 20));
  assert.equal(app.frames.length, 1);
  assert.deepEqual(Buffer.from(app.frames[0]), packet);
  assert.equal(app.session.frame, null);
  assert.equal(app.session.receivedBytes, packet.length + 2 * 16);
  assert.deepEqual(channel.sent, [{type: "frame_ack", sessionId: "ses_test", frameId: 1, seq: 1}]);
  assert.equal(app.session.sendInput({type: "input_text", sessionId: "ses_test", text: "caffè ☕"}), true);
  assert.equal(app.session.sentBytes, channel.sent.reduce((total, message) => total + Buffer.byteLength(JSON.stringify(message)), 0));
});

test("frame receipts follow complete delivery and share the ordered input sequence", async () => {
  const app = await negotiatingSession(); await app.open();
  const channel = app.native.peers[0].channel, sessionId = "ses_test";
  const packet = framePacket();
  const action = {type: "input_global_action", sessionId, action: "BACK"};
  assert.equal(app.session.sendInput({type: "frame_ack", sessionId, frameId: 1}), false);
  assert.equal(app.session.sendInput(action), true);
  channel.deliver(chunk(packet, 1, 0, 20));
  assert.equal(channel.sent.length, 1);
  channel.deliver(chunk(packet, 1, 20));
  channel.deliver(chunk(framePacket(15), 15));
  assert.equal(app.frames.length, 2);
  assert.equal(app.session.sendInput(action), true);
  assert.deepEqual(channel.sent, [
    {...action, seq: 1},
    {type: "frame_ack", sessionId, frameId: 1, seq: 2},
    {type: "frame_ack", sessionId, frameId: 15, seq: 3},
    {...action, seq: 4},
  ]);
});

test("closing the session during frame delivery suppresses the receipt", async () => {
  const app = await negotiatingSession(); await app.open();
  const channel = app.native.peers[0].channel;
  app.session.onFrame = () => app.session.close();
  channel.deliver(chunk(framePacket()));
  assert.equal(app.session.closed, true);
  assert.equal(channel.sent.length, 0);
});

for (const corruption of ["magic", "gap", "context", "oversized", "duplicate", "text"]) {
  test(`invalid screen data is rejected: ${corruption}`, async () => {
    const app = await negotiatingSession(); await app.open();
    const packet = framePacket(1, corruption === "context" ? "other" : "ses_test");
    let data = chunk(packet);
    if (corruption === "magic") new Uint8Array(data)[0] = 0;
    if (corruption === "gap") data = chunk(packet, 1, 20);
    if (corruption === "oversized") new DataView(data).setUint32(8, 8 * 1024 * 1024 + 1, true);
    if (corruption === "text") data = "legacy plaintext";
    if (corruption === "duplicate") app.native.peers[0].channel.deliver(data);
    app.native.peers[0].channel.deliver(data);
    assert.equal(app.session.closed, true);
    assert.equal(app.frames.length, corruption === "duplicate" ? 1 : 0);
    assert.equal(app.native.peers[0].channel.sent.length, app.frames.length);
  });
}

test("lease expiry closes even a connected native data channel and discards queued state", async () => {
  const app = await negotiatingSession(); await app.open();
  app.native.advance(5000);
  assert.equal(app.controls.at(-1).type, "heartbeat");
  app.session.acknowledgeLease(15);
  app.native.advance(10000);
  assert.equal(app.session.closed, false);
  app.native.advance(5001);
  assert.equal(app.session.closed, true);
  assert.equal(app.native.peers[0].channel.readyState, "closed");
  assert.equal(app.session.sendInput({type: "input_text", sessionId: "ses_test", text: "late"}), false);
  assert.equal(app.native.timers.size, 0);
});

test("unsolicited data before peer verification and congested controls fail closed", async () => {
  const pending = await negotiatingSession();
  pending.native.peers[0].channel.deliver(chunk(framePacket()));
  assert.equal(pending.session.closed, true);
  assert.equal(pending.frames.length, 0);
  const active = await negotiatingSession(); await active.open();
  active.native.peers[0].channel.bufferedAmount = 256 * 1024 + 1;
  assert.equal(active.session.sendInput({type: "input_text", sessionId: "ses_test", text: "private"}), false);
  assert.equal(active.session.closed, true);
  assert.equal(active.native.peers[0].channel.sent.length, 0);
});
