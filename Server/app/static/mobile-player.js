// Mobile-only UI. Reuse the active session, authenticated command path and original image.
(() => {
  "use strict";
  const page = document.querySelector('[data-page="sessions"]');
  const shell = page.querySelector(".screen-shell"), stage = $("remoteScreen");
  let image = $("screenImage");
  const field = $("textInput"), viewport = window.visualViewport;
  const icon = path => `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
  const expand = icon("M4 9V4h5M15 4h5v5M4 15v5h5m6 0h5v-5");
  const dots = icon("M5 12h.2m6.8 0h.2m6.8 0h.2");
  const keyboard = icon("M2 5h20v14H2zM5 9h1m3 0h1m3 0h1m3 0h1M5 12h1m3 0h1m3 0h1m3 0h1M8 16h8");
  const touchpad = icon("M4 4h16v16H4zM4 15h16m-8 0v5M9 8l5 2-3 2z");
  const tools = icon("M5 7h14M5 17h14M9 4v6m6 4v6");
  stage.insertAdjacentHTML("beforebegin", `
    <button id="phoneExpand" hidden>${expand} Tutto schermo</button>
    <div class="phone-head">
      <button id="phoneReduce" aria-label="Riduci e torna alle sessioni">${icon("m5 9 7 7 7-7")}</button>
      <div><strong id="phoneName"></strong><small id="phonePath"></small></div>
      <button id="phoneZoom" aria-label="Ripristina zoom" hidden></button>
      <button id="phoneEnd">Chiudi</button>
    </div>`);
  stage.insertAdjacentHTML("beforeend", `<span id="phoneCursor" aria-hidden="true" hidden></span>`);
  shell.insertAdjacentHTML("beforeend", `
    <div class="phone-dock" role="group" aria-label="Comandi remoti">
      <button data-phone-action="BACK" aria-label="Indietro">${icon("M16 5 6 12l10 7z")}</button>
      <button data-phone-action="HOME" aria-label="Home">${icon("M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0")}</button>
      <button data-phone-action="RECENTS" aria-label="App recenti">${icon("M5 5h14v14H5z")}</button>
      <button id="phoneWake" data-phone-action="WAKE_SCREEN" aria-label="Risveglia" hidden><svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><use href="#wakeIcon"/></svg></button>
      <button id="phoneType" aria-label="Tastiera" aria-pressed="false">${keyboard}</button>
      <button id="phonePad" aria-label="Touchpad" aria-pressed="false">${touchpad}</button>
      <button id="phoneOptions" aria-label="Opzioni schermo" aria-expanded="false" aria-controls="phoneTools">${tools}</button>
    </div>
    <div id="phoneTools" hidden>
      <p>Tocca o scorri con un dito. Usa due dita per ingrandire o spostare l’immagine. In modalità touchpad, trascina il puntatore e tocca per selezionare.</p>
      <button id="phoneFull">${expand} <span>Espandi nel browser</span></button>
      <button id="phoneHide">${icon("M3 4h18v16H3zM4 15h16")} Nascondi barre</button>
    </div>
    <button id="phoneReveal" aria-label="Mostra comandi">${dots}</button>
    <div id="phoneHint" role="status" hidden></div>`);

  let active, minimized, geometry, hintTimeout;
  let pad = false, typing = false, scale = 1, dx = 0, dy = 0;
  let cursorX = 0, cursorY = 0;
  const pointers = new Map();
  let start, pinch;
  const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
  const selected = () => state.sessions.get(state.activeSessionId);
  const live = () => active && active === selected() && !active.closing && active.e2ee?.ready &&
    !page.hidden && !$("appShell").hidden && !image.hidden && !document.hidden;
  function hint(message) {
    clearTimeout(hintTimeout);
    $("phoneHint").textContent = message;
    $("phoneHint").hidden = false;
    hintTimeout = setTimeout(() => { $("phoneHint").hidden = true; }, 2500);
  }
  function options(show) {
    $("phoneTools").hidden = !show;
    $("phoneOptions").setAttribute("aria-expanded", String(show));
  }
  function type(show) {
    typing = show;
    options(false);
    shell.classList.toggle("phone-typing", show);
    $("phoneType").setAttribute("aria-pressed", String(show));
    if (show) field.focus({preventScroll: true});
    else field.blur();
  }
  function togglePad(enabled) {
    pad = enabled;
    $("phonePad").setAttribute("aria-pressed", String(enabled));
    $("phoneCursor").hidden = !enabled;
    if (pad) moveCursor(stage.clientWidth / 2, stage.clientHeight / 2);
  }
  function updatePath() {
    if (!active) return;
    const route = $("connectionRoute").textContent, rtt = $("connectionRtt").textContent;
    $("phonePath").textContent = displayNotice(active) || [route, rtt].filter(s => s && s !== "—").join(" · ") || "Canale verificato";
  }
  const routeObserver = new MutationObserver(updatePath);
  for (const id of ["connectionRoute", "connectionRtt", "frameInfo"]) routeObserver.observe($(id), {childList: true});

  // Keep the keyboard and safe areas outside the remote image on iOS and Android.
  function fit() {
    if (!active) return;
    if (viewport && viewport.scale === 1 && document.fullscreenElement !== shell) {
      shell.style.height = viewport.height + "px";
      shell.style.top = viewport.offsetTop + "px";
    } else {
      shell.style.height = shell.style.top = "";
    }
  }
  viewport?.addEventListener("resize", fit);
  viewport?.addEventListener("scroll", fit);
  function reset() {
    cancel();
    scale = 1;
    dx = dy = 0;
    image.style.transform = "";
    $("phoneZoom").hidden = true;
    if (pad) moveCursor(stage.clientWidth / 2, stage.clientHeight / 2);
  }
  const resize = new ResizeObserver(() => { if (active) reset(); });
  resize.observe(stage);
  resize.observe(image);
  resize.observe($("screenVideo"));
  function leave() {
    if (!active) return;
    if (document.fullscreenElement === shell) document.exitFullscreen().catch(() => {});
    active = null;
    type(false);
    field.value = "";
    togglePad(false);
    reset();
    $("phoneHint").hidden = true;
    shell.style.height = shell.style.top = "";
    shell.classList.remove("phone-player", "phone-bare");
    document.body.classList.remove("phone-playing");
    $("phoneExpand").hidden = true;
  }
  function sync() {
    const session = selected();
    $("phoneWake").hidden = $("wakeScreen").hidden;
    if (session !== minimized) minimized = null;
    if (active && (session !== active || !live())) leave();
    image = session?.video ? $("screenVideo") : $("screenImage");
    const available = !page.hidden && !$("appShell").hidden && !image.hidden && !session?.closing &&
      session?.e2ee?.ready && (session.lastFrameUrl || session.stream) && session.frameWidth && session.frameHeight;
    $("phoneExpand").hidden = !available || minimized !== session;
    if (!available || minimized === session || document.hidden) return;
    if (!active) {
      active = session;
      cancelScreenGesture();
      document.body.classList.add("phone-playing");
      shell.classList.add("phone-player");
      $("phoneName").textContent = state.devices.find(d => d.id === session.deviceId)?.name || session.deviceId;
      geometry = "";
      updatePath();
      fit();
      $("phoneReduce").focus({preventScroll: true});
    }
    const size = session.frameWidth + "x" + session.frameHeight;
    if (size !== geometry) {geometry = size; reset();}
  }
  const changes = new MutationObserver(sync);
  for (const node of [page, $("appShell"), image, $("screenVideo")]) changes.observe(node, {attributeFilter: ["hidden", "src"]});
  changes.observe($("sessionTabs"), {childList: true});
  document.addEventListener("visibilitychange", () => {cancel(); if (!document.hidden) sync();});
  window.addEventListener("pagehide", leave);

  function reduce() {
    minimized = active;
    leave();
    sync();
    $("phoneExpand").focus({preventScroll: true});
    $("phoneExpand").scrollIntoView({block: "nearest"});
  }
  function fullscreen() {
    if (!active || !shell.requestFullscreen || !document.fullscreenEnabled) return;
    const request = document.fullscreenElement === shell ? document.exitFullscreen() : shell.requestFullscreen();
    request.catch(() => { if (active) hint("Vista a schermo intero nella pagina"); });
  }
  $("phoneFull").hidden = !document.fullscreenEnabled || !shell.requestFullscreen ||
    window.matchMedia("(display-mode: standalone)").matches || !!navigator.standalone;
  document.addEventListener("fullscreenchange", () => {
    $("phoneFull").querySelector("span").textContent = document.fullscreenElement === shell
      ? "Mostra il browser" : "Espandi nel browser";
    fit();
  });
  $("phoneExpand").onclick = () => { minimized = null; sync(); fullscreen(); };
  $("phoneReduce").onclick = reduce;
  $("phoneEnd").onclick = () => { if (live()) $("endSessionButton").click(); };
  $("phoneFull").onclick = () => {options(false); fullscreen();};
  $("phoneOptions").onclick = () => {
    const show = $("phoneTools").hidden;
    type(false);
    options(show);
  };
  $("phoneHide").onclick = () => {
    options(false);
    shell.classList.add("phone-bare");
    $("phoneReveal").focus({preventScroll: true});
  };
  $("phoneReveal").onclick = () => shell.classList.remove("phone-bare");
  $("phoneType").onclick = () => type(!typing);
  $("phonePad").onclick = () => {
    type(false);
    togglePad(!pad);
    hint(pad ? "Touchpad · Muovi il puntatore e tocca" : "Tocco diretto");
  };
  $("phoneZoom").onclick = reset;
  shell.querySelectorAll("[data-phone-action]").forEach(button => {
    button.onclick = () => {
      if (!live()) return;
      type(false);
      shell.querySelector(`[data-action="${button.dataset.phoneAction}"]`).click();
    };
  });
  shell.addEventListener("keydown", event => {
    if (!active || event.key !== "Escape" || document.fullscreenElement) return;
    if (typing) type(false);
    else if (!$("phoneTools").hidden) options(false);
    else if (shell.classList.contains("phone-bare")) shell.classList.remove("phone-bare");
    else reduce();
  });
  function sendText(event) {
    if (!active) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (live() && field.value && sendWs({type: "input_text", sessionId: active.sessionId, text: field.value})) {
      field.value = "";
      type(false);
    }
  }
  $("remoteTextForm").addEventListener("submit", sendText, true);
  $("sendTextButton").addEventListener("click", sendText, true);

  // Gesture coordinates are local to the visible stage. A second finger always
  // cancels remote input, even if it is lifted before the first finger.
  function cancel() {
    start = pinch = null;
    pointers.clear();
  }
  function position(event) {
    const rect = stage.getBoundingClientRect();
    return {x: event.clientX - rect.left, y: event.clientY - rect.top};
  }
  function moveCursor(x, y) {
    const bounds = image.getBoundingClientRect(), box = stage.getBoundingClientRect();
    cursorX = clamp(x, Math.max(0, bounds.left - box.left), Math.min(box.width, bounds.right - box.left) - 1);
    cursorY = clamp(y, Math.max(0, bounds.top - box.top), Math.min(box.height, bounds.bottom - box.top) - 1);
    $("phoneCursor").style.transform = `translate(${cursorX}px,${cursorY}px)`;
  }
  function pair() {
    const [a, b] = pointers.values();
    return {x: (a.x + b.x - stage.clientWidth) / 2, y: (a.y + b.y - stage.clientHeight) / 2,
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))};
  }
  function zoom() {
    const point = pair();
    scale = clamp(pinch.scale * point.distance / pinch.distance, 1, 4);
    const limitX = Math.max(0, (image.offsetWidth * scale - stage.clientWidth) / 2);
    const limitY = Math.max(0, (image.offsetHeight * scale - stage.clientHeight) / 2);
    dx = clamp(point.x - (pinch.x - pinch.dx) * scale / pinch.scale, -limitX, limitX);
    dy = clamp(point.y - (pinch.y - pinch.dy) * scale / pinch.scale, -limitY, limitY);
    image.style.transform = `translate(${dx}px,${dy}px) scale(${scale})`;
    $("phoneZoom").hidden = scale === 1;
    $("phoneZoom").textContent = Math.round(scale * 100) + "%";
    if (pad) moveCursor(cursorX, cursorY);
  }
  // Capture before the original image listeners only in the immersive view.
  function listen(type, handle) {
    stage.addEventListener(type, event => {
      if (!active) return;
      event.stopImmediatePropagation();
      if (event.cancelable) event.preventDefault();
      if (live()) handle(event);
      else cancel();
    }, true);
  }
  listen("pointerdown", event => {
    if (event.button !== 0) return;
    if (typing || !$("phoneTools").hidden) {type(false); cancel(); return;}
    if (!pointers.size && !pad && event.target !== image) return;
    stage.setPointerCapture(event.pointerId);
    const point = position(event);
    pointers.set(event.pointerId, point);
    if (pointers.size === 1 && event.isPrimary) {
      start = {point, ws: state.ws, time: event.timeStamp, rect: image.getBoundingClientRect(),
        width: active.frameWidth, height: active.frameHeight, cursorX, cursorY, pad, moved: false};
      start.from = screenPoint(event, start);
    } else {
      start = null;
      pinch = pointers.size === 2 ? {...pair(), scale, dx, dy} : null;
    }
  });
  listen("pointermove", event => {
    if (!pointers.has(event.pointerId)) return;
    const point = position(event);
    pointers.set(event.pointerId, point);
    if (pinch && pointers.size === 2) {zoom(); return;}
    if (!start) return;
    const x = point.x - start.point.x, y = point.y - start.point.y;
    if (Math.hypot(x, y) >= 8) start.moved = true;
    if (pad && start.moved) moveCursor(start.cursorX + x, start.cursorY + y);
  });
  listen("pointerup", event => {
    if (!pointers.delete(event.pointerId)) return;
    const gesture = start;
    start = pinch = null;
    if (!gesture || pointers.size || state.ws !== gesture.ws || pad !== gesture.pad ||
        active.frameWidth !== gesture.width || active.frameHeight !== gesture.height) return;
    const rect = image.getBoundingClientRect();
    if (["left", "top", "width", "height"].some(key => gesture.rect[key] !== rect[key])) return;
    const point = position(event), sessionId = active.sessionId;
    const dragged = Math.hypot(point.x - gesture.point.x, point.y - gesture.point.y) >= 8;
    if (dragged && !pad) {
      sendWs({type: "input_swipe", sessionId, from: gesture.from, to: screenPoint(event, gesture),
        durationMs: clamp(Math.round(event.timeStamp - gesture.time), 80, 10000)});
    } else if (!dragged && !gesture.moved) {
      const box = stage.getBoundingClientRect();
      const target = pad ? {clientX: box.left + cursorX, clientY: box.top + cursorY} : event;
      sendWs({type: "input_tap", sessionId, ...screenPoint(target, gesture),
        screenWidth: gesture.width, screenHeight: gesture.height});
    }
  });
  listen("pointercancel", cancel);
  listen("lostpointercapture", event => { if (pointers.has(event.pointerId)) cancel(); });
  sync();
})();
