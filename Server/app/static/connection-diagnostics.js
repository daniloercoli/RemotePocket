// One in-memory attempt per device. Keep only fixed milestones and safe aggregates.
// Never retain a peer, a signal, a raw error, or an account or device credential.
(() => {
  "use strict";
  const steps = [
    ["identity", "Identità e impronta locali", "Controlla l’impronta del telefono e l’accesso del browser ai dati del sito."],
    ["requested", "Richiesta via WebSocket", "Verifica che la console sia connessa al server."],
    ["challenge", "Sfida ricevuta", "Il browser attende la sfida del server. Controlla la connessione della console."],
    ["proof", "Prova di autenticazione inviata", "Il browser deve completare l’autenticazione del dispositivo."],
    ["authorized", "Sessione autorizzata", "Il server deve confermare l’apertura della sessione."],
    ["local", "Offerta locale creata", "Verifica che il browser supporti WebRTC e che sia consentito su questa rete."],
    ["gathered", "Raccolta dei percorsi ICE", "Il browser cerca percorsi di rete per un massimo di 30 s. L’offerta non è ancora partita."],
    ["sent", "Offerta inviata", "Il browser deve firmare e inviare l’offerta via WebSocket."],
    ["answer", "Risposta di Android", "Tieni l’app Android aperta. Se richiesto, confronta entrambe le impronte prima di approvare. Anche Android deve raccogliere i percorsi ICE."],
    ["verified", "Identità del telefono verificata", "La risposta è arrivata. Il browser deve verificarne impronta e firma."],
    ["applied", "Risposta applicata", "Il browser deve applicare la risposta WebRTC verificata."],
    ["ice", "Percorso ICE connesso", "Nessun percorso confermato tra i due dispositivi. Controlla la rete su entrambi i lati e la raggiungibilità di TURN."],
    ["dtls", "Trasporto cifrato DTLS", "Il percorso ICE è disponibile. Verifica gli stati del trasporto DTLS e del canale dati."],
    ["ready", "Canale dati E2EE aperto", "Il browser attende l’apertura del canale dati verificato."],
    ["frame", "Primo fotogramma ricevuto", "Il canale è verificato. Se lo schermo resta vuoto, controlla blocco schermo, pausa e accessibilità su Android."],
  ];
  const videoSteps = [
    ...steps.slice(0, -1),
    ["confirmed", "Condivisione Live HD avviata", "Apri RemotePocket sul telefono e conferma la condivisione dello schermo in Android."],
    ["frame", "Primo fotogramma ricevuto", "Android ha avviato la condivisione. Apri la sessione Live HD per visualizzare il video."],
  ];
  const phases = {
    identity: "Controllo dell’identità locale", requested: "Invio della richiesta via WebSocket",
    challenge: "Sfida del server", proof: "Autenticazione del dispositivo", authorized: "Autorizzazione della sessione",
    local: "Creazione dell’offerta locale", sent: "Invio dell’offerta", verified: "Verifica dell’identità del telefono",
    applied: "Applicazione della risposta", ice: "Connessione ICE", ready: "Apertura del canale dati E2EE",
    confirmed: "Conferma Live HD da Android", frame: "Primo fotogramma",
  };
  const tips = {
    missing_pin: "Scegli «Autorizza questo browser» e verifica l’impronta direttamente sul telefono.",
    crypto_unavailable: "Apri la console in un contesto HTTPS sicuro.",
    server_proof: "Verifica del server fallita. Interrompi la prova e verifica il portale.",
    AUTH_FAILED: "Controlla la password del dispositivo. La sfida potrebbe anche essere scaduta.",
    DEVICE_OFFLINE: "Il telefono è offline. Controlla la connessione nell’app Android.",
    SESSION_ALREADY_ACTIVE: "Il telefono ha già una sessione attiva.",
    E2EE_REQUIRED: "Controlla la compatibilità dell’app Android con il server.",
    RATE_LIMITED: "Troppe richieste. Attendi prima di riprovare.",
    SESSION_LIMIT: "È stato raggiunto il limite di sessioni contemporanee.",
    ice_timeout: "Raccolta ICE scaduta dopo 30 s. Offerta non inviata. Verifica con l’IT se STUN e TURN sono raggiungibili.",
    auth_timeout: "Autenticazione scaduta dopo 60 s. Controlla il collegamento al portale e lo stato del dispositivo.",
    transport_failed: "Il browser ha perso il collegamento WebRTC o non è riuscito a stabilirlo. Controlla gli stati ICE e DTLS.",
    channel_closed: "Il canale dati si è chiuso. Controlla la connessione e lo stato dell’app Android.",
    channel_error: "Il browser ha segnalato un errore sul canale dati.",
    ws_closed: "La console ha perso il collegamento WebSocket. Controlla la rete e la continuità della connessione al portale.",
    e2ee_authorization_expired: "Autorizzazione scaduta. Console e Android devono rinnovarla separatamente ogni 5 s. Dopo 15 s senza rinnovo la sessione si chiude.",
    console_not_approved: "Il telefono non ha approvato il browser. Tieni l’app aperta e confronta entrambe le impronte.",
    console_trust_revoked: "L’autorizzazione di questo browser è stata revocata sul telefono.",
    identity_changed: "La sessione è stata chiusa dopo una modifica dell’impronta.",
    identity_mismatch: "Impronta o firma non valida. Interrompi la prova e verifica il telefono senza sostituire l’impronta salvata.",
    e2ee_peer_unavailable: "Il server non ha raggiunto l’altro dispositivo. Controlla entrambe le connessioni al portale.",
    user_closed: "Sessione chiusa su richiesta.",
    local_paused: "Il controllo è stato messo in pausa sul telefono.",
    projection_denied: "Condivisione Live HD rifiutata sul telefono.",
    projection_stopped: "Condivisione Live HD interrotta sul telefono.",
    projection_failed: "Impossibile avviare Live HD. Controlla il telefono e riprova.",
  };
  const reasons = new Set([...Object.keys(tips), "peer_timeout", "e2ee_handshake_timeout",
    "e2ee_failed", "peer_disconnected", "peer_closed", "device_closed", "device_disconnected",
    "handshake_timeout", "signaling_lost", "sdp_failure", "INVALID_E2EE_STATE", "SESSION_NOT_AUTHORIZED",
    "CHALLENGE_LIMIT", "DEVICE_NOT_FOUND", "invalid_offer", "invalid_answer"]);
  const networkStates = {
    gathering: ["new", "gathering", "complete"],
    signaling: ["stable", "have-local-offer", "have-remote-offer"],
    ice: ["new", "checking", "connected", "completed", "failed", "disconnected"],
    connection: ["new", "connecting", "connected", "failed", "disconnected"],
    dtls: ["new", "connecting", "connected", "failed"],
    channel: ["connecting", "open", "closing"],
  };
  const seconds = ms => (ms / 1000).toFixed(1).replace(".", ",") + " s";
  const dash = "—";

  class Attempt {
    started = performance.now();
    marks = new Map();
    network = {};
    candidates = new Set();
    warnings = new Set();

    constructor(video) {
      this.steps = video ? videoSteps : steps;
    }

    record(event, value) {
      if (this.ended != null) return;
      const elapsed = performance.now() - this.started;
      if (event === "end") {
        this.ended = elapsed;
        this.reason = reasons.has(value) ? value : "interrupted";
      } else if (event === "network") {
        for (const [key, valid] of Object.entries(networkStates)) {
          if (valid.includes(value[key])) this.network[key] = value[key];
        }
        if (["connected", "completed"].includes(value.ice) && !this.marks.has("ice")) this.marks.set("ice", elapsed);
        if (value.dtls === "connected" && !this.marks.has("dtls")) this.marks.set("dtls", elapsed);
      } else if (event === "candidate") {
        if (this.candidates.has(value) || !["host", "srflx", "prflx", "relay"].includes(value)) return;
        this.candidates.add(value);
      } else if (event === "iceError") {
        const {service, code, detail} = value;
        if (!["STUN", "TURN UDP", "TURN TCP", "TURN TLS", "ICE"].includes(service) || this.warnings.size >= 8) return;
        const number = Number.isInteger(code) && code >= 300 && code <= 799 ? " " + code : "";
        const cause = detail === "lookup" ? "errore di risoluzione del nome" : detail === "connect" ? "connessione non riuscita"
          : code === 701 ? "servizio non raggiunto" : "errore di rete";
        this.warnings.add(service + number + " · " + cause);
      } else if (event === "renewed") {
        this.renewed = elapsed;
      } else if (event === "path") {
        if (this.path === value || !["p2p", "turn"].includes(value)) return;
        this.path = value;
      } else if (event === "confirmed" || this.steps.some(([key]) => event === key)) {
        if (this.marks.has(event)) return;
        this.marks.set(event, elapsed);
      } else return;
      return true;
    }

    summary() {
      const completed = this.marks.has("ready");
      const ended = this.ended != null;
      const next = this.steps.find(([key]) => !this.marks.has(key) && !(completed && ["ice", "dtls"].includes(key)));
      const normal = this.reason === "user_closed";
      const tone = ended ? (normal ? "closed" : "failed") : completed ? "ready" : "pending";
      const phase = phases[next?.[0]] || next?.[1];
      let title = next ? "In attesa · " + phase : "E2EE verificata · Schermo ricevuto";
      if (completed && next?.[0] === "frame") title = "E2EE verificata · In attesa del primo fotogramma";
      if (ended) title = normal ? "Sessione chiusa" : next ? "Interruzione · " + phase : "Sessione interrotta";
      let hint = tips[this.reason] || next?.[2] || (ended ? "Il canale era già attivo al momento dell’interruzione." : "Il browser ha ricevuto il primo fotogramma sul canale verificato.");
      if (this.reason === "e2ee_handshake_timeout") hint = "Negoziazione scaduta dopo 120 s. " + hint;
      if (this.reason === "ws_closed") title = "Collegamento WebSocket interrotto";
      if (this.reason === "identity_mismatch") title = "Verifica del telefono fallita";
      if (this.reason === "AUTH_FAILED") title = "Autenticazione non riuscita";
      return {title, hint, tone, next: next?.[0]};
    }

    details() {
      const n = this.network;
      return [
        ["Durata del tentativo", seconds(this.ended ?? performance.now() - this.started)],
        ["Raccolta ICE", n.gathering], ["Segnalazione", n.signaling], ["ICE", n.ice],
        ["Connessione", n.connection], ["DTLS", n.dtls], ["DataChannel", n.channel],
        ["Candidati locali", [...this.candidates].join(", ")],
        ["Percorso usato", this.path === "turn" ? "Relay TURN" : this.path === "p2p" ? "P2P diretto" : dash],
        ["Conferma di entrambi", this.marks.has("confirmed") ? "Ricevuta" : dash],
        ["Ultimo rinnovo WSS", this.renewed == null ? dash : "+" + seconds(this.renewed)],
        ...(this.reason ? [["Esito", this.reason]] : []),
      ];
    }

    text() {
      const {title, hint} = this.summary();
      return ["RemotePocket · Diagnostica connessione", title, hint,
        ...this.steps.filter(([key]) => this.marks.has(key)).map(([key, label]) => "+" + seconds(this.marks.get(key)) + "  " + label),
        ...this.details().map(([name, value]) => name + " · " + (value || dash)), ...this.warnings].join("\n");
    }
  }

  const byId = id => document.getElementById(id);
  const dialog = byId("diagnosticDialog");
  const attempts = new Map();
  let selected, last, opened, timer;

  function draw(attempt) {
    const {title, hint, tone, next} = attempt.summary();
    const outcome = byId("diagnosticOutcome");
    outcome.dataset.tone = tone;
    const heading = outcome.querySelector("strong");
    if (heading.textContent !== title) heading.textContent = title;
    const guidance = outcome.querySelector("p");
    if (guidance.textContent !== hint) guidance.textContent = hint;
    byId("diagnosticSteps").replaceChildren(...attempt.steps.map(([key, label]) => {
      const row = document.createElement("li"), time = document.createElement("span");
      const done = attempt.marks.has(key);
      row.dataset.step = done ? "done" : key === next ? tone : "waiting";
      row.textContent = label;
      time.textContent = done ? seconds(attempt.marks.get(key)) : key === next && tone === "failed" ? "Stop" : dash;
      row.append(time);
      return row;
    }));
    byId("diagnosticNetwork").replaceChildren(...attempt.details().flatMap(([key, value]) => {
      const term = document.createElement("dt"), data = document.createElement("dd");
      term.textContent = key;
      data.textContent = value || dash;
      return [term, data];
    }));
    const warnings = byId("diagnosticWarnings");
    byId("diagnosticAlerts").hidden = !attempt.warnings.size;
    warnings.replaceChildren(...[...attempt.warnings].map(text => {
      const item = document.createElement("li");
      item.textContent = text;
      return item;
    }));
  }

  function resetCopy() {
    byId("diagnosticCopyStatus").textContent = "";
    byId("diagnosticText").value = "";
    byId("diagnosticText").hidden = true;
  }
  function open(attempt) {
    clearInterval(timer);
    opened = attempt;
    resetCopy();
    draw(attempt);
    dialog.showModal();
    dialog.scrollTop = 0;
    timer = setInterval(() => {
      if (opened && opened.ended == null) byId("diagnosticNetwork").querySelector("dd").textContent = seconds(performance.now() - opened.started);
    }, 1000);
  }
  function clearDialog() {
    clearInterval(timer);
    opened = null;
    resetCopy();
    byId("diagnosticSteps").replaceChildren();
    byId("diagnosticNetwork").replaceChildren();
    byId("diagnosticWarnings").replaceChildren();
    byId("diagnosticOutcome").querySelector("strong").textContent = "";
    byId("diagnosticOutcome").querySelector("p").textContent = "";
  }
  dialog.addEventListener("close", () => {
    if (!dialog.open) clearDialog();
  });
  byId("copyDiagnostic").onclick = async () => {
    const attempt = opened;
    const text = attempt.text();
    try {
      await navigator.clipboard.writeText(text);
      if (attempt === opened) byId("diagnosticCopyStatus").textContent = "Riepilogo copiato.";
    } catch {
      if (attempt !== opened) return;
      const field = byId("diagnosticText");
      field.value = text;
      field.hidden = false;
      field.focus();
      field.select();
      byId("diagnosticCopyStatus").textContent = "Copia il testo selezionato.";
    }
  };

  function show(button, attempt) {
    if (!button) return;
    button.hidden = !attempt;
    if (!attempt) {
      button.textContent = "";
      button.onclick = null;
      return;
    }
    const {title, tone} = attempt.summary();
    const label = "Diagnostica · " + title + (attempt.warnings.size ? " · Avvisi ICE" : "");
    if (button.textContent !== label) button.textContent = label;
    button.dataset.tone = tone;
    button.onclick = () => open(attempt);
  }
  function showSession() {
    show(byId("sessionDiagnostic"), attempts.get(selected ?? last));
  }
  function sync() {
    for (const card of byId("devices").children) {
      show(card.querySelector("[data-diagnostic]"), attempts.get(card.dataset.id));
    }
    showSession();
  }
  function forget(id) {
    const attempt = attempts.get(id);
    if (!attempt) return;
    if (attempt === opened) {
      dialog.close();
      clearDialog();
    }
    attempts.delete(id);
    if (last === id) last = undefined;
    showSession();
  }
  // Rendering failures must never block session startup, data delivery or logout.
  const observe = callback => (...args) => {
    try { return callback(...args); } catch { /* The console can run without this panel. */ }
  };
  globalThis.RemotePocketDiagnostics = {
    sync: observe(sync), forget: observe(forget),
    select: observe(id => {
      if (selected === id) return;
      selected = id;
      showSession();
    }),
    clear: observe(() => {
      for (const id of attempts.keys()) forget(id);
      selected = last = undefined;
    }),
    start: observe((id, video) => {
      forget(id);
      const attempt = new Attempt(video);
      attempts.set(id, attempt);
      last = id;
      sync();
      return observe((event, value) => {
        if (attempts.get(id) !== attempt || !attempt.record(event, value)) return;
        if (event === "end") last = id;
        if (event !== "renewed") sync();
        if (opened === attempt) draw(attempt);
      });
    }),
  };
})();
