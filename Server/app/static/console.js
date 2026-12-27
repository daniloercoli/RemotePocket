const AUTH_STORAGE_KEY = "mydesk.auth";
function savedTokens() {
  try {
    const record = localStorage.getItem(AUTH_STORAGE_KEY);
    if (record) return JSON.parse(record);
  } catch { return {}; }
  return {access_token: localStorage.getItem("mydesk.ownerToken") || "",
    refresh_token: localStorage.getItem("mydesk.refreshToken") || ""};
}
function loginSession(tokens) {
  if (tokens.session_id) return tokens.session_id;
  try { return JSON.parse(atob(tokens.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sid || ""; }
  catch { return ""; }
}
function initialAuthentication() {
  const tokens = savedTokens();
  return {token: tokens.access_token || "", refreshToken: tokens.refresh_token || "", loginSessionId: loginSession(tokens)};
}
const state = {
  ...initialAuthentication(),
  ws: null,
  sessions: new Map(),
  activeSessionId: "",
  sessionId: "",
  devices: [],
  deviceSearch: "",
  deletedDeviceIds: new Set(),
  pendingWakes: new Set(),
  authEpoch: 0,
  authContextEpoch: 0,
  challenge: "",
  wsAuthRetried: false,
  pendingDevices: new Set(),
  pendingDeviceAuth: new Map(),
  reconnectDelay: 1000,
  reconnectTimer: null,
  refreshPromise: null,
  devicesLoading: false,
  deviceId: "",
  frameWidth: 0,
  frameHeight: 0,
  lastFrameUrl: null,
  screenGesture: null,
};

const $ = (id) => document.getElementById(id);
function updateUI(action, data) { globalThis.RemotePocketUI?.[action]?.(data); }

function log(message) {
  $("log").textContent = `${new Date().toLocaleTimeString()}  ${message}`;
  updateUI("notify", message);
}

function saveTokens(data, persist = true) {
  state.token = data.access_token;
  state.refreshToken = data.refresh_token || "";
  state.loginSessionId = loginSession(data);
  if (!persist) return;
  localStorage.setItem("mydesk.ownerToken", state.token);
  localStorage.setItem("mydesk.refreshToken", state.refreshToken);
  // Publish both tokens atomically; legacy keys are retained for existing installations.
  localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({...data, session_id: state.loginSessionId}));
}

async function refreshAuth() {
  if (!state.refreshToken) throw Object.assign(new Error("Accedi nuovamente."), {status: 401});
  if (!state.refreshPromise) {
    const epoch = state.authEpoch;
    const original = {refresh_token: state.refreshToken, session_id: state.loginSessionId};
    const denied = message => Object.assign(new Error(message), {status: 401});
    const rotate = async () => {
      if (epoch !== state.authEpoch) throw new Error("Autenticazione sostituita.");
      const saved = savedTokens();
      if (saved.refresh_token !== original.refresh_token) {
        if (original.session_id && loginSession(saved) === original.session_id && !saved.refresh_pending) {
          saveTokens(saved, false);
          return;
        }
        syncStoredAuthentication();
        throw denied("Sessione modificata in un'altra scheda. Accedi nuovamente.");
      }
      if (saved.refresh_pending) throw denied("Rinnovo non confermato. Accedi nuovamente.");
      // A crash or lost response must never cause another tab to replay this token.
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({...saved, refresh_pending: true}));
      let data;
      try { data = await postJson("/api/auth/refresh", {refresh_token: saved.refresh_token}, false); }
      catch (error) {
        // These responses precede token consumption (rate-limit dependency).
        if ([429, 503].includes(error.status)) {
          if (savedTokens().refresh_token === saved.refresh_token) localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(saved));
          throw error;
        }
        syncStoredAuthentication();
        throw denied("Rinnovo non confermato. Accedi nuovamente.");
      }
      if (epoch !== state.authEpoch || savedTokens().refresh_token !== saved.refresh_token) {
        if (epoch === state.authEpoch) syncStoredAuthentication();
        await discardTokens(data);
        throw new Error("Autenticazione sostituita.");
      }
      saveTokens(data);
    };
    const pending = (globalThis.navigator?.locks
      ? navigator.locks.request("mydesk-refresh", rotate)
      : Promise.reject(denied("Rinnovo automatico non disponibile. Usa HTTPS o accedi nuovamente.")))
      .finally(() => { if (state.refreshPromise === pending) state.refreshPromise = null; });
    state.refreshPromise = pending;
  }
  return state.refreshPromise;
}

async function requestJson(url, method = "GET", body, authenticated = true, accessToken) {
  const epoch = state.authEpoch;
  if (authenticated && accessToken === undefined && state.refreshPromise) {
    await state.refreshPromise;
    if (epoch !== state.authEpoch) throw new Error("Autenticazione sostituita.");
  }
  const response = await fetch(url, {
    method,
    ...(url === "/api/auth/refresh" && globalThis.AbortSignal?.timeout ? {signal: AbortSignal.timeout(15000)} : {}),
    headers: {"Content-Type": "application/json", ...(authenticated ? {Authorization: `Bearer ${accessToken ?? state.token}`} : {})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  let data;
  try { data = await response.json(); }
  catch {
    if (response.status !== 429) throw new Error("Il servizio non risponde correttamente. Riprova tra poco.");
    data = {};
  }
  if (!response.ok) {
    const error = new Error(typeof data.detail === "string" ? data.detail : "Richiesta non valida");
    error.status = response.status;
    error.code = data.code;
    if (response.status === 429) error.retryAfter = Number(response.headers?.get?.("Retry-After"));
    throw error;
  }
  return data;
}

async function postJson(url, body, authenticated = true) {
  // Mutations are never replayed automatically after an uncertain result.
  return requestJson(url, "POST", body, authenticated);
}

async function getJson(url) {
  const token = state.token;
  const epoch = state.authEpoch;
  try { return await requestJson(url); }
  catch (error) {
    if (error.status !== 401 || epoch !== state.authEpoch) throw error;
    if (state.token === token) await refreshAuth();
    if (epoch !== state.authEpoch) throw new Error("Autenticazione sostituita.");
    return requestJson(url);
  }
}

function clearCredentials(message = "Accedi nuovamente.", {automatic = false, preserveStored = false} = {}) {
  globalThis.RemotePocketDiagnostics?.clear();
  state.authEpoch += 1;
  // Automatic expiry invalidates session requests, but can precede the HTTP
  // response carrying newly generated MFA recovery codes for this account.
  if (!automatic) state.authContextEpoch += 1;
  state.token = "";
  state.refreshToken = "";
  state.loginSessionId = "";
  state.refreshPromise = null;
  state.challenge = "";
  state.wsAuthRetried = false;
  if (!preserveStored) {
    localStorage.removeItem("mydesk.ownerToken");
    localStorage.removeItem("mydesk.refreshToken");
    localStorage.removeItem(AUTH_STORAGE_KEY);
  }
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  const ws = state.ws;
  state.ws = null;
  if (ws) ws.close();
  clearSession(message);
  state.devices = [];
  state.deletedDeviceIds.clear();
  state.pendingWakes.clear();
  state.devicesLoading = false;
  $("devices").textContent = "";
  $("pairingCode").textContent = "Nessun codice generato.";
  $("connectionBadge").textContent = "non connesso";
  $("connectionBadge").className = "status";
  resetDeviceFilters();
  for (const id of ["username", "password", "email", "loginCode", "textInput"]) $(id).value = "";
  $("mfaLogin").hidden = true;
  if (typeof clearAccountState === "function") clearAccountState({preserveRecovery: automatic});
  updateUI("signedOut", {message, automatic});
}

function syncStoredAuthentication() {
  if (!state.token) return;
  const saved = savedTokens();
  if (saved.refresh_token === state.refreshToken ||
      (state.loginSessionId && loginSession(saved) === state.loginSessionId)) {
    if (saved.access_token && !saved.refresh_pending) saveTokens(saved, false);
    return;
  }
  clearCredentials("Sessione modificata in un'altra scheda. Accedi nuovamente.",
    {automatic: true, preserveStored: true});
}
globalThis.addEventListener?.("storage", event => {
  if (event.key === AUTH_STORAGE_KEY || event.key === null) syncStoredAuthentication();
});

async function revokeTokens(tokens) {
  if (!tokens.access_token || !tokens.refresh_token) return;
  const revoke = data => requestJson("/api/auth/logout", "POST", {refresh_token: data.refresh_token}, true, data.access_token);
  try {
    try { await revoke(tokens); }
    catch (error) {
      if (error.status !== 401) throw error;
      // Refresh only the captured session, without installing it in the console.
      const renewed = await postJson("/api/auth/refresh", {refresh_token: tokens.refresh_token}, false);
      await revoke(renewed);
    }
  } catch (error) { if (error.status !== 401) throw error; }
}

async function discardTokens(data) {
  try { await revokeTokens(data); }
  catch { console.error("Revoca della sessione obsoleta non confermata."); }
}

async function acceptAuthentication(data, epoch, passwordOffer = null) {
  if (epoch !== state.authEpoch) { await discardTokens(data); return false; }
  if (data.mfa_required) {
    state.challenge = data.challenge_token;
    passwordOffer?.waitForFactor(state.challenge);
    $("mfaLogin").hidden = false;
    $("loginCode").focus();
    $("password").value = "";
    updateUI("challenge");
    return false;
  }
  const offer = passwordOffer || (state.challenge && globalThis.RemotePocketPasswords?.resume(state.challenge));
  clearCredentials();
  saveTokens(data);
  updateUI("authenticated");
  if (state.token && offer) offer.save();
  const acceptedEpoch = state.authEpoch;
  connectConsoleWs();
  await refreshDevices();
  if (acceptedEpoch !== state.authEpoch) return false;
  log("Owner autenticato.");
  return true;
}

function verificationPending(email = "") {
  $("authStatus").textContent = "Conferma l’indirizzo email prima di accedere.";
  updateUI("verificationPending", {email});
  return false;
}

async function registerAccount(credentials) {
  clearCredentials();
  const epoch = state.authEpoch;
  const result = await postJson("/api/auth/register", credentials, false);
  if (epoch !== state.authEpoch) return false;
  if (result.verification_required) return verificationPending(credentials.email);
  return login("/api/auth/login", credentials);
}

async function login(endpoint, credentials, passwordOffer = null) {
  credentials ??= {username: $("username").value, password: $("password").value,
    ...(endpoint.endsWith("bootstrap") && $("email").value ? {email: $("email").value} : {})};
  clearCredentials();
  const epoch = state.authEpoch;
  try {
    const data = await postJson(endpoint, credentials, false);
    if (data.verification_required) {
      return epoch === state.authEpoch && verificationPending(credentials.email);
    }
    return await acceptAuthentication(data, epoch, passwordOffer);
  } catch (error) {
    if (epoch === state.authEpoch && error.code === "email_verification_required") {
      return verificationPending(credentials.username.includes("@") ? credentials.username : "");
    }
    if (epoch === state.authEpoch) $("authStatus").textContent = error.message;
    throw error;
  }
}

async function logout() {
  const tokens = {access_token: state.token, refresh_token: state.refreshToken};
  clearCredentials("Logout completato.");
  try { await revokeTokens(tokens); }
  catch (error) { throw new Error(`Credenziali locali rimosse; revoca sul server non confermata: ${error.message}`); }
}

function connectConsoleWs() {
  if (!state.token) return;
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  if (state.ws) state.ws.close();
  clearSession("Connessione console in corso.");
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${protocol}://${location.host}/console/ws`, ["mydesk", `bearer.${state.token}`]);
  const reconnectDelayOnConnect = state.reconnectDelay;
  let opened = false;
  ws.binaryType = "arraybuffer";
  state.ws = ws;

  const retryLater = () => {
    if (state.ws !== ws || !state.token) return;
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(() => {
      if (state.ws !== ws || !state.token) return;
      state.reconnectTimer = null;
      connectConsoleWs();
    }, state.reconnectDelay);
    state.reconnectDelay = Math.min(30000, state.reconnectDelay * 2);
  };

  ws.onopen = () => {
    if (state.ws !== ws) return;
    opened = true;
    state.wsAuthRetried = false;
    state.reconnectDelay = 1000;
    $("connectionBadge").textContent = "console connessa";
    $("connectionBadge").className = "status online";
    console.info("Console WebSocket connected");
    ws.send(JSON.stringify({ type: "device_list_request", watch: true }));
  };

  ws.onclose = (event = {}) => {
    if (state.ws !== ws) return;
    clearSession("Connessione console chiusa.");
    $("connectionBadge").textContent = "non connesso";
    $("connectionBadge").className = "status";
    console.info("Console WebSocket disconnected");
    if (!state.token) return;
    if ([4429, 1013].includes(event.code)) {
      state.reconnectDelay = Math.max(5000, reconnectDelayOnConnect);
      log("Limite di connessione o servizio temporaneamente non disponibile. Riprovo tra poco.");
      retryLater();
      return;
    }
    const authDenied = [4001, 4003, 4401, 4403, 1008].includes(event.code);
    // Browsers also report transient upgrade failures as 1006. Try refreshing
    // once, but keep reconnecting with backoff if credentials were renewed.
    if (authDenied || (!opened && !state.wsAuthRetried && state.refreshToken)) {
      if (state.wsAuthRetried || !state.refreshToken) {
        clearCredentials("Accedi nuovamente.", {automatic: true});
        return;
      }
      state.wsAuthRetried = true;
      refreshAuth().then(() => { if (state.ws === ws) connectConsoleWs(); })
        .catch(error => {
          if (state.ws !== ws) return;
          if (error.status === 401 || error.status === 403) {
            clearCredentials("Accedi nuovamente.", {automatic: true});
            return;
          }
          // A rejected, unconsumed refresh can be retried after backoff.
          state.wsAuthRetried = false;
          retryLater();
        });
    } else {
      retryLater();
    }
  };

  ws.onmessage = (event) => {
    if (state.ws !== ws) return;
    if (event.data instanceof ArrayBuffer) {
      ws.close(4400, "e2ee_required");
      clearSession("Contenuto non protetto ricevuto dal servizio. Sessioni chiuse.");
    } else {
      return handleWsMessage(JSON.parse(event.data));
    }
  };
}

const verificationNotice = "Verifica end-to-end in corso. Se richiesto, confronta l’impronta del browser e approva nell’app Android.";

function clearVerificationNotice(session) {
  const card = Array.from($("devices").children || []).find(node => node.dataset.id === session.deviceId);
  const notice = card?.querySelector("[data-error]");
  if (notice?.textContent === verificationNotice) notice.textContent = "";
}

function handleWsMessage(message) {
  if (message.type === "device_list") {
    renderDevices(message.devices);
  } else if (message.type === "device_deleted") {
    if (typeof message.deviceId === "string") removeDevice(message.deviceId);
  } else if (message.type === "device_changed") {
    const device = message.device;
    if (!device || typeof device.id !== "string") return;
    const devices = new Map(state.devices.map(item => [item.id, item]));
    devices.set(device.id, device);
    renderDevices([...devices.values()]);
  } else if (message.type === "session_challenge") {
    return answerDeviceChallenge(message);
  } else if (message.type === "session_started") {
    if (state.deletedDeviceIds.has(message.deviceId)) return;
    const pending = state.pendingDeviceAuth.get(message.deviceId);
    if (!pending || pending.ws !== state.ws || !pending.serverProof || pending.serverProof !== message.serverProof ||
        (message.protocol === "rp-e2ee-v2") !== !!pending.video) {
      pending?.report?.("end", "server_proof");
      state.ws?.close();
      clearSession("Verifica del server fallita. Riconnetti la console.");
      return;
    }
    forgetDeviceAuth(message.deviceId);
    if (!state.sessions.has(message.sessionId)) {
      state.sessions.set(message.sessionId, {sessionId: message.sessionId, deviceId: message.deviceId,
        video: pending.video, frameWidth: 0, frameHeight: 0, frameId: -1, lastFrameUrl: null, closing: false});
    }
    const session = state.sessions.get(message.sessionId);
    session.report = pending.report;
    session.report?.("authorized");
    selectSession(message.sessionId);
    updateUI("sessionOpened");
    const card = Array.from($("devices").children || []).find(node => node.dataset.id === message.deviceId);
    if (card) card.querySelector("[data-error]").textContent = verificationNotice;
    return beginSessionE2ee(session, message, pending);
  } else if (message.type === "e2ee_signal") {
    return state.sessions.get(message.sessionId)?.e2ee?.acceptSignal(message);
  } else if (message.type === "e2ee_ready") {
    const session = state.sessions.get(message.sessionId);
    session?.report?.("confirmed");
    if (session?.video) {
      session.projectionReady = true;
      if (session.sessionId === state.activeSessionId) showSession();
    }
  } else if (message.type === "heartbeat_ack") {
    const session = state.sessions.get(message.sessionId);
    session?.e2ee?.acknowledgeLease(message.leaseSeconds);
    if (message.leaseSeconds === 15) session?.report?.("renewed");
  } else if (message.type === "session_end") {
    const ended = state.sessions.get(message.sessionId);
    closeSession(message.sessionId, message.reason);
    const reasons = {
      projection_denied: "Condivisione rifiutata sul telefono. Sessione Live HD chiusa.",
      projection_stopped: "Condivisione interrotta sul telefono.",
      projection_failed: "Impossibile avviare Live HD. Controlla il telefono e riprova.",
      device_deleted: "Sessione chiusa per eliminazione del dispositivo.",
      console_trust_revoked: "Accesso revocato sul telefono. Alla prossima sessione dovrai approvare di nuovo il browser.",
      console_not_approved: "Browser non approvato. Riapri la sessione con l’app Android in primo piano.",
    };
    const reason = Object.hasOwn(reasons, message.reason) ? reasons[message.reason] : null;
    if (ended?.video && reason) {
      const card = Array.from($("devices").children || []).find(node => node.dataset.id === ended.deviceId);
      if (card) card.querySelector("[data-error]").textContent = reason;
    }
    log(reason || `Sessione chiusa: ${message.reason}`);
  } else if (message.type === "session_error" || message.type === "error_event") {
    if (!message.sessionId) state.pendingDeviceAuth.get(message.deviceId)?.report?.("end", message.code);
    forgetDeviceAuth(message.deviceId);
    if (message.sessionId) closeSession(message.sessionId, message.code);
    const errorText = message.message || message.code || "Errore sessione";
    const card = Array.from($("devices").children || []).find(node => node.dataset.id === message.deviceId);
    if (card) {
      card.querySelector("[data-error]").textContent = errorText;
      updateStartButton(card, state.devices.find(device => device.id === message.deviceId));
    }
    log(errorText);
  }
}

async function beginSessionE2ee(session, settings, pending) {
  const epoch = state.authEpoch, ws = state.ws;
  const current = () => state.authEpoch === epoch && state.ws === ws && state.sessions.get(session.sessionId) === session;
  const failed = (message, diagnosticCode) => {
    if (!current()) return;
    sendWs({type: "session_end", sessionId: session.sessionId, reason: "e2ee_failed"});
    closeSession(session.sessionId, diagnosticCode);
    const card = Array.from($("devices").children || []).find(node => node.dataset.id === session.deviceId);
    if (card) card.querySelector("[data-error]").textContent = message;
    log(message);
  };
  try {
    if (!pending.e2eeIdentity || !pending.devicePin) throw new Error("Verifica l’impronta Android e autorizza nuovamente questo browser.");
    session.e2ee = new RemotePocketE2EE.Session({sessionId: session.sessionId, deviceId: session.deviceId,
      onDiagnostic: session.report,
      identity: pending.e2eeIdentity, devicePin: pending.devicePin, protocol: settings.protocol,
      iceServers: settings.iceServers, iceTransportPolicy: settings.iceTransportPolicy, leaseSeconds: settings.leaseSeconds,
      onSignal: message => current() && sendWs(message), onControl: message => current() && sendWs(message),
      onFrame: packet => {if (current()) handleBinaryMessage(packet, session.sessionId);},
      onVideo: stream => {if (current()) session.stream = stream;},
      onReady: () => {
        if (!current()) return;
        clearVerificationNotice(session);
        showSession();
        updateUI("sessionsChanged");
        log("Sessione end-to-end verificata e pronta.");
        globalThis.RemotePocketDevicePasswords?.verified(pending, session);
      },
      onClose: failed});
    updateUI("sessionsChanged");
    await session.e2ee.start();
  } catch (error) {failed(error.message);}
}

function handleBinaryMessage(buffer, authenticatedSessionId) {
  // Screenshots are accepted only from the authenticated native DTLS channel.
  if (!authenticatedSessionId) return;
  try {
    if (buffer.byteLength < 4) throw new Error("Missing frame header length");
    const view = new DataView(buffer);
    const headerLength = view.getUint32(0, true);
    if (!headerLength || headerLength > 16 * 1024 || 4 + headerLength >= buffer.byteLength) {
      throw new Error("Invalid frame header length or empty image");
    }
    const headerBytes = new Uint8Array(buffer, 4, headerLength);
    const headerText = new TextDecoder("utf-8", { fatal: true }).decode(headerBytes);
    const header = JSON.parse(headerText);
    if (!header || header.type !== "screen_frame" || header.format !== "jpeg" ||
        !Number.isInteger(header.width) || header.width <= 0 || header.width > 16384 ||
        !Number.isInteger(header.height) || header.height <= 0 || header.height > 16384 ||
        !Number.isInteger(header.frameId) || header.frameId < 0) {
      throw new Error("Invalid screen frame header");
    }
    const session = state.sessions.get(header.sessionId);
    if (!session || session.video || session.sessionId !== authenticatedSessionId || !session.e2ee?.ready ||
        session.closing || header.frameId <= session.frameId) return;

    session.frameWidth = header.width;
    session.frameHeight = header.height;
    session.frameId = header.frameId;
    session.displayState = header.displayState;
    const jpegData = new Uint8Array(buffer, 4 + headerLength);
    const url = URL.createObjectURL(new Blob([jpegData], {type: "image/jpeg"}));
    if (!session.lastFrameUrl) session.report?.("frame");
    if (session.lastFrameUrl) URL.revokeObjectURL(session.lastFrameUrl);
    session.lastFrameUrl = url;
    if (state.activeSessionId === session.sessionId) showSession();
  } catch (error) {
    console.error("Failed to parse binary message:", error);
  }
}

async function refreshDevices() {
  if (!state.token || state.devicesLoading) return;
  state.devicesLoading = true;
  const epoch = state.authEpoch;
  const before = new Map(state.devices.map(device => [device.id, device]));
  try {
    const data = await getJson("/api/devices");
    if (epoch !== state.authEpoch || !state.token) return;
    // Keep devices replaced by a WebSocket event while the HTTP list was in flight.
    const devices = new Map(data.devices.map(device => [device.id, device]));
    for (const device of state.devices) {
      if (before.get(device.id) !== device) devices.set(device.id, device);
    }
    renderDevices([...devices.values()]);
  }
  finally { if (epoch === state.authEpoch) state.devicesLoading = false; }
}

function e2eeAccountId() {
  try {
    const encoded = state.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const subject = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "="))).sub;
    if (typeof subject === "string" && subject) return subject;
  } catch (_) { /* A verified account token is required before local trust is used. */ }
  throw new Error("Accedi nuovamente per usare l’identità end-to-end del browser.");
}

function toggleBrowserSetup(card, open) {
  const button = card.querySelector("[data-authorize]");
  const panel = card.querySelector("[data-e2ee-panel]");
  button.setAttribute("aria-expanded", String(open));
  panel.hidden = !open;
  if (open && card.querySelector("[data-e2ee-phone]").hidden) {
    card.querySelector("[data-e2ee-pin]").focus();
  }
}

function readPhoneFingerprint(value) {
  // Plain text from messaging apps can retain invisible formatting marks.
  // Strip only known separators. Never extract a substring from a longer message.
  if (value.length > 4096) throw new Error("Testo troppo lungo. Incolla solo l’impronta del telefono.");
  const text = value.replace(/[\u00ad\u061c\u200b-\u200f\u202a-\u202c\u2060\u2066-\u2069]/g, "");
  return RemotePocketE2EE.normalizeFingerprint(text);
}

function previewPhoneFingerprint(card) {
  const input = card.querySelector("[data-e2ee-pin]");
  const status = card.querySelector("[data-e2ee-status]");
  input.removeAttribute("aria-invalid");
  status.textContent = "";
  if (!input.value) return;
  try {
    const pin = readPhoneFingerprint(input.value);
    // Display the exact value that will be saved, in four rows like the Android dialog.
    input.value = pin.match(/.{16}/g).map(row => row.match(/.{4}/g).join(" ")).join("\n");
    status.textContent = "64 di 64 caratteri. Confronta tutti i gruppi con il telefono prima di salvare.";
  } catch (error) {
    input.setAttribute("aria-invalid", "true");
    status.textContent = error.message;
  }
}

function showSavedFingerprint(card, pin) {
  card.querySelector("[data-e2ee-saved]").textContent = RemotePocketE2EE.formatFingerprint(pin);
  card.querySelector(".device-fingerprints").hidden = false;
  card.querySelector("[data-e2ee-phone]").hidden = false;
  card.querySelector("[data-authorize]").textContent = "Gestisci questo browser";
  card.querySelector("[data-e2ee-edit]").hidden = false;
  card.querySelector("[data-e2ee-editor]").hidden = true;
  card.querySelector("[data-e2ee-edit]").setAttribute("aria-expanded", "false");
  card.querySelector("[data-e2ee-intro]").textContent = "Per autorizzare il browser, apri una sessione e conferma sul telefono se richiesto. Gli altri browser resteranno autorizzati.";
  card.querySelector("[data-e2ee-input-label]").textContent = "Nuova impronta del telefono";
  card.querySelector("[data-e2ee-pin]").placeholder = "";
}

async function loadDeviceTrust(deviceId, card) {
  const epoch = state.authEpoch;
  try {
    if (typeof RemotePocketE2EE === "undefined") throw new Error("Protezione end-to-end non disponibile in questa console.");
    const ownerId = e2eeAccountId();
    const [identity, pin] = await Promise.all([
      RemotePocketE2EE.identity(ownerId), RemotePocketE2EE.getPin(ownerId, deviceId),
    ]);
    if (epoch !== state.authEpoch || !state.token) return;
    card.querySelector("[data-e2ee-browser]").textContent = RemotePocketE2EE.formatFingerprint(identity.browserId);
    if (pin && !card.querySelector("[data-e2ee-saved]").textContent) showSavedFingerprint(card, pin);
  } catch (error) {
    if (epoch === state.authEpoch) card.querySelector("[data-e2ee-status]").textContent = error.message;
  }
}

async function saveDeviceTrust(deviceId, card) {
  const epoch = state.authEpoch;
  const ownerId = e2eeAccountId();
  const input = card.querySelector("[data-e2ee-pin]");
  const value = input.value;
  const pin = readPhoneFingerprint(value);
  const previous = await RemotePocketE2EE.getPin(ownerId, deviceId);
  if (epoch !== state.authEpoch || !state.token) return;
  if (previous && previous !== pin) {
    const approved = globalThis.RemotePocketUI?.confirmAction
      ? await globalThis.RemotePocketUI.confirmAction("Sostituire l’identità del telefono?", "Verifica la nuova impronta direttamente nell’app Android. Le sessioni di questo dispositivo saranno chiuse.", "Sostituisci impronta")
      : confirm("Hai verificato la nuova impronta direttamente nell’app Android? Le sessioni saranno chiuse.");
    if (!approved || epoch !== state.authEpoch) return;
    for (const session of [...state.sessions.values()]) {
      if (session.deviceId === deviceId) {
        sendWs({type: "session_end", sessionId: session.sessionId, reason: "identity_changed"});
        closeSession(session.sessionId, "identity_changed");
      }
    }
  }
  if (state.deletedDeviceIds.has(deviceId)) return;
  await RemotePocketE2EE.pinDevice(ownerId, deviceId, pin);
  if (epoch !== state.authEpoch) return;
  showSavedFingerprint(card, pin);
  if (input.value === value) input.value = "";
  card.querySelector("[data-e2ee-status]").textContent = "Impronta salvata in questo browser.";
  if (!card.querySelector("[data-e2ee-panel]").hidden) {
    if (card.querySelector("[data-start]").disabled) card.querySelector("[data-e2ee-next]").focus();
    else card.querySelector("[data-password]").focus();
  }
}

function removeDevice(deviceId) {
  if (state.deletedDeviceIds.has(deviceId)) return;
  // Lists and presence updates already in flight must not restore a deleted card.
  state.deletedDeviceIds.add(deviceId);
  globalThis.RemotePocketDiagnostics?.forget(deviceId);
  forgetDeviceAuth(deviceId);
  state.pendingWakes.delete(deviceId);
  for (const session of [...state.sessions.values()]) {
    if (session.deviceId === deviceId) closeSession(session.sessionId);
  }
  renderDevices(state.devices);
  if (typeof RemotePocketE2EE !== "undefined" && RemotePocketE2EE.forgetPin) {
    const epoch = state.authEpoch;
    Promise.resolve().then(() => {
      if (epoch === state.authEpoch) return RemotePocketE2EE.forgetPin(e2eeAccountId(), deviceId);
    }).catch(() => {
      if (epoch === state.authEpoch) log("Impossibile rimuovere l’impronta locale del dispositivo eliminato.");
    });
  }
}

async function deleteDevice(deviceId, button) {
  const device = state.devices.find(item => item.id === deviceId);
  if (!device || button.disabled) return;
  const epoch = state.authEpoch;
  const title = `Eliminare «${device.name}»?`;
  const description = (device.revoked_at ? "" : "L’accesso verrà revocato e ogni sessione attiva verrà chiusa. ") +
    `Il dispositivo con ID ${device.id} scomparirà dall’elenco. L’app aggiornata rimuoverà l’associazione alla conferma del server. Lo storico e i tuoi file resteranno intatti. Per ricollegarlo dovrai associarlo di nuovo.`;
  button.disabled = true;
  try {
    const approved = globalThis.RemotePocketUI?.confirmAction
      ? await globalThis.RemotePocketUI.confirmAction(title, description, "Elimina dispositivo")
      : confirm(title + "\n" + description);
    if (!approved || epoch !== state.authEpoch || state.deletedDeviceIds.has(deviceId)) return;
    await requestJson(`/api/devices/${encodeURIComponent(deviceId)}`, "DELETE");
    if (epoch !== state.authEpoch) return;
    removeDevice(deviceId);
    log("Dispositivo eliminato.");
  } catch (error) {
    if (epoch !== state.authEpoch || state.deletedDeviceIds.has(deviceId)) return;
    const message = error.status === 429 ? "Troppe richieste. Riprova più tardi." : error.message;
    button.closest(".device-card").querySelector("[data-error]").textContent = message;
  } finally { button.disabled = false; }
}

function resetDeviceFilters() {
  state.deviceSearch = "";
  $("deviceSearch").value = "";
  $("deviceStatus").value = "";
}

function updateStartButton(card, device) {
  card.querySelector("[data-start]").disabled = device?.status !== "online" || state.pendingDevices.has(device.id) ||
    Array.from(state.sessions.values()).some(session => session.deviceId === device.id);
}

function renderDevices(devices) {
  devices = devices.filter(device => !state.deletedDeviceIds.has(device.id));
  state.devices = devices;
  const root = $("devices");
  const existing = new Map(Array.from(root.children || []).map(node => [node.dataset.id, node]));
  // A password manager may silently fill the search field with the account email.
  const field = $("deviceSearch");
  if (field.value !== state.deviceSearch) field.value = state.deviceSearch;
  const search = state.deviceSearch.trim().toLocaleLowerCase();
  const status = $("deviceStatus").value;
  const sorted = [...devices].sort((a, b) => $("deviceSort").value === "seen"
    ? (b.last_seen_at || "").localeCompare(a.last_seen_at || "") : a.name.localeCompare(b.name));
  let position = 0;
  for (const device of sorted) {
    let item = existing.get(device.id);
    if (!item) {
      item = document.createElement("div");
      item.className = "device-card";
      item.dataset.id = device.id;
      item.innerHTML = `<div class="device-heading"><span class="feature-icon"><svg class="icon" aria-hidden="true"><use href="#i-phone"/></svg></span><div><h3></h3><span class="status"></span></div></div>
        <p data-mode></p>
        <div class="browser-setup">
          <button type="button" data-authorize aria-expanded="false" aria-controls="browser-${escapeHtml(device.id)}">Autorizza questo browser</button>
          <div class="stack" id="browser-${escapeHtml(device.id)}" data-e2ee-panel hidden>
            <p data-e2ee-intro>Usa questo telefono anche da un altro browser. Non serve un nuovo codice e gli altri browser restano autorizzati.</p>
            <div class="device-fingerprints" hidden>
              <label data-e2ee-phone hidden>Impronta salvata del telefono<output class="mono" data-e2ee-saved></output></label>
              <label>Impronta di questo browser<output class="mono" data-e2ee-browser>Inizializzazione in corso…</output></label>
            </div>
            <button type="button" data-e2ee-edit aria-expanded="false" hidden>Modifica impronta del telefono</button>
            <div class="stack" data-e2ee-editor>
              <p><strong>Verifica il telefono</strong>Nell’app Android apri «Identità e console autorizzate» e tocca «Copia impronta». Incolla qui solo l’impronta. Gli spazi sono ammessi.</p>
              <label><span data-e2ee-input-label>Impronta del telefono</span><textarea data-e2ee-pin class="mono" rows="4" dir="ltr" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="pin-status-${escapeHtml(device.id)}" placeholder="Incolla i 64 caratteri"></textarea></label>
              <button type="button" data-e2ee-save="${escapeHtml(device.id)}">Salva l’impronta verificata</button>
            </div>
            <p data-e2ee-status id="pin-status-${escapeHtml(device.id)}" role="status"></p>
            <p data-e2ee-next tabindex="-1"><strong>Apri una sessione</strong><span data-e2ee-availability></span> Inserisci la password del dispositivo qui sotto e scegli «Apri sessione».</p>
            <p><strong>Approva su Android</strong>Tieni aperta l’app. Se compare «Verifica le impronte», confronta entrambe le impronte per intero e approva solo se coincidono.</p>
          </div>
        </div>
        <div class="device-actions"><label>Password dispositivo<input type="password" autocomplete="off" data-password="${escapeHtml(device.id)}" maxlength="200" placeholder="Password scelta nell’app Android" /></label>
        <button data-start="${escapeHtml(device.id)}">Apri sessione</button>
        <button data-wake="${escapeHtml(device.id)}">Attiva tramite SMS o Telegram</button></div>
        <div data-wake-panel hidden>
          <label>Messaggio da inviare al dispositivo<textarea data-wake-message readonly rows="3"></textarea></label>
          <p data-wake-expiry></p><button data-copy-wake="${escapeHtml(device.id)}">Copia messaggio</button>
          <p>Invia il testo tramite SMS o Telegram. Quando il dispositivo è online, apri la sessione con la sua password.</p>
          <p data-wake-status role="status"></p>
        </div>
        <button type="button" class="diagnostic-link" data-diagnostic aria-haspopup="dialog" hidden></button>
        <details data-device-settings><summary>Dettagli e impostazioni</summary>
          <div data-edit-device>
            <label>Nome del dispositivo<input data-name="${escapeHtml(device.id)}" maxlength="200" /></label>
            <div class="row"><button data-rename="${escapeHtml(device.id)}">Salva nome</button><button class="danger" data-revoke="${escapeHtml(device.id)}">Revoca dispositivo</button></div>
          </div>
          <pre></pre>
          <button type="button" class="danger" data-delete-device="${escapeHtml(device.id)}">Elimina dispositivo</button>
        </details><p data-error role="status"></p>`;
      item.querySelector("[data-name]").value = device.name;
      item.querySelector("[data-e2ee-pin]").oninput = () => previewPhoneFingerprint(item);
      if (!device.revoked_at) loadDeviceTrust(device.id, item);
    }
    item.querySelector("h3").textContent = device.name;
    item.querySelector(".status").textContent = ({online: "Online", offline: "Offline", in_session: "In sessione", revoked: "Revocato"})[device.status] || "Sconosciuto";
    item.querySelector(".status").className = "status " + (["online", "offline", "in_session", "revoked"].includes(device.status) ? device.status : "");
    updateStartButton(item, device);
    item.querySelector("[data-revoke]").disabled = !!device.revoked_at;
    item.querySelector("[data-rename]").disabled = !!device.revoked_at;
    item.querySelector("[data-e2ee-save]").disabled = !!device.revoked_at;
    item.querySelector("[data-mode]").textContent = device.connection_mode === "on_demand"
      ? "Attivazione su richiesta · la raggiungibilità è verificata solo al collegamento."
      : "Connessione continua";
    item.querySelector("[data-wake]").disabled = !device.wake_configured || !!device.revoked_at || state.pendingWakes.has(device.id);
    const wakePanel = item.querySelector("[data-wake-panel]");
    item.querySelector(".device-actions").hidden = !!device.revoked_at;
    item.querySelector(".browser-setup").hidden = !!device.revoked_at;
    item.querySelector("[data-e2ee-availability]").textContent = device.status === "in_session"
      ? "Prima chiudi la sessione già aperta su questo telefono."
      : device.status === "online" ? "Il telefono è online." : "Sul telefono tocca «Connetti» e attendi che sia online.";
    if (device.revoked_at) {
      const edit = item.querySelector("[data-edit-device]");
      if (!edit.hidden) item.querySelector("[data-device-settings]").open = true;
      edit.hidden = true;
      item.querySelector("[data-mode]").textContent = "Accesso revocato. Per riconnettere il telefono dovrai associarlo di nuovo.";
      item.querySelector("[data-password]").value = "";
      wakePanel.hidden = true;
      item.querySelector("[data-wake-message]").value = "";
    }
    if (!wakePanel.hidden) {
      const expired = Date.now() >= Number(wakePanel.dataset.expires);
      item.querySelector("[data-copy-wake]").disabled = expired;
      if (expired) item.querySelector("[data-wake-status]").textContent = "Messaggio scaduto: genera una nuova attivazione.";
      else if (device.status === "online" || device.status === "in_session")
        item.querySelector("[data-wake-status]").textContent = "Dispositivo collegato.";
    }
    const displayDate = value => value ? new Date(value).toLocaleString("it-IT") : "Mai collegato";
    item.querySelector("pre").textContent = `ID dispositivo: ${device.id}\nAssociato: ${displayDate(device.created_at)}\nUltima presenza: ${displayDate(device.last_seen_at)}`;
    if (usesLiveVideo(device)) item.querySelector("[data-mode]").textContent += " · Live HD con conferma sul telefono";
    if (!device.wake_configured && !device.revoked_at) item.querySelector("[data-mode]").textContent += " · Attivazione SMS/Telegram da configurare nell’app.";
    item.hidden = (!!status && status !== device.status) || !`${device.name} ${device.id}`.toLocaleLowerCase().includes(search);
    // Move existing nodes without replacing editable fields.
    if (root.children[position] !== item) root.insertBefore(item, root.children[position] || null);
    position += 1;
    existing.delete(device.id);
  }
  for (const node of existing.values()) node.remove();
  globalThis.RemotePocketDiagnostics?.sync();
  globalThis.RemotePocketDevicePasswords?.refresh();
  updateUI("devicesChanged");
}

async function generateWakeMessage(deviceId, card) {
  if (state.pendingWakes.has(deviceId)) return;
  const epoch = state.authEpoch;
  state.pendingWakes.add(deviceId);
  card.querySelector("[data-wake]").disabled = true;
  try {
    const result = await postJson(`/api/devices/${encodeURIComponent(deviceId)}/wake-message`, {});
    if (epoch !== state.authEpoch || !state.token || state.deletedDeviceIds.has(deviceId) ||
        state.devices.find(device => device.id === deviceId)?.revoked_at) return;
    const panel = card.querySelector("[data-wake-panel]");
    panel.dataset.expires = String(Date.parse(result.expires_at));
    panel.hidden = false;
    card.querySelector("[data-wake-message]").value = result.message;
    card.querySelector("[data-wake-expiry]").textContent = `Valido fino alle ${new Date(result.expires_at).toLocaleTimeString()}`;
    card.querySelector("[data-copy-wake]").disabled = Date.now() >= Number(panel.dataset.expires);
    card.querySelector("[data-wake-status]").textContent = "Pronto da copiare e inviare. In attesa del dispositivo.";
    card.querySelector("[data-error]").textContent = "";
  } catch (error) {
    if (epoch === state.authEpoch) card.querySelector("[data-error]").textContent = error.message;
  } finally {
    state.pendingWakes.delete(deviceId);
    if (epoch === state.authEpoch) renderDevices(state.devices);
  }
}

async function copyWakeMessage(card) {
  const panel = card.querySelector("[data-wake-panel]");
  const field = card.querySelector("[data-wake-message]");
  const status = card.querySelector("[data-wake-status]");
  if (!field.value || Date.now() >= Number(panel.dataset.expires)) {
    status.textContent = "Messaggio scaduto: genera una nuova attivazione.";
    return;
  }
  try {
    await navigator.clipboard.writeText(field.value);
    status.textContent = "Copiato. Invia il messaggio tramite SMS o Telegram.";
  } catch (_) {
    field.focus(); field.select();
    status.textContent = "Copia il testo selezionato e invialo tramite SMS o Telegram.";
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
  });
}

function sendWs(message) {
  const session = state.sessions.get(message.sessionId);
  if (message.type.startsWith("input_")) {
    if (!session || session.closing || session.sessionId !== state.activeSessionId || !session.e2ee?.ready) return;
    if (session.video) {
      if (!session.projectionReady || !session.frameWidth || $("screenVideo").hidden) return;
      if (message.type === "input_swipe") {
        message = {...message, screenWidth: session.frameWidth, screenHeight: session.frameHeight};
      }
    }
    return session.e2ee.sendInput(message);
  }
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    log("WebSocket console non connessa.");
    return;
  }
  state.ws.send(JSON.stringify(message));
  return true;
}

function forgetDeviceAuth(deviceId) {
  const pending = state.pendingDeviceAuth.get(deviceId);
  if (pending) {
    pending.key = null;
    clearTimeout(pending.timer);
    state.pendingDeviceAuth.delete(deviceId);
  }
  state.pendingDevices.delete(deviceId);
}

function deviceAuthIsCurrent(deviceId, pending) {
  return state.pendingDeviceAuth.get(deviceId) === pending &&
    state.ws === pending.ws && state.authEpoch === pending.epoch;
}

function failDeviceAuth(deviceId, pending, message, diagnosticCode) {
  if (!deviceAuthIsCurrent(deviceId, pending)) return;
  handleWsMessage({type: "session_error", deviceId, message, code: diagnosticCode});
}

function usesLiveVideo(device) {
  return device?.capabilities?.e2eeProtocol === "rp-e2ee-v2" && device.capabilities.mediaProjection === true;
}

async function startDeviceSession(deviceId, field) {
  if (state.pendingDevices.has(deviceId)) return;
  const video = usesLiveVideo(state.devices.find(device => device.id === deviceId));
  const report = globalThis.RemotePocketDiagnostics?.start(deviceId, video);
  if (!globalThis.crypto?.subtle) {
    report?.("end", "crypto_unavailable");
    field.value = "";
    throw new Error("Per aprire una sessione usa la console su HTTPS o localhost.");
  }
  const pending = {ws: state.ws, epoch: state.authEpoch, clientNonce: DeviceAuth.nonce(), key: null, report, video};
  globalThis.RemotePocketDevicePasswords?.capture(deviceId, field, pending);
  const bytes = new TextEncoder().encode(field.value);
  field.value = "";
  state.pendingDevices.add(deviceId);
  state.pendingDeviceAuth.set(deviceId, pending);
  pending.timer = setTimeout(() => failDeviceAuth(deviceId, pending, "Autenticazione scaduta. Riprova.", "auth_timeout"), 60000);
  try {
    if (typeof RemotePocketE2EE === "undefined") throw new Error("Protezione end-to-end non disponibile in questa console.");
    const ownerId = e2eeAccountId();
    const [identity, pin] = await Promise.all([
      RemotePocketE2EE.identity(ownerId), RemotePocketE2EE.getPin(ownerId, deviceId),
    ]);
    if (!deviceAuthIsCurrent(deviceId, pending)) return;
    if (!pin) {
      report?.("end", "missing_pin");
      const card = field.closest?.(".device-card");
      if (card) toggleBrowserSetup(card, true);
      throw new Error("Per autorizzare questo browser salva prima l’impronta del telefono. Non serve un nuovo codice.");
    }
    pending.e2eeIdentity = identity;
    pending.devicePin = pin;
    report?.("identity");
    const key = await DeviceAuth.importPassword(bytes);
    if (!deviceAuthIsCurrent(deviceId, pending)) return;
    pending.key = key;
    if (!sendWs({type: "session_challenge_request", deviceId, clientNonce: pending.clientNonce})) {
      failDeviceAuth(deviceId, pending, "WebSocket console non connessa.", "ws_closed");
    } else report?.("requested");
  } catch (error) {
    failDeviceAuth(deviceId, pending, error.message || "Autenticazione dispositivo non disponibile.");
  } finally { bytes.fill(0); }
}

async function answerDeviceChallenge(message) {
  const pending = state.pendingDeviceAuth.get(message.deviceId);
  if (!pending || !pending.key || pending.busy || !deviceAuthIsCurrent(message.deviceId, pending)) return;
  pending.busy = true;
  pending.report?.("challenge");
  const key = pending.key;
  pending.key = null;
  try {
    if (message.clientNonce !== pending.clientNonce || !/^[a-f0-9]{128}$/.test(message.nonce) ||
        !message.nonce.startsWith(pending.clientNonce) || message.iterations !== 600000 ||
        typeof message.challengeId !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(message.challengeId)) {
      throw new Error("Invalid challenge");
    }
    const result = await DeviceAuth.proof(key, message);
    if (!deviceAuthIsCurrent(message.deviceId, pending)) return;
    pending.serverProof = result.serverProof;
    if (!sendWs({type: "session_start_request", deviceId: message.deviceId,
      ...(pending.video ? {videoProtocol: "rp-e2ee-v2"} : {}),
      challengeId: message.challengeId, proof: result.proof})) {
      failDeviceAuth(message.deviceId, pending, "WebSocket console non connessa.", "ws_closed");
    } else pending.report?.("proof");
  } catch {
    failDeviceAuth(message.deviceId, pending, "Challenge dispositivo non valida.");
  }
}

function clearFrame() {
  state.frameWidth = 0;
  state.frameHeight = 0;
  $("screenImage").removeAttribute("src");
  if (state.lastFrameUrl) URL.revokeObjectURL(state.lastFrameUrl);
  state.lastFrameUrl = null;
  $("screenImage").hidden = true;
  $("screenEmpty").hidden = false;
  $("frameInfo").textContent = "nessun frame";
  $("frameInfo").className = "status";
}

function renderTabs() {
  const root = $("sessionTabs");
  root.textContent = "";
  updateUI("sessionsChanged");
  for (const session of state.sessions.values()) {
    const button = document.createElement("button");
    button.textContent = `${state.devices.find(device => device.id === session.deviceId)?.name || session.deviceId}${session.closing ? " (chiusura)" : ""}`;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", "remoteScreen");
    button.tabIndex = session.sessionId === state.activeSessionId ? 0 : -1;
    button.setAttribute("aria-selected", String(session.sessionId === state.activeSessionId));
    button.onclick = () => selectSession(session.sessionId);
    root.appendChild(button);
  }
}

function formatBitrate(bits) {
  if (!Number.isFinite(bits) || bits < 0) return "—";
  const [scale, unit] = bits >= 1e9 ? [1e9, "Gbit/s"] : bits >= 1e6 ? [1e6, "Mbit/s"]
    : bits >= 1e3 ? [1e3, "kbit/s"] : [1, "bit/s"];
  return (bits / scale).toLocaleString("it-IT", {maximumFractionDigits: scale === 1 ? 0 : 2}) + " " + unit;
}

function showPath(path) {
  const route = $("connectionRoute");
  route.textContent = path?.route === "turn" ? "Relay TURN" : path?.route === "p2p" ? "P2P diretto" : "—";
  route.className = path?.route || "";
  $("connectionRtt").textContent = path?.rttMs == null ? "—" : path.rttMs === 0 ? "<1 ms" : path.rttMs + " ms";
}

// One sampler for the selected tab. Changing tabs invalidates even a pending
// getStats() call for the same peer, without affecting the WebRTC connection.
let connectionMonitor;
function showConnectionStats(session) {
  const visible = session && !session.closing;
  const channel = visible && session.e2ee?.ready ? session.e2ee : null;
  if (connectionMonitor?.session === session && connectionMonitor?.channel === channel) return;
  if (connectionMonitor?.timer != null) clearInterval(connectionMonitor.timer);
  const monitor = connectionMonitor = {session, channel};
  $("connectionStats").hidden = !visible;
  $("connectionEncryption").textContent = channel ? "E2EE attiva" : "In verifica";
  $("connectionEncryption").className = channel ? "verified" : "";
  showPath(null);
  const bandwidth = $("connectionBandwidth");
  bandwidth.textContent = "—";
  bandwidth.title = session?.video ? "Video ricevuto e comandi inviati" : "Ricezione e invio sul canale dati";
  if (!channel?.connectionPath) return;

  let time = performance.now(), received = channel.receivedBytes, sent = channel.sentBytes;
  let pending = false;
  async function samplePath() {
    if (pending) { showPath(null); return; }
    pending = true;
    let path;
    try { path = await channel.connectionPath(); }
    catch { path = null; }
    pending = false;
    if (connectionMonitor === monitor && channel.ready) {
      showPath(path);
      if (session.video && session.frameWidth) showVideoInfo(session);
      if (path?.route) session.report?.("path", path.route);
    }
  }
  samplePath();
  monitor.timer = setInterval(() => {
    if (connectionMonitor !== monitor || !channel.ready) return;
    const now = performance.now(), elapsed = now - time;
    // Measure JPEG chunks or inbound video payload, plus outgoing controls.
    const down = (channel.receivedBytes - received) * 8000 / elapsed;
    const up = (channel.sentBytes - sent) * 8000 / elapsed;
    time = now;
    received = channel.receivedBytes;
    sent = channel.sentBytes;
    bandwidth.textContent = formatBitrate(down + up);
    bandwidth.title = `Ricezione ${formatBitrate(down)} · Invio ${formatBitrate(up)}`;
    samplePath();
  }, 2000);
}

function showVideoInfo(session) {
  const {videoCodec, videoFps} = session.e2ee;
  $("frameInfo").textContent = ["Live HD", `${session.frameWidth}×${session.frameHeight}`, videoCodec,
    Number.isFinite(videoFps) ? `${videoFps} fps` : ""].filter(Boolean).join(" · ");
}

function showVideo(session) {
  const video = $("screenVideo");
  const stream = session?.video && !session.closing && session.e2ee?.ready && session.projectionReady
    ? session.stream : null;
  if ((video.srcObject || null) !== stream) {
    video.onresize = video.onloadeddata = null;
    if (stream) {
      session.frameWidth = session.frameHeight = 0;
      video.onresize = video.onloadeddata = () => {
        if (video.srcObject !== stream || state.activeSessionId !== session.sessionId ||
            video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        if (!session.frameWidth) session.report?.("frame");
        session.frameWidth = video.videoWidth;
        session.frameHeight = video.videoHeight;
        showSession();
      };
      video.muted = true;
    }
    video.srcObject = stream;
  }
  video.hidden = !(stream && session.frameWidth);
  $("videoPending").hidden = !session?.video || !session.e2ee?.ready || !video.hidden || session.closing;
  if (!$("videoPending").hidden) {
    $("videoStatus").textContent = session.projectionReady ? "In attesa del primo fotogramma…"
      : "Apri RemotePocket sul telefono e conferma la condivisione dello schermo in Android.";
  }
}

function displayNotice(session) {
  if (session?.displayState === "off") return "Schermo spento";
  if (session?.displayState === "locked") return "Telefono bloccato · Sbloccalo sul dispositivo";
  return "";
}

function showSession() {
  const session = state.sessions.get(state.activeSessionId);
  globalThis.RemotePocketDiagnostics?.select(session?.deviceId);
  showVideo(session);
  showConnectionStats(session);
  const gesture = state.screenGesture;
  if (gesture && (session !== gesture.session || session.closing ||
      session.frameWidth !== gesture.width || session.frameHeight !== gesture.height)) cancelScreenGesture();
  state.sessionId = session?.sessionId || "";
  state.deviceId = session?.deviceId || "";
  state.frameWidth = session?.frameWidth || 0;
  state.frameHeight = session?.frameHeight || 0;
  state.lastFrameUrl = session?.lastFrameUrl || null;
  $("sessionTitle").textContent = session ? `Sessione ${state.devices.find(device => device.id === session.deviceId)?.name || session.deviceId}` : "Nessuna sessione";
  $("screenImage").hidden = !state.lastFrameUrl;
  const standby = session?.e2ee?.ready && !session.video && (!state.lastFrameUrl || session.displayState === "off");
  $("screenStandby").hidden = !standby;
  if (standby) $("standbyTitle").textContent = state.lastFrameUrl ? "Schermo spento" : "In attesa dello schermo";
  $("screenEmpty").hidden = !!standby || !!state.lastFrameUrl || !$("screenVideo").hidden || !$("videoPending").hidden;
  if (state.lastFrameUrl) $("screenImage").src = state.lastFrameUrl;
  else $("screenImage").removeAttribute("src");
  $("frameInfo").textContent = displayNotice(session) || (session?.lastFrameUrl ? `frame ${session.frameId} - ${session.frameWidth}x${session.frameHeight}`
    : session ? (session.e2ee?.ready ? "canale verificato · attesa schermo" : "verifica end-to-end in corso") : "nessun frame");
  $("wakeScreen").hidden = !session || !!session.video;
  $("endSessionButton").disabled = !session || session.closing;
  if (!$("screenVideo").hidden) showVideoInfo(session);
  const disabled = !session || !!session.closing || !session.e2ee?.ready || (!!session.video && $("screenVideo").hidden);
  $("sendTextButton").disabled = disabled;
  document.querySelectorAll("[data-action]").forEach(button => { button.disabled = disabled; });
}

function selectSession(id) {
  state.activeSessionId = id;
  showSession();
  renderTabs();
}

function closeSession(id, reason) {
  const session = state.sessions.get(id);
  if (!session) return;
  session.report?.("end", session.closing ? "user_closed" : reason);
  state.sessions.delete(id);
  const card = Array.from($("devices").children || []).find(node => node.dataset.id === session.deviceId);
  if (card) updateStartButton(card, state.devices.find(device => device.id === session.deviceId));
  clearVerificationNotice(session);
  session.e2ee?.close();
  if (session.lastFrameUrl) URL.revokeObjectURL(session.lastFrameUrl);
  if (state.activeSessionId === id) state.activeSessionId = state.sessions.keys().next().value || "";
  showSession();
  renderTabs();
}

function clearSession(reason) {
  const sessions = [...state.sessions.values()];
  state.sessions.clear();
  for (const session of sessions) {
    session.report?.("end", session.closing ? "user_closed" : "ws_closed");
    clearVerificationNotice(session);
    session.e2ee?.close();
    if (session.lastFrameUrl) URL.revokeObjectURL(session.lastFrameUrl);
  }
  for (const [deviceId, pending] of state.pendingDeviceAuth) {
    pending.report?.("end", "ws_closed");
    forgetDeviceAuth(deviceId);
  }
  state.pendingDevices.clear();
  state.activeSessionId = "";
  showSession();
  renderTabs();
  log(reason);
}

$("logoutButton").onclick = () => logout().catch((error) => log(error.message));
$("loginButton").onclick = () => login("/api/auth/login").catch((error) => log(error.message));
$("bootstrapButton").onclick = () => login("/api/auth/bootstrap").catch((error) => log(error.message));

$("pairingButton").onclick = async () => {
  const epoch = state.authEpoch;
  try {
    const data = await postJson("/api/pairing-codes", {});
    if (epoch !== state.authEpoch) return;
    $("pairingCode").textContent = `Codice: ${data.code}\nScade: ${data.expires_at}`;
    updateUI("pairingCreated", data);
    log("Pairing code generato.");
  } catch (error) {
    if (epoch === state.authEpoch) { log(error.message); updateUI("pairingError", error.message); }
  }
};

$("refreshButton").onclick = () => refreshDevices().catch((error) => log(error.message));

$("devices").onclick = async (event) => {
  if (event.target.dataset.authorize !== undefined) {
    const card = event.target.closest(".device-card");
    toggleBrowserSetup(card, card.querySelector("[data-e2ee-panel]").hidden);
    return;
  }
  if (event.target.dataset.e2eeEdit !== undefined) {
    const card = event.target.closest(".device-card");
    const editor = card.querySelector("[data-e2ee-editor]");
    editor.hidden = !editor.hidden;
    event.target.setAttribute("aria-expanded", String(!editor.hidden));
    if (editor.hidden) card.querySelector("[data-e2ee-status]").textContent = "";
    else {
      previewPhoneFingerprint(card);
      card.querySelector("[data-e2ee-pin]").focus();
    }
    return;
  }
  const deleteId = event.target.dataset.deleteDevice;
  if (deleteId) return deleteDevice(deleteId, event.target);
  const trustId = event.target.dataset.e2eeSave;
  if (trustId) {
    const card = event.target.closest(".device-card");
    event.target.disabled = true;
    try { await saveDeviceTrust(trustId, card); }
    catch (error) { card.querySelector("[data-e2ee-status]").textContent = error.message; }
    finally { event.target.disabled = !!state.devices.find(device => device.id === trustId)?.revoked_at; }
    return;
  }
  if (event.target.dataset.wake) {
    await generateWakeMessage(event.target.dataset.wake, event.target.closest(".device-card"));
    return;
  }
  if (event.target.dataset.copyWake) {
    await copyWakeMessage(event.target.closest(".device-card"));
    return;
  }
  const startId = event.target.dataset.start;
  const revokeId = event.target.dataset.revoke;
  if (startId) {
    event.target.disabled = true;
    const error = event.target.closest(".device-card").querySelector("[data-error]");
    error.textContent = "Apertura in corso…";
    try { await startDeviceSession(startId, document.querySelector(`[data-password="${startId}"]`)); }
    catch (failure) { error.textContent = failure.message; event.target.disabled = false; }
  }
  const renameId = event.target.dataset.rename;
  if (renameId) {
    try {
      await requestJson(`/api/devices/${renameId}`, "PATCH", {name: event.target.closest(".device-card").querySelector("[data-name]").value});
      await refreshDevices();
    } catch (error) { event.target.closest(".device-card").querySelector("[data-error]").textContent = error.message; }
  }
  if (revokeId && await (globalThis.RemotePocketUI?.confirmAction
    ? globalThis.RemotePocketUI.confirmAction("Revocare questo dispositivo?", "La connessione verrà interrotta. Per collegarlo di nuovo dovrai ripetere l’associazione.", "Revoca dispositivo")
    : confirm("Revocare questo dispositivo e terminare la sua sessione?"))) {
    try {
      await postJson(`/api/devices/${revokeId}/revoke`, {});
      await refreshDevices();
      log("Device revocato.");
    } catch (error) {
      log(error.message);
    }
  }
};

function cancelScreenGesture() {
  const gesture = state.screenGesture;
  state.screenGesture = null;
  if (gesture && gesture.element.hasPointerCapture?.(gesture.pointerId)) {
    gesture.element.releasePointerCapture(gesture.pointerId);
  }
}

function screenPoint(event, gesture) {
  return {
    x: Math.max(0, Math.min(gesture.width - 1,
      Math.round((event.clientX - gesture.rect.left) / gesture.rect.width * gesture.width))),
    y: Math.max(0, Math.min(gesture.height - 1,
      Math.round((event.clientY - gesture.rect.top) / gesture.rect.height * gesture.height))),
  };
}

$("screenImage").onpointerdown = event => {
  if (event.button !== 0 || event.isPrimary === false || state.screenGesture) return;
  const session = state.sessions.get(state.activeSessionId);
  const rect = event.currentTarget.getBoundingClientRect();
  if (!session || session.closing || !session.frameWidth || !session.frameHeight ||
      !rect.width || !rect.height || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY) ||
      event.clientX < rect.left || event.clientX > rect.left + rect.width ||
      event.clientY < rect.top || event.clientY > rect.top + rect.height) return;
  event.preventDefault();
  state.screenGesture = {session, element: event.currentTarget, ws: state.ws, pointerId: event.pointerId,
    width: session.frameWidth, height: session.frameHeight, rect,
    clientX: event.clientX, clientY: event.clientY, startedAt: event.timeStamp, moved: false};
  state.screenGesture.from = screenPoint(event, state.screenGesture);
  event.currentTarget.setPointerCapture(event.pointerId);
};

$("screenImage").onpointermove = event => {
  const gesture = state.screenGesture;
  if (gesture?.pointerId === event.pointerId &&
      Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) >= 8) gesture.moved = true;
};

$("screenImage").onpointerup = event => {
  const gesture = state.screenGesture;
  if (!gesture || gesture.pointerId !== event.pointerId) return;
  cancelScreenGesture();
  const session = state.sessions.get(state.activeSessionId);
  const rect = event.currentTarget.getBoundingClientRect();
  if (event.button !== 0 || session !== gesture.session || session.closing || state.ws !== gesture.ws ||
      session.frameWidth !== gesture.width || session.frameHeight !== gesture.height ||
      !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY) ||
      ["left", "top", "width", "height"].some(key => rect[key] !== gesture.rect[key])) return;
  const to = screenPoint(event, gesture);
  const dragged = Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) >= 8;
  if (dragged) {
    sendWs({type: "input_swipe", sessionId: session.sessionId, from: gesture.from, to,
      durationMs: Math.max(80, Math.min(10000, Math.round(event.timeStamp - gesture.startedAt)))});
  } else if (!gesture.moved) {
    sendWs({type: "input_tap", sessionId: session.sessionId, ...to,
      screenWidth: gesture.width, screenHeight: gesture.height});
  }
};

$("screenImage").onpointercancel = $("screenImage").onlostpointercapture = event => {
  if (state.screenGesture?.pointerId === event.pointerId) cancelScreenGesture();
};
for (const name of ["onpointerdown", "onpointermove", "onpointerup", "onpointercancel", "onlostpointercapture"]) {
  $("screenVideo")[name] = $("screenImage")[name];
}
globalThis.addEventListener?.("blur", cancelScreenGesture);
document.addEventListener?.("visibilitychange", () => { if (document.hidden) cancelScreenGesture(); });

document.querySelectorAll("[data-action]").forEach((button) => {
  button.onclick = () => {
    if (!state.sessionId || button.hidden || button.disabled) return;
    sendWs({ type: "input_global_action", sessionId: state.sessionId, action: button.dataset.action });
  };
});

$("sendTextButton").onclick = () => {
  if (!state.sessionId) return;
  sendWs({ type: "input_text", sessionId: state.sessionId, text: $("textInput").value });
};

$("endSessionButton").onclick = () => {
  if (!state.sessionId) return;
  sendWs({ type: "session_end", sessionId: state.sessionId, reason: "user_closed" });
  state.sessions.get(state.sessionId).closing = true;
  state.sessions.get(state.sessionId).e2ee?.close();
  showSession();
  renderTabs();
};

if (state.token) {
  const epoch = state.authEpoch;
  connectConsoleWs();
  refreshDevices().catch(error => {
    if (epoch !== state.authEpoch) return;
    if (error.status === 401 || error.status === 403) clearCredentials("Accedi nuovamente.", {automatic: true});
    else log(error.message);
  });
}

$("deviceFilters").onsubmit = event => event.preventDefault();
$("deviceSearch").oninput = event => {
  const field = event.currentTarget;
  if (event.isTrusted && field === document.activeElement && !field.matches(":is(:autofill, :-webkit-autofill)")) {
    state.deviceSearch = field.value;
  }
  renderDevices(state.devices);
};
for (const id of ["deviceStatus", "deviceSort"]) $(id).oninput = () => renderDevices(state.devices);
$("clearDeviceFilters").onclick = () => {
  resetDeviceFilters();
  renderDevices(state.devices);
  $("deviceSearch").focus();
};
// Six visible consoles must fit within the shared 30 device-list requests/minute,
// including initial HTTP lists, WebSocket watches and explicit refreshes.
setInterval(() => { if (!document.hidden && state.token) refreshDevices().catch(error => log(error.message)); }, 30000);

$("sessionTabs").onkeydown = (event) => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) || !state.sessions.size) return;
  event.preventDefault();
  const ids = [...state.sessions.keys()];
  let index = ids.indexOf(state.activeSessionId);
  index = event.key === "Home" ? 0 : event.key === "End" ? ids.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + ids.length) % ids.length;
  selectSession(ids[index]);
  $("sessionTabs").children[index].focus();
};
showSession();
