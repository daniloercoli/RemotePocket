// The PC console keeps its original layout, input handlers and browser installation state.
(() => {
  "use strict";
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const phone = apple || /Android|Mobi/.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 0 && matchMedia("(pointer: coarse) and (hover: none)").matches &&
      !/Windows|CrOS/.test(navigator.userAgent));
  if (!phone) return;

  const standalone = matchMedia("(display-mode: standalone)");
  let promptEvent;
  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    promptEvent = event;
  });
  document.querySelector('meta[name="viewport"]').content += ", viewport-fit=cover";
  function link(rel, href) {
    const node = document.createElement("link");
    node.rel = rel;
    node.href = href;
    document.head.append(node);
    return node;
  }
  link("manifest", "/console.webmanifest");
  link("apple-touch-icon", "/static/console-180.png");
  if (isSecureContext && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("/mobile-worker.js", {scope: "/", updateViaCache: "none"}).catch(() => {
      // The online console also works in contexts that disable service workers.
    });
  }
  const styles = link("stylesheet", "/static/mobile.css");
  styles.onload = () => {
    navigation();
    installControls();
    for (const asset of ["mobile-player.js", "mobile-passwords.js", "mobile-device-passwords.js"]) {
      const script = document.createElement("script");
      script.async = false;
      script.src = "/static/" + asset;
      document.head.append(script);
    }
  };

  function navigation() {
    const nav = document.createElement("nav");
    nav.className = "phone-tabs";
    nav.setAttribute("aria-label", "Accesso rapido");
    for (const [page, label, icon] of [["", "Home", "grid"], ["/devices", "Dispositivi", "phone"],
      ["/sessions", "Sessioni", "screen"], ["/account", "Account", "user"]]) {
      const item = document.createElement("a");
      item.href = "/app" + page;
      item.dataset.route = "";
      item.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-${icon}"/></svg>${label}`;
      nav.append(item);
    }
    $("appShell").append(nav);
    const refresh = () => {
      for (const link of nav.children) {
        if (link.pathname === location.pathname) link.setAttribute("aria-current", "page");
        else link.removeAttribute("aria-current");
      }
      nav.querySelector('[href="/app/sessions"]').classList.toggle("live", state.sessions.size > 0);
    };
    const observer = new MutationObserver(refresh);
    for (const id of ["breadcrumbTitle", "sessionCount"]) observer.observe($(id), {childList: true});
    refresh();
    const shade = document.createElement("div");
    shade.className = "phone-shade";
    shade.onclick = () => $("menuButton").click();
    $("sidebar").after(shade);
    document.querySelector('[data-page="devices"] .page-heading p').textContent =
      "Telefono già in elenco? Scegli «Autorizza questo browser» sulla sua scheda.";
  }

  function installControls() {
    if (standalone.matches || navigator.standalone) return;
    const dialog = document.createElement("dialog");
    dialog.className = "phone-install";
    dialog.setAttribute("aria-labelledby", "installTitle");
    dialog.innerHTML = `<img alt="" width="50" height="50" src="/static/console-180.png">
      <h2 id="installTitle">Installa la console</h2>
      <p>Apri RemotePocket dalla schermata Home per controllare i tuoi dispositivi.</p>
      <ol>${apple
        ? "<li>Apri questa pagina in Safari e tocca <b>Condividi</b>.</li><li>Scegli <b>Aggiungi alla schermata Home</b>.</li><li>Se disponibile, attiva <b>Apri come app web</b> e tocca <b>Aggiungi</b>.</li>"
        : "<li>Apri questa pagina in Chrome e tocca il menu <b>⋮</b>.</li><li>Scegli <b>Installa app</b> o <b>Aggiungi a schermata Home</b> e conferma.</li>"}</ol>
      <p class="notice info">Se la console ti chiede di autorizzare il browser, usa la scheda del telefono esistente. Non associarlo di nuovo.</p>
      <form method="dialog"><button class="primary full">Ho capito</button></form>`;
    document.body.append(dialog);
    const buttons = [];
    function add(target) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "install-console";
      button.innerHTML = '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 16V3m-5 8 5 5 5-5M4 15v5h16v-5"/></svg>Installa la console';
      button.onclick = async () => {
        if (promptEvent) {
          const event = promptEvent;
          promptEvent = null;
          try { await event.prompt(); return; } catch { /* Offer browser instructions. */ }
        }
        dialog.showModal();
      };
      target.before(button);
      buttons.push(button);
    }
    add($("loginAndroid"));
    add(document.querySelector(".sidebar-bottom"));
    add(document.querySelector('[data-page="help"] .page-heading').nextElementSibling);
    function installed() {
      for (const button of buttons) button.remove();
      dialog.remove();
    }
    window.addEventListener("appinstalled", installed, {once: true});
    standalone.addEventListener?.("change", event => { if (event.matches) installed(); });
  }
})();
