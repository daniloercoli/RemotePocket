// The password manager belongs to the phone. There is no password database
// or "saved" flag in the portal: a user can decline or delete an entry at any time.
(() => {
  "use strict";
  const prefix = globalThis.RemotePocketPasswords?.devicePrefix;
  if (!prefix || !isSecureContext || window.top !== window) return;
  const manager = typeof PasswordCredential === "function" ? navigator.credentials : null;
  const canPick = typeof manager?.get === "function", canSave = typeof manager?.store === "function";
  const cards = new WeakMap(), offers = new WeakMap();
  let activeDialog, selection = 0;

  // Use only immutable identifiers. A rename keeps the same credential, while
  // another owner or a re-pairing receives a different manager username.
  async function aliasFor(owner, device) {
    const digest = await RemotePocketE2EE.sha256(JSON.stringify(["device-login-v1", owner, device]));
    return prefix + digest.slice(0, 20).toUpperCase().match(/.{4}/g).join("-");
  }
  function current(entry) {
    const device = state.devices.find(d => d.id === entry.id);
    return entry.epoch === state.authEpoch && !!state.token && entry.card.isConnected &&
      cards.get(entry.field) === entry && device && !device.revoked_at && device.status !== "revoked" &&
      !state.deletedDeviceIds.has(entry.id);
  }
  function usable(entry) {
    return current(entry) && !entry.card.hidden && location.pathname === "/app/devices" &&
      !state.pendingDevices.has(entry.id) && !Array.from(state.sessions.values()).some(s => s.deviceId === entry.id);
  }
  function feedback(entry, text) {
    entry.status.textContent = text;
    entry.status.hidden = !text;
  }
  function clear(entry) {
    if (entry.filled) entry.field.value = "";
    entry.filled = false;
    entry.save.checked = false;
    entry.pick.disabled = false;
    feedback(entry, "");
  }
  function route(path) {
    if (path === "/app/devices") return;
    selection++;
    activeDialog?.close();
    for (const field of $("devices").querySelectorAll("[data-password]")) {
      const entry = cards.get(field);
      if (entry?.save) clear(entry);
    }
  }
  window.addEventListener("pagehide", () => route(""));
  function apply(entry, id, secret) {
    if (!usable(entry) || !entry.alias || id !== entry.alias || !secret || secret.length > entry.field.maxLength) return false;
    entry.field.value = secret;
    entry.filled = true;
    entry.save.checked = false;
    feedback(entry, "Password compilata. Tocca «Apri sessione» per collegarti.");
    return true;
  }
  function wrongEntry(entry) {
    return "La voce non corrisponde. Scegli " + entry.alias + " per questo dispositivo.";
  }

  async function pick(entry) {
    if (!usable(entry)) return;
    if (!canPick) {guide(entry); return;}
    // A cancelled or mismatched second selection must not leave the previous
    // manager password in the field. Preserve anything typed by hand.
    if (entry.filled) clear(entry);
    const request = ++selection;
    entry.pick.disabled = true;
    feedback(entry, "");
    try {
      const credential = await manager.get({password: true, mediation: "required"});
      if (request !== selection || !usable(entry)) return;
      if (!credential) {feedback(entry, "Nessuna password selezionata."); return;}
      if (credential.type !== "password" || credential.id !== entry.alias ||
          !apply(entry, credential.id, credential.password)) feedback(entry, wrongEntry(entry));
    } catch (error) {
      if (request === selection && usable(entry) && error.name !== "AbortError")
        feedback(entry, "Apri la guida per usare il gestore password del telefono.");
    } finally { entry.pick.disabled = false; }
  }

  // Safari and other browsers without PasswordCredential can fill a dedicated
  // username/password pair. Both fields start empty. This dialog never posts.
  function guide(entry) {
    if (!usable(entry) || activeDialog) return;
    if (entry.filled) clear(entry);
    selection++;
    const dialog = activeDialog = document.createElement("dialog");
    dialog.className = "device-password-guide";
    dialog.deviceAvailable = () => usable(entry);
    dialog.setAttribute("aria-labelledby", "devicePasswordTitle");
    dialog.innerHTML = `
      <div class="dialog-heading"><h2 id="devicePasswordTitle">Password dispositivo</h2>
        <button type="button" class="icon-button" aria-label="Chiudi"><svg class="icon" aria-hidden="true"><use href="#i-close"/></svg></button></div>
      <strong data-for-device></strong>
      <p>Nel gestore password del telefono crea una voce per <b data-site></b> con questo nome utente e la password del dispositivo. Su iPhone usa l’app Password.</p>
      <div class="device-alias"><code></code><button type="button" data-copy-alias>Copia nome utente</button></div>
      <p class="field-help">Usa una voce diversa da quella del portale. Per modificare o eliminare la password, apri il gestore del telefono.</p>
      <form method="dialog" autocomplete="on">
        <h3>Usa una voce salvata</h3>
        <p>Tocca il nome utente e scegli la voce indicata sopra tra le password suggerite.</p>
        <label>Nome utente della voce<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
        <label>Password del dispositivo<input name="password" type="password" autocomplete="current-password" maxlength="200" required></label>
        <p role="status" hidden></p>
        <button type="submit" class="primary full">Usa per questo dispositivo</button>
      </form>`;
    dialog.querySelector("[data-for-device]").textContent = entry.card.querySelector("h3").textContent;
    dialog.querySelector("[data-site]").textContent = location.host;
    const code = dialog.querySelector("code"), form = dialog.querySelector("form");
    const error = form.querySelector('[role="status"]');
    code.textContent = entry.alias;
    dialog.querySelector(".icon-button").onclick = () => dialog.close();
    dialog.querySelector("[data-copy-alias]").onclick = async event => {
      const button = event.currentTarget;
      try {
        await navigator.clipboard.writeText(entry.alias);
        button.textContent = "Nome utente copiato";
      } catch {
        const range = document.createRange();
        range.selectNodeContents(code);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        button.textContent = "Copia il testo selezionato";
      }
    };
    form.onsubmit = event => {
      event.preventDefault();
      const id = form.elements.username.value.trim();
      if (id !== entry.alias || !apply(entry, id, form.elements.password.value)) {
        form.reset();
        error.textContent = wrongEntry(entry);
        error.hidden = false;
        return;
      }
      dialog.close();
    };
    dialog.onclose = () => {form.reset(); dialog.remove(); activeDialog = null;};
    document.body.append(dialog);
    dialog.showModal();
  }

  async function attach(card, field, owner) {
    const entry = {card, field, epoch: state.authEpoch, id: card.dataset.id};
    cards.set(field, entry);
    try {entry.alias = await aliasFor(owner, entry.id);}
    catch {cards.delete(field); return;}
    if (!current(entry)) {cards.delete(field); return;}
    const tools = document.createElement("div");
    tools.className = "device-passwords";
    tools.innerHTML = `
      <div class="device-password-row">
        <button type="button" data-pick-device><svg class="icon" aria-hidden="true"><use href="#i-key"/></svg>
          ${canPick ? "Usa password salvata" : "Gestore password"}</button>
        <button type="button" data-password-guide aria-label="Guida al gestore password"><svg class="icon" aria-hidden="true"><use href="#i-help"/></svg></button>
      </div>
      <small></small>
      <label class="phone-save-password"><input type="checkbox" autocomplete="off">Salva per questo dispositivo</label>
      <p role="status" hidden></p>`;
    entry.pick = tools.querySelector("[data-pick-device]");
    entry.save = tools.querySelector("input");
    entry.status = tools.querySelector('[role="status"]');
    const help = tools.querySelector("[data-password-guide]");
    help.hidden = !canPick;
    help.onclick = () => guide(entry);
    entry.pick.onclick = () => pick(entry);
    tools.querySelector("label").hidden = !canSave;
    tools.querySelector("small").textContent = entry.alias;
    field.addEventListener("input", () => {
      selection++;
      entry.filled = false;
      entry.pick.disabled = false;
      feedback(entry, "");
    });
    field.closest("label").after(tools);
  }
  function refresh() {
    if (!state.token) return;
    let owner;
    try {owner = e2eeAccountId();} catch {return;}
    for (const card of $("devices").children) {
      const field = card.querySelector("[data-password]");
      if (!field) continue;
      const entry = cards.get(field);
      if (card.querySelector(".device-actions").hidden) {
        if (entry?.save) clear(entry);
        continue;
      }
      if (!entry) attach(card, field, owner);
    }
    if (activeDialog && !activeDialog.deviceAvailable()) activeDialog.close();
  }

  globalThis.RemotePocketDevicePasswords = {
    route, refresh,
    capture(id, field, pending) {
      const entry = cards.get(field);
      if (!entry?.save) return;
      selection++;
      const requested = canSave && entry.save.checked && entry.id === id && usable(entry) && !!field.value;
      entry.filled = false;
      clear(entry);
      if (!requested) return;
      try {
        const name = "RemotePocket · " + entry.card.querySelector("h3").textContent;
        const credential = new PasswordCredential({id: entry.alias, name, password: field.value});
        // Only this particular connection attempt may make the offer. Failed
        // attempts lose their weak key when the existing auth flow discards them.
        offers.set(pending, {id, credential});
      } catch {
        RemotePocketUI.notify("Per salvare la password, apri la guida sulla scheda del dispositivo.");
      }
    },
    async verified(pending, session) {
      const offer = offers.get(pending);
      if (!offer) return;
      offers.delete(pending);
      const device = state.devices.find(d => d.id === offer.id);
      if (!device || device.revoked_at || device.status === "revoked" || state.deletedDeviceIds.has(offer.id) ||
          session.deviceId !== offer.id || state.sessions.get(session.sessionId) !== session ||
          session.closing || !session.e2ee?.ready ||
          pending.epoch !== state.authEpoch || pending.ws !== state.ws) return;
      try { await manager.store(offer.credential); }
      catch { RemotePocketUI.notify("Sessione aperta. Per salvare la password usa il gestore del telefono."); }
    },
  };
  refresh();
})();
