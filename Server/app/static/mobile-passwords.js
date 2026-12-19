// Loaded only by the mobile console. Native autofill stays available with or
// without the optional PasswordCredential API. Never persist a password here.
(() => {
  "use strict";
  const form = $("credentialsForm"), user = $("username"), password = $("password");
  const manager = isSecureContext && window.top === window && typeof PasswordCredential === "function"
    ? navigator.credentials : null;
  const canPick = typeof manager?.get === "function", canSave = typeof manager?.store === "function";
  // The system chooser can offer any login for this origin. The colon keeps
  // device entries outside the portal username and email formats.
  const devicePrefix = "RP-Dispositivo:";
  const deviceEntry = id => id.trim().toLowerCase().startsWith(devicePrefix.toLowerCase());
  const wrongKind = "Questa è la password di un dispositivo. Per accedere scegli il tuo account RemotePocket.";
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  form.method = "post";
  form.autocomplete = "on";
  user.enterKeyHint = "next";
  password.enterKeyHint = "go";
  const keyIcon = '<svg class="icon" aria-hidden="true"><use href="#i-key"/></svg>';
  const tools = document.createElement("div");
  tools.className = "phone-passwords";
  const instructions = apple
    ? "Tocca il campo del nome utente e scegli Password sopra la tastiera. Seleziona l’account e conferma con Face ID, Touch ID o codice quando richiesto."
    : "Tocca il campo del nome utente e seleziona l’account tra i suggerimenti della tastiera o del gestore password.";
  tools.innerHTML = `
    <button id="phonePickPassword" type="button" class="full">${keyIcon}Usa password salvata</button>
    <details>
      <summary>${canPick ? "Come funziona il salvataggio?" : keyIcon + "Password salvate sul telefono"}</summary>
      <p>${instructions}</p>
      <p>Per salvare un nuovo accesso, inserisci i dati e scegli «Salva» se il gestore lo propone. Il gestore decide quando chiedere lo sblocco e se sincronizzare la password.</p>
    </details>
    <p id="phonePasswordStatus" role="status" hidden></p>`;
  form.prepend(tools);
  const pick = $("phonePickPassword"), message = $("phonePasswordStatus");
  const optIn = document.createElement("label");
  optIn.className = "phone-save-password";
  optIn.innerHTML = '<input type="checkbox" autocomplete="off">Salva con il gestore password';
  const save = optIn.querySelector("input");
  $("loginLinks").before(optIn);

  let version = 0, pending, timeout, picked = false;
  function clearSelection() {
    if (picked) password.value = "";
    picked = false;
  }
  function forget() {
    pending = null;
    clearTimeout(timeout);
  }
  function reset() {
    version++;
    forget();
    save.checked = false;
    message.hidden = true;
    pick.disabled = false;
  }
  function route(path) {
    globalThis.RemotePocketDevicePasswords?.route(path);
    if (path !== "/two-factor" || pending?.challenge !== state.challenge) reset();
    const login = path === "/login" && !state.token;
    if (!login) clearSelection();
    tools.hidden = !login;
    pick.hidden = !canPick;
    optIn.hidden = !login || !canSave;
    if (!login) tools.querySelector("details").open = false;
  }
  function feedback(text) {
    message.textContent = text;
    message.hidden = false;
  }
  function invalidateSelection() {
    version++;
    pick.disabled = false;
    message.hidden = true;
  }
  user.addEventListener("input", () => {clearSelection(); invalidateSelection();});
  password.addEventListener("input", () => {picked = false; invalidateSelection();});
  window.addEventListener("pagehide", () => {clearSelection(); reset();});
  // Also cover native keyboard autofill, which does not use the picker below.
  form.addEventListener("submit", event => {
    if (!deviceEntry(user.value)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    reset();
    user.value = password.value = "";
    $("authStatus").textContent = wrongKind;
    user.focus();
  }, true);
  pick.onclick = async () => {
    if (!canPick || tools.hidden || location.pathname !== "/login" || $("credentialsSubmit").disabled) return;
    const request = ++version;
    pick.disabled = true;
    message.hidden = true;
    try {
      // Only an explicit tap may ask for an account. Leave submission and MFA
      // to the same form used for manual login.
      const credential = await manager.get({password: true, mediation: "required"});
      if (request !== version || state.token || location.pathname !== "/login") return;
      if (credential?.type === "password" && credential.id && deviceEntry(credential.id)) {
        feedback(wrongKind);
        return;
      }
      if (credential?.type !== "password" || !credential.id || !credential.password) {
        feedback("Nessuna password selezionata. Puoi usare i suggerimenti della tastiera o inserire i dati a mano.");
        return;
      }
      if (password.type !== "password") form.querySelector('[data-reveal="password"]').click();
      password.type = "password";
      user.value = credential.id;
      password.value = credential.password;
      picked = true;
      save.checked = false;
      feedback("Dati compilati. Tocca Accedi per continuare.");
    } catch (error) {
      if (request === version && error.name !== "AbortError") feedback("Selezione non disponibile. " + instructions);
    } finally { if (request === version) pick.disabled = false; }
  };

  function failed() {
    RemotePocketUI.notify("Accesso riuscito. Per salvare la password usa il gestore del telefono.");
  }
  function offer(credential) {
    return {
      waitForFactor(challenge) {
        if (!challenge || location.pathname !== "/login") return;
        forget();
        pending = {credential, challenge};
        // Keep only an in-memory reference over the server's five-minute MFA challenge.
        timeout = setTimeout(forget, 5 * 60 * 1000);
      },
      async save() {
        try { await manager.store(credential); }
        catch { failed(); }
      },
    };
  }
  globalThis.RemotePocketPasswords = {
    devicePrefix,
    route,
    prepare(credentials) {
      const requested = canSave && save.checked && !optIn.hidden && location.pathname === "/login";
      reset();
      if (!requested) return null;
      try {
        return offer(new PasswordCredential({id: credentials.username, password: credentials.password}));
      } catch {
        // Failure to support explicit saving must not block authentication.
        feedback("Usa il gestore del telefono per salvare la password.");
        return null;
      }
    },
    resume(challenge) {
      const credential = pending && pending.challenge === challenge && pending.credential;
      forget();
      return credential ? offer(credential) : null;
    },
  };
  route(location.pathname);
})();
