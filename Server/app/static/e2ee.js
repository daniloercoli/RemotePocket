// Application identities authenticate the native WebRTC channel. DTLS owns data encryption.
const RemotePocketE2EE = (() => {
  "use strict";
  const VERSION = 1;
  const VIDEO = "rp-e2ee-v2";
  const DATABASE = "remotepocket-e2ee";
  const identities = new Map();
  let database;

  function requireCrypto() {
    if (!globalThis.crypto?.subtle) throw new Error("La protezione end-to-end richiede HTTPS o localhost.");
  }

  function encode(value) {
    return btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function decode(value, maximum = 4096) {
    if (typeof value !== "string" || !value || value.length > Math.ceil(maximum * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new Error("Codifica crittografica non valida.");
    }
    const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(padded), character => character.charCodeAt(0));
    if (bytes.length > maximum || encode(bytes) !== value) throw new Error("Codifica crittografica non canonica.");
    return bytes;
  }

  async function fingerprint(publicKeySpki) {
    requireCrypto();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", decode(publicKeySpki, 256)));
    return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async function importPublicKey(publicKeySpki) {
    requireCrypto();
    const bytes = decode(publicKeySpki, 256);
    const key = await crypto.subtle.importKey("spki", bytes, {name: "ECDSA", namedCurve: "P-256"}, true, ["verify"]);
    if (encode(await crypto.subtle.exportKey("spki", key)) !== publicKeySpki) {
      throw new Error("Chiave pubblica E2EE non canonica.");
    }
    return key;
  }

  async function sign(identity, transcript) {
    if (typeof transcript !== "string") throw new Error("Trascrizione E2EE non valida.");
    const signature = new Uint8Array(await crypto.subtle.sign({name: "ECDSA", hash: "SHA-256"},
      identity.privateKey, new TextEncoder().encode(transcript)));
    if (signature.length !== 64) throw new Error("Formato della firma E2EE non supportato.");
    return encode(signature);
  }

  async function verify(publicKeySpki, transcript, signature) {
    try {
      if (typeof transcript !== "string") return false;
      const raw = decode(signature, 64);
      if (raw.length !== 64) return false;
      return await crypto.subtle.verify({name: "ECDSA", hash: "SHA-256"},
        await importPublicKey(publicKeySpki), raw, new TextEncoder().encode(transcript));
    } catch (_) { return false; }
  }

  function normalizeFingerprint(value) {
    if (typeof value !== "string") throw new Error("Inserisci l’impronta mostrata dall’app Android.");
    const result = value.replace(/[\s:-]/g, "");
    if (!result) throw new Error("Incolla l’impronta del telefono.");
    if (/[^0-9a-fA-F]/.test(result)) {
      throw new Error("Sono ammessi solo numeri da 0 a 9 e lettere da A a F. Copia solo l’impronta, senza nome, data o ora.");
    }
    if (result.length < 64) throw new Error("Impronta incompleta (" + result.length + " di 64 caratteri). Ricopiala per intero dal telefono.");
    if (result.length > 64) throw new Error("Hai inserito " + result.length + " caratteri invece di 64. Svuota il campo e incolla una sola impronta.");
    return result.toLowerCase();
  }

  function formatFingerprint(value) {
    return normalizeFingerprint(value).match(/.{1,4}/g).join(" ");
  }

  function scopeKey(ownerId, deviceId) {
    if (typeof ownerId !== "string" || !ownerId || ownerId.length > 200 || /[\x00-\x1f]/.test(ownerId)) {
      throw new Error("Account non disponibile per l’identità E2EE.");
    }
    if (deviceId !== undefined && (typeof deviceId !== "string" || !deviceId || deviceId.length > 200)) {
      throw new Error("Dispositivo non valido.");
    }
    return JSON.stringify(deviceId === undefined ? [ownerId] : [ownerId, deviceId]);
  }

  function openDatabase() {
    if (!globalThis.indexedDB) return Promise.reject(new Error("Questo browser non consente di conservare l’identità E2EE. Abilita lo storage del sito."));
    if (!database) {
      database = new Promise((resolve, reject) => {
        const request = indexedDB.open(DATABASE, VERSION);
        request.onupgradeneeded = () => {
          for (const name of ["identities", "pins"]) {
            if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
          }
        };
        request.onerror = () => reject(new Error("Archivio E2EE non disponibile. L’identità non è stata sostituita."));
        request.onblocked = () => reject(new Error("Chiudi le altre schede RemotePocket per aprire l’archivio E2EE."));
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); database = null; identities.clear(); };
          resolve(db);
        };
      }).catch(error => { database = null; throw error; });
    }
    return database;
  }

  async function record(storeName, key, candidate) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, candidate === undefined ? "readonly" : "readwrite");
      const store = transaction.objectStore(storeName);
      const request = store.get(key);
      let value;
      request.onsuccess = () => {
        value = request.result;
        if (value === undefined && candidate !== undefined) { value = candidate; store.add(candidate, key); }
      };
      transaction.oncomplete = () => resolve(value);
      transaction.onerror = transaction.onabort = () => reject(new Error("Impossibile leggere o salvare i dati E2EE del browser."));
    });
  }

  async function createIdentity() {
    requireCrypto();
    const keys = await crypto.subtle.generateKey({name: "ECDSA", namedCurve: "P-256"}, false, ["sign", "verify"]);
    const publicKeySpki = encode(await crypto.subtle.exportKey("spki", keys.publicKey));
    return {version: VERSION, privateKey: keys.privateKey, publicKey: keys.publicKey,
      publicKeySpki, browserId: await fingerprint(publicKeySpki)};
  }

  async function validateIdentity(value) {
    if (!value || value.version !== VERSION || value.privateKey?.type !== "private" ||
        value.privateKey.extractable !== false || value.privateKey.algorithm?.name !== "ECDSA" ||
        value.privateKey.algorithm?.namedCurve !== "P-256" || !value.privateKey.usages.includes("sign") ||
        value.publicKey?.type !== "public" || value.publicKey.algorithm?.namedCurve !== "P-256") {
      throw new Error("Identità E2EE locale non valida. Non è stata generata una chiave sostitutiva.");
    }
    const publicKeySpki = encode(await crypto.subtle.exportKey("spki", value.publicKey));
    if (publicKeySpki !== value.publicKeySpki || await fingerprint(publicKeySpki) !== value.browserId) {
      throw new Error("Identità E2EE locale incoerente. Ripeti l’autorizzazione da Android dopo il recupero del browser.");
    }
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const signature = await crypto.subtle.sign({name: "ECDSA", hash: "SHA-256"}, value.privateKey, challenge);
    if (!await crypto.subtle.verify({name: "ECDSA", hash: "SHA-256"}, value.publicKey, signature, challenge)) {
      throw new Error("Le chiavi dell’identità E2EE locale non corrispondono.");
    }
    return value;
  }

  function identity(ownerId) {
    const key = scopeKey(ownerId);
    if (!identities.has(key)) {
      const pending = (async () => {
        let value = await record("identities", key);
        if (value === undefined) {
          // A read/write transaction chooses one identity if two tabs initialize together.
          value = await record("identities", key, await createIdentity());
        }
        return validateIdentity(value);
      })().catch(error => { identities.delete(key); throw error; });
      identities.set(key, pending);
    }
    return identities.get(key);
  }

  async function getPin(ownerId, deviceId) {
    const value = await record("pins", scopeKey(ownerId, deviceId));
    if (value === undefined) return null;
    if (value.version !== VERSION) throw new Error("Formato dell’impronta locale non supportato.");
    return normalizeFingerprint(value.fingerprint);
  }

  async function pinDevice(ownerId, deviceId, value) {
    const key = scopeKey(ownerId, deviceId);
    const pin = normalizeFingerprint(value);
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const transaction = db.transaction("pins", "readwrite");
      transaction.objectStore("pins").put({version: VERSION, fingerprint: pin}, key);
      transaction.oncomplete = resolve;
      transaction.onerror = transaction.onabort = () => reject(new Error("Impronta non salvata. Riprova."));
    });
    return pin;
  }

  async function forgetPin(ownerId, deviceId) {
    const key = scopeKey(ownerId, deviceId);
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("pins", "readwrite");
      tx.objectStore("pins").delete(key);
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(new Error("Impronta non rimossa."));
    });
  }

  async function sha256(value) {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      byte => byte.toString(16).padStart(2, "0")).join("");
  }

  function sdpText(value, video = false, kind = "offer") {
    if (typeof value !== "string" || !value || value.includes("\0") || new TextEncoder().encode(value).length > 32768) {
      throw new Error("Descrizione del canale end-to-end non valida.");
    }
    const lines = value.split(/\r?\n/), media = lines.filter(line => line.startsWith("m="));
    const fingerprints = lines.filter(line => line.startsWith("a=fingerprint:"));
    const data = media.find(line => line.startsWith("m=application "));
    if (media.length !== (video ? 2 : 1) || !data?.includes("UDP/DTLS/SCTP webrtc-datachannel") || !fingerprints.length ||
        new Set(fingerprints).size !== 1 || !/^a=fingerprint:sha-256 (?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}$/.test(fingerprints[0])) {
      throw new Error("È consentito soltanto un canale dati end-to-end con impronta SHA-256.");
    }
    if (video) {
      const start = lines.findIndex(line => /^m=video [1-9]\d* UDP\/TLS\/RTP\/SAVPF [\d ]+$/.test(line));
      const direction = kind === "offer" ? "a=recvonly" : "a=sendonly";
      const directions = lines.filter(line => /^a=(sendrecv|recvonly|sendonly|inactive)$/.test(line));
      const mids = lines.filter(line => line.startsWith("a=mid:")).map(line => line.slice(6));
      const groups = lines.filter(line => line.startsWith("a=group:BUNDLE "));
      const sectionEnd = lines.findIndex((line, i) => i > start && line.startsWith("m="));
      if (start < 0 || !/^m=application [1-9]\d* UDP\/DTLS\/SCTP webrtc-datachannel$/.test(data) ||
          directions.length !== 1 || !lines.slice(start, sectionEnd < 0 ? undefined : sectionEnd).includes(direction) ||
          mids.length !== 2 || !mids.every(mid => mid.trim()) || new Set(mids).size !== 2 ||
          groups.length !== 1 || groups[0] !== "a=group:BUNDLE " + mids.join(" ")) {
        throw new Error("Live HD richiede una sola traccia video da Android e il canale dei comandi.");
      }
    }
    return value;
  }

  async function transcript(message, video = false) {
    if (!["offer", "answer"].includes(message.kind) ||
        ![message.deviceId, message.sessionId].every(value => typeof value === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(value)) ||
        ![message.browserKeyId, message.nonce, message.offerHash].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) {
      throw new Error("Contesto della firma end-to-end non valido.");
    }
    const hash = await sha256(sdpText(message.sdp, video, message.kind));
    return `RP-E2EE-SDP-${video ? 2 : 1}\n${message.kind}\n${message.deviceId}\n${message.sessionId}\n${message.browserKeyId}\n${message.nonce}\n${message.offerHash}\n${hash}\n`;
  }

  // Only the selected ICE pair describes the route. Gathering relay candidates
  // or having a TURN server configured does not mean that traffic uses it.
  async function selectedPath(pc, videoSession) {
    let local, remote, rttMs = null;
    try {
      const report = await pc.getStats();
      const records = [...report.values()];
      if (videoSession) {
        const inbound = records.find(item => item.type === "inbound-rtp" && item.kind === "video");
        if (inbound) {
          videoSession.receivedBytes = inbound.bytesReceived || 0;
          videoSession.videoFps = inbound.framesPerSecond;
          videoSession.videoCodec = report.get(inbound.codecId)?.mimeType?.split("/")[1];
        }
      }
      const transport = records.find(item => item.type === "transport" && item.selectedCandidatePairId);
      const pair = transport ? report.get(transport.selectedCandidatePairId)
        : records.find(item => item.type === "candidate-pair" && item.selected === true);
      if (pair?.type === "candidate-pair" && pair.state === "succeeded") {
        local = report.get(pair.localCandidateId)?.candidateType;
        remote = report.get(pair.remoteCandidateId)?.candidateType;
        if (Number.isFinite(pair.currentRoundTripTime) && pair.currentRoundTripTime >= 0) {
          rttMs = Math.round(pair.currentRoundTripTime * 1000);
        }
      }
    } catch { /* Some browsers expose the selected path only via the ICE transport. */ }
    if (!local && !remote) {
      try {
        const pair = pc.sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
        local = pair?.local?.type;
        remote = pair?.remote?.type;
      } catch { /* Diagnostics must never interrupt a session. */ }
    }
    const direct = ["host", "srflx", "prflx"];
    const route = local === "relay" || remote === "relay" ? "turn"
      : direct.includes(local) && direct.includes(remote) ? "p2p" : null;
    return {route, rttMs};
  }

  class Session {
    constructor(options) {
      Object.assign(this, options);
      this.video = this.protocol === VIDEO;
      this.ready = false;
      this.closed = false;
      this.started = false;
      this.answerReceived = false;
      this.answerVerified = false;
      this.lastFrameId = -1;
      this.seq = 0;
      this.receivedBytes = 0;
      this.sentBytes = 0;
      this.signals = Promise.resolve();
      this.devicePin = normalizeFingerprint(options.devicePin);
    }

    ensureLive() {
      if (this.closed) throw new Error("Canale end-to-end chiuso.");
      if (this.leaseDeadline && Date.now() >= this.leaseDeadline) {
        this.close("Autorizzazione della sessione scaduta. Riapri la sessione.", "e2ee_authorization_expired");
        throw new Error("Autorizzazione della sessione scaduta.");
      }
    }

    // Observe the existing negotiation. Diagnostics never send probes or change ICE policy.
    report(event, value) {
      try { this.onDiagnostic?.(event, value); }
      catch { /* Observability must not affect authentication or transport. */ }
    }

    observeTransport() {
      if (!this.onDiagnostic || !this.pc.addEventListener) return;
      const {pc, channel} = this;
      let dtls;
      const snapshot = () => {
        if (this.closed) return;
        // Applying a BUNDLE answer can move SCTP onto the video transport.
        const current = pc.sctp?.transport;
        if (dtls !== current) {
          dtls?.removeEventListener?.("statechange", snapshot);
          dtls = current;
          dtls?.addEventListener?.("statechange", snapshot);
        }
        this.report("network", {
          gathering: pc.iceGatheringState, signaling: pc.signalingState, ice: pc.iceConnectionState,
          connection: pc.connectionState, dtls: dtls?.state, channel: channel.readyState,
        });
      };
      for (const name of ["icegatheringstatechange", "iceconnectionstatechange", "signalingstatechange", "connectionstatechange"]) {
        pc.addEventListener(name, snapshot);
      }
      pc.addEventListener("icecandidate", ({candidate}) => {
        if (!this.closed && candidate?.type) this.report("candidate", candidate.type);
      });
      pc.addEventListener("icecandidateerror", event => {
        if (this.closed) return;
        // Never forward the URL, host, IP, candidate text or free-form browser error.
        const url = (event.url || "").toLowerCase();
        const service = /^stuns?:/.test(url) ? "STUN" : url.startsWith("turns:") ? "TURN TLS"
          : url.startsWith("turn:") ? (url.includes("transport=tcp") ? "TURN TCP" : "TURN UDP") : "ICE";
        const detail = /host lookup|resolve|dns/i.test(event.errorText) ? "lookup"
          : /failed to establish connection/i.test(event.errorText) ? "connect" : "";
        this.report("iceError", {service, code: event.errorCode, detail});
      });
      channel.addEventListener?.("open", snapshot);
      this.snapshot = snapshot;
      snapshot();
    }

    acknowledgeLease(leaseSeconds) {
      if (leaseSeconds !== 15) {this.close("Durata dell’autorizzazione non valida."); return;}
      try {this.ensureLive();} catch (_) {return;}
      this.leaseDeadline = Date.now() + leaseSeconds * 1000;
      clearTimeout(this.leaseTimer);
      this.leaseTimer = setTimeout(() => this.close("Autorizzazione della sessione scaduta. Riapri la sessione.", "e2ee_authorization_expired"), leaseSeconds * 1000);
    }

    async start() {
      if (this.started) throw new Error("Negoziazione end-to-end già avviata.");
      this.started = true;
      try {
        requireCrypto();
        if (typeof globalThis.RTCPeerConnection !== "function" || (!this.video && this.protocol !== "rp-e2ee-v1") ||
            !["all", "relay"].includes(this.iceTransportPolicy) || !Array.isArray(this.iceServers)) {
          throw new Error("Questo browser o la configurazione non supporta il canale end-to-end.");
        }
        this.acknowledgeLease(this.leaseSeconds);
        this.ensureLive();
        this.handshakeTimer = setTimeout(() => this.close("Autorizzazione o negoziazione end-to-end scaduta.", "e2ee_handshake_timeout"), 120000);
        this.heartbeatTimer = setInterval(() => {
          try {
            this.ensureLive();
            if (!this.onControl({type: "heartbeat", sessionId: this.sessionId})) throw new Error("Connessione al servizio interrotta.");
          } catch (error) {this.close(error.message, "ws_closed");}
        }, 5000);
        this.pc = new RTCPeerConnection({iceServers: this.iceServers, iceTransportPolicy: this.iceTransportPolicy});
        this.pc.ondatachannel = () => this.close("Canale dati inatteso.");
        this.pc.ontrack = ({track}) => {
          if (this.closed || !this.video || track.kind !== "video" || this.videoTrack) {
            track.stop();
            this.close("Traccia multimediale inattesa.");
            return;
          }
          this.videoTrack = track;
          track.onended = () => this.close("Condivisione Live HD interrotta.");
          this.markReady();
        };
        if (this.video) {
          const transceiver = this.pc.addTransceiver("video", {direction: "recvonly"});
          const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.("video")?.codecs || [];
          const preferred = ["video/H264", "video/VP8"].flatMap(type =>
            codecs.filter(codec => codec.mimeType.toLowerCase() === type.toLowerCase()));
          if (preferred.length && transceiver.setCodecPreferences) {
            transceiver.setCodecPreferences([...preferred, ...codecs.filter(codec => /\/(rtx|red|ulpfec|flexfec-03)$/i.test(codec.mimeType))]);
          }
        }
        this.channel = this.pc.createDataChannel(this.protocol, {ordered: true});
        try { this.observeTransport(); } catch { /* Optional browser telemetry. */ }
        this.pc.onconnectionstatechange = () => {
          if (["failed", "closed", "disconnected"].includes(this.pc.connectionState)) this.close("Canale end-to-end interrotto.", "transport_failed");
        };
        this.channel.binaryType = "arraybuffer";
        this.channel.onopen = () => this.markReady();
        this.channel.onclose = () => this.close("Canale end-to-end chiuso.", "channel_closed");
        this.channel.onerror = () => this.close("Errore del canale end-to-end.", "channel_error");
        this.channel.onmessage = event => {
          try {
            this.ensureLive();
            if (this.video || !this.ready || !(event.data instanceof ArrayBuffer)) throw new Error("Dati ricevuti fuori dal canale verificato.");
            this.receivedBytes += event.data.byteLength;
            this.receiveChunk(event.data);
          } catch (error) {this.close(error.message);}
        };
        await this.pc.setLocalDescription(await this.pc.createOffer());
        this.ensureLive();
        this.report("local");
        await this.gatherCandidates();
        this.ensureLive();
        this.report("gathered");
        const sdp = sdpText(this.pc.localDescription?.sdp, this.video);
        this.nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
        this.offerHash = await sha256(sdp);
        const message = {type: "e2ee_signal", sessionId: this.sessionId, deviceId: this.deviceId,
          kind: "offer", publicKey: this.identity.publicKeySpki, browserKeyId: this.identity.browserId,
          nonce: this.nonce, offerHash: this.offerHash, sdp};
        message.signature = await sign(this.identity, await transcript(message, this.video));
        this.ensureLive();
        this.offerSent = true;
        if (!this.onSignal(message)) throw Object.assign(new Error("Impossibile inviare la richiesta end-to-end."), {diagnosticCode: "ws_closed"});
        this.report("sent");
      } catch (error) {this.close(error.message, error.diagnosticCode); throw error;}
    }

    gatherCandidates() {
      if (this.pc.iceGatheringState === "complete") return Promise.resolve();
      return new Promise((resolve, reject) => {
        const finished = error => {
          clearTimeout(this.iceTimer);
          this.pc.removeEventListener("icegatheringstatechange", changed);
          this.iceReject = null;
          if (error) reject(error); else resolve();
        };
        const changed = () => {if (this.pc.iceGatheringState === "complete") finished();};
        this.iceReject = () => finished(new Error("Negoziazione end-to-end annullata."));
        this.pc.addEventListener("icegatheringstatechange", changed);
        this.iceTimer = setTimeout(() => finished(Object.assign(new Error("Ricerca del percorso di rete scaduta."), {diagnosticCode: "ice_timeout"})), 30000);
        changed();
      });
    }

    acceptSignal(message) {
      this.signals = this.signals.then(async () => {
        this.ensureLive();
        if (!this.offerSent || this.answerReceived || message.type !== "e2ee_signal" || message.kind !== "answer" ||
            message.sessionId !== this.sessionId || message.deviceId !== this.deviceId ||
            message.browserKeyId !== this.identity.browserId || message.nonce !== this.nonce || message.offerHash !== this.offerHash) {
          throw new Error("Risposta end-to-end inattesa o ripetuta.");
        }
        this.answerReceived = true;
        this.report("answer");
        if (await fingerprint(message.publicKey) !== this.devicePin ||
            !await verify(message.publicKey, await transcript(message, this.video), message.signature)) {
          throw Object.assign(new Error("L’identità del telefono non corrisponde all’impronta verificata o la firma non è valida."), {diagnosticCode: "identity_mismatch"});
        }
        this.ensureLive();
        this.report("verified");
        await this.pc.setRemoteDescription({type: "answer", sdp: message.sdp});
        this.ensureLive();
        this.answerVerified = true;
        this.report("applied");
        try { this.snapshot?.(); } catch { /* Optional browser telemetry. */ }
        this.markReady();
        return true;
      }).catch(error => {this.close(error.message, error.diagnosticCode); return false;});
      return this.signals;
    }

    markReady() {
      if (this.closed || this.ready || !this.answerVerified || this.channel?.readyState !== "open") return;
      if (this.video && !this.videoTrack) return;
      try {
        this.ensureLive();
        if (!this.onControl({type: "e2ee_ready", sessionId: this.sessionId})) throw new Error("Autorizzazione del servizio interrotta.");
        this.ready = true;
        this.report("ready");
        clearTimeout(this.handshakeTimer);
        if (this.video) this.onVideo?.(new MediaStream([this.videoTrack]));
        this.onReady?.();
      } catch (error) {this.close(error.message);}
    }

    async connectionPath() {
      if (!this.ready || this.closed) return null;
      const path = await selectedPath(this.pc, this.video ? this : null);
      return this.ready && !this.closed ? path : null;
    }

    #sendChannelMessage(message) {
      if (this.channel.bufferedAmount > 256 * 1024 || this.seq >= Number.MAX_SAFE_INTEGER) throw new Error("Canale di controllo congestionato. Riapri la sessione.");
      const payload = JSON.stringify({...message, seq: this.seq + 1});
      const bytes = new TextEncoder().encode(payload).length;
      if (bytes > 64 * 1024) throw new Error("Comando troppo grande.");
      this.channel.send(payload);
      this.sentBytes += bytes;
      this.seq++;
    }

    sendInput(message) {
      try {
        this.ensureLive();
        if (!this.ready || this.channel?.readyState !== "open" || message.sessionId !== this.sessionId ||
            !["input_tap", "input_swipe", "input_text", "input_global_action"].includes(message.type)) return false;
        this.#sendChannelMessage(message);
        return true;
      } catch (error) {this.close(error.message); return false;}
    }

    receiveChunk(buffer) {
      this.ensureLive();
      if (!this.ready || buffer.byteLength < 17 || buffer.byteLength > 16384) throw new Error("Frammento dello schermo non valido.");
      const bytes = new Uint8Array(buffer), view = new DataView(buffer);
      if (bytes[0] !== 82 || bytes[1] !== 80 || bytes[2] !== 70 || bytes[3] !== 49) throw new Error("Formato dello schermo non supportato.");
      const frameId = view.getUint32(4, true), total = view.getUint32(8, true), offset = view.getUint32(12, true);
      const payload = bytes.subarray(16);
      if (total < 5 || total > 8 * 1024 * 1024 || frameId < 1 || frameId <= this.lastFrameId || offset + payload.length > total) throw new Error("Dimensioni o sequenza dello schermo non valide.");
      if (!this.frame) {
        if (offset !== 0) throw new Error("Frammento iniziale dello schermo mancante.");
        this.frame = {frameId, total, received: 0, bytes: new Uint8Array(total)};
      }
      const frame = this.frame;
      if (frame.frameId !== frameId || frame.total !== total || frame.received !== offset) throw new Error("Frammenti dello schermo incoerenti o ripetuti.");
      frame.bytes.set(payload, offset);
      frame.received += payload.length;
      if (frame.received !== frame.total) return;
      const packet = frame.bytes.buffer;
      const headerLength = new DataView(packet).getUint32(0, true);
      if (!headerLength || headerLength > 16384 || 4 + headerLength >= packet.byteLength) throw new Error("Intestazione dello schermo non valida.");
      const header = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(new Uint8Array(packet, 4, headerLength)));
      if (header.type !== "screen_frame" || header.sessionId !== this.sessionId || header.frameId !== frameId || header.format !== "jpeg" ||
          ![header.width, header.height].every(value => Number.isInteger(value) && value >= 1 && value <= 16384)) {
        throw new Error("Contesto o dimensioni dello schermo non validi.");
      }
      this.frame = null;
      this.lastFrameId = frameId;
      this.onFrame?.(packet);
      if (this.ready && !this.closed) {
        this.#sendChannelMessage({type: "frame_ack", sessionId: this.sessionId, frameId});
      }
    }

    close(reason, diagnosticCode) {
      if (this.closed) return;
      this.closed = true;
      this.ready = false;
      clearInterval(this.heartbeatTimer);
      clearTimeout(this.leaseTimer);
      clearTimeout(this.handshakeTimer);
      clearTimeout(this.iceTimer);
      this.iceReject?.();
      if (this.frame) this.frame.bytes.fill(0);
      this.frame = null;
      this.channel?.close();
      this.videoTrack?.stop();
      this.pc?.close();
      if (reason) this.onClose?.(reason, diagnosticCode);
    }
  }

  return {VERSION, encode, decode, fingerprint, normalizeFingerprint, importPublicKey, sign, verify,
    formatFingerprint, createIdentity, identity, getPin, pinDevice, forgetPin, sha256, transcript, Session};
})();
