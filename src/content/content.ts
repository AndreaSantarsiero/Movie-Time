import { RTCLink, getSingletonRTC, waitForLocalStream, onRTCConnected, onCallClosed, resetRTC } from "./webrtc";
import { setupVideoSync } from "./videoSync";
import { createOverlay, startOverlayVideoChat } from "./overlay";
import { ProviderManager } from "./bridge/ProviderManager";

let __relocationSetupDone = false;
let __bridgeInjected = false;
let __videoSyncSetupDone = false;
let __rtcConnectedHandlerDone = false;
const providerManager = new ProviderManager();

console.log("[Content] Loaded start (lazy mode)");



/**
 * 1) PING handler: PRIMA di tutto
 */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "PING") {
    console.log("[Content] PING → PONG");
    sendResponse({ pong: true });
  }
});



/**
 * 2) Signaling WebRTC (CREATE_SESSION / CONNECT_SESSION / APPLY_ANSWER)
 *    Handler anticipato: deve rispondere anche se il resto del setup fallisce.
 */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !["CREATE_SESSION", "CONNECT_SESSION", "APPLY_ANSWER"].includes(msg.type)) {
    return; // ignoriamo altri messaggi qui
  }

  const provider = providerManager.getProvider();

  // Generic/Streaming providers: Must have an actual video element to be worth syncing
  if (["generic", "streaming_platform"].includes(provider.name)) {
    if (!provider.getVideoElement()) {
      return;
    }
  }

  // Specific providers: Reliance on isApplicable() is usually enough
  if (provider.name === "generic" && !provider.isApplicable()) {
    return;
  }

  console.log("[Content] Message from BG (early handler):", msg, "Provider:", provider.name);


  (async () => {
    try {
      // Lazy initialization: crea bridge, overlay, fake media e sync solo quando parte una sessione
      ensureSessionInitialized();

      // CREATE_SESSION
      if (msg.type === "CREATE_SESSION") {
        const rtc = getSingletonRTC() ?? new RTCLink();
        console.log("[Content] Creating offer...");
        await waitForLocalStream(10000);
        const offer = await rtc.createOffer();
        console.log("[Content] Offer created:", offer?.type);
        sendResponse({ offer });
        return;
      }

      // CONNECT_SESSION (genera l’answer a partire dall’offerta ricevuta)
      if (msg.type === "CONNECT_SESSION") {
        const rtc = getSingletonRTC() ?? new RTCLink();
        const offerObj = typeof msg.offer === "string" ? JSON.parse(msg.offer) : msg.offer;
        console.log("[Content] Applying remote offer & creating answer...");
        await waitForLocalStream(10000);
        const answer = await rtc.applyRemote(offerObj);
        console.log("[Content] Answer ready");
        sendResponse({ answer });
        return;
      }

      // APPLY_ANSWER (lato caller)
      if (msg.type === "APPLY_ANSWER") {
        const rtc = getSingletonRTC() ?? new RTCLink();
        const ansObj = typeof msg.answer === "string" ? JSON.parse(msg.answer) : msg.answer;
        console.log("[Content] Applying remote answer...");
        await rtc.applyRemote(ansObj);
        console.log("[Content] Answer applied");
        sendResponse({ ok: true });
        return;
      }
    } catch (err: any) {
      console.error("[Content] Signaling error:", err);
      sendResponse({ error: err?.message ?? String(err) });
    }
  })();

  // IMPORTANTISSIMO: porta aperta SUBITO
  return true;
});



/**
 * Mostra l'overlay (se esiste ancora) – chiamato quando la connessione è pronta
 */
function showOverlayIfPresent() {
  try {
    let overlayEl = document.getElementById("movie-time-overlay");
    if (!overlayEl) {
      console.warn("[Content] showOverlayIfPresent: overlay element not found, trying to recreate");
      try {
        __relocationSetupDone = false;
        createOverlay();
        setupOverlayRelocation();
      } catch (e) {
        console.error("[Content] Failed to recreate overlay:", e);
        return;
      }
      overlayEl = document.getElementById("movie-time-overlay");
      if (!overlayEl) {
        console.warn("[Content] showOverlayIfPresent: overlay element still not found after recreate");
        return;
      }
    }
    if (!overlayEl.isConnected) {
      // l'utente potrebbe averlo rimosso (tasto ❌), in quel caso rispettiamo la scelta
      console.log("[Content] showOverlayIfPresent: overlay not connected to DOM, skipping");
      return;
    }

    // rimuovi l'hide iniziale
    overlayEl.style.display = "";
    console.log("[Content] Overlay made visible after RTC connection");
  } catch (e) {
    console.error("[Content] Failed to show overlay:", e);
  }
}



/**
 * 3) Init lazy della sessione (bridge / overlay / fake media / videosync)
 *    - eseguito solo quando parte una sessione di signaling, oppure per
 *    ricreare l'overlay alla seconda chiamata nello stesso tab senza reload.
 */
function ensureSessionInitialized() {
  if (!__bridgeInjected) {
    __bridgeInjected = true;
    try {
      console.log("[Content] Registering tab");
      chrome.runtime.sendMessage({ type: "REGISTER_TAB" });
    } catch (e) {
      console.error("[Content] Failed to register tab:", e);
    }

    // Inietta bridge per Player API (contesto pagina)
    try {
      const s = document.createElement("script");
      s.src = chrome.runtime.getURL("overlayBridge.js");
      (document.head || document.documentElement).appendChild(s);
      s.remove();
      console.log("[Content] overlayBridge injected");
    } catch (e) {
      console.error("[Content] Failed to inject overlayBridge:", e);
      __bridgeInjected = false;
    }
  }

  // Overlay UI (creato o ricreato nascosto finché non c'è una connessione RTC)
  try {
    let overlayEl = document.getElementById("movie-time-overlay");
    if (!overlayEl) {
      __relocationSetupDone = false;
      createOverlay();
      setupOverlayRelocation();
      overlayEl = document.getElementById("movie-time-overlay");
    } else {
      setupOverlayRelocation();
    }

    if (overlayEl && !__rtcConnectedHandlerDone) {
      overlayEl.style.display = "none";
      console.log("[Content] Overlay created and initially hidden");
    } else if (overlayEl && getSingletonRTC() == null) {
      // Seconda chiamata nello stesso tab: teniamo l'overlay nascosto finché non si connette
      overlayEl.style.display = "none";
    } else if (!overlayEl) {
      console.warn("[Content] Overlay element not found right after createOverlay");
    }
  } catch (e) {
    console.error("[Content] Overlay failed:", e);
  }

  // Video sync (bridge page<->content + protocollo) - registrato una sola volta
  if (!__videoSyncSetupDone) {
    __videoSyncSetupDone = true;
    try {
      setupVideoSync();
      console.log("[Content] VideoSync set up");
    } catch (e) {
      console.error("[Content] VideoSync failed:", e);
      __videoSyncSetupDone = false;
    }
  }

  // Quando la connessione RTC viene considerata "stabilita", mostriamo l'overlay
  // e passiamo dai media finti ai media reali (se disponibili).
  if (!__rtcConnectedHandlerDone) {
    __rtcConnectedHandlerDone = true;
    onRTCConnected(() => {
      console.log("[Content] onRTCConnected → show overlay + start real video chat");
      showOverlayIfPresent();

      // Avvia la richiesta di webcam/microfono reali + replaceTrack
      startOverlayVideoChat().catch((err) => {
        console.error("[Content] Failed to start overlay video chat:", err);
      });
    });
  }
}



/**
 * Chiusura chiamata da parte del peer remoto:
 * rimuovere overlay, ripulire media, resettare tutto.
 */
onCallClosed(() => {
  console.log("[Content] Remote CLOSE_CALL received → closing overlay and resetting state");

  const overlayEl = document.getElementById("movie-time-overlay");
  if (overlayEl && overlayEl.isConnected) {
    try {
      overlayEl.remove();
    } catch { }
  }

  // chiudi PeerConnection e resetta lo stato RTC
  resetRTC();

  // reset integrale dello stato dell'estensione, come su reload tab
  try {
    chrome.runtime.sendMessage({ type: "RESET_STATE" });
  } catch { }
});



/**
 * —— Overlay relocation per il fullscreen ——
 * Mantiene l'overlay visibile anche quando il player entra in fullscreen,
 * spostandolo dentro document.fullscreenElement e rimettendolo nel parent di default all'uscita.
 *
 * Se però l'overlay viene rimosso dal DOM (es. tasto ❌ nell'overlay),
 * NON viene più ricreato: consideriamo la chiamata chiusa definitivamente.
 */
function setupOverlayRelocation() {
  if (__relocationSetupDone) return;
  __relocationSetupDone = true;

  function getDefaultOverlayParent(): HTMLElement {
    // Non usiamo #appMountPoint (root React di Netflix): nella navigazione home <-> watch
    // Netflix può rimuovere i nodi figli iniettati dentro al proprio container.
    // `document.body` è sicuro ovunque; in fullscreen spostiamo dentro `document.fullscreenElement`.
    return document.body || document.documentElement;
  }

  function getOverlayEl(): HTMLElement | null {
    return document.getElementById("movie-time-overlay") as HTMLElement | null;
  }

  const defaultParent = getDefaultOverlayParent();
  const overlayEl = getOverlayEl();
  if (!overlayEl) {
    __relocationSetupDone = false;
    return;
  }

  if (!overlayEl.isConnected) {
    defaultParent.appendChild(overlayEl);
  }

  function relocateOverlayForFullscreen() {
    // Se l'overlay è stato rimosso (es. tasto ❌), NON lo resuscitiamo
    if (!overlayEl || !overlayEl.isConnected) {
      return;
    }

    const fsEl = document.fullscreenElement as HTMLElement | null;
    const shouldBeParent = fsEl || defaultParent;

    if (overlayEl.parentElement !== shouldBeParent) {
      shouldBeParent.appendChild(overlayEl);
    }
  }

  document.addEventListener("fullscreenchange", relocateOverlayForFullscreen);
  relocateOverlayForFullscreen();

  const overlayObserver = new MutationObserver(() => {
    // Se l'overlay non è più connesso al DOM, assumiamo che sia stato chiuso
    // intenzionalmente: smettiamo di osservare e NON lo ricreiamo.
    if (!overlayEl || !overlayEl.isConnected) {
      overlayObserver.disconnect();
      document.removeEventListener("fullscreenchange", relocateOverlayForFullscreen);
      return;
    }

    const fsEl = document.fullscreenElement as HTMLElement | null;
    const shouldBeParent = fsEl || defaultParent;

    if (overlayEl.parentElement !== shouldBeParent) {
      shouldBeParent.appendChild(overlayEl);
    }
  });

  overlayObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}
