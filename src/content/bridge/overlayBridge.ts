import { ProviderManager } from "./ProviderManager";



console.log("[Bridge] initializing...");
const providerManager = new ProviderManager();
providerManager.getProvider().start();



window.addEventListener("message", (ev) => {
  const data = ev.data;
  if (!data || data.source !== "movie-time-content") return;

  const provider = providerManager.getProvider();

  // Comandi di controllo playback
  if (data.type === "PLAY") {
    provider.play();
  }

  if (data.type === "PAUSE") {
    provider.pause();
  }

  if (data.type === "SEEK") {
    const timeSec = Number(data.time) || 0;
    provider.seek(timeSec);
  }

  if (data.type === "SET_RATE") {
    const rate = Number(data.rate) || 1.0;
    provider.setPlaybackRate(rate);
  }

  if (data.type === "CLEAR_RATE") {
    provider.setPlaybackRate(1.0);
  }

  // Handshake iniziale: la content script chiede info sul contenuto
  if (data.type === "HELLO_REQUEST") {
    const info = provider.getContentInfo();
    window.postMessage(
      { source: "movie-time-bridge", type: "HELLO_RESPONSE", info },
      "*"
    );
  }
});



function emitTick() {
  const provider = providerManager.getProvider();
  const timeSec = provider.getTime();
  const durationSec = provider.getDuration();
  const paused = provider.isPaused();

  window.postMessage(
    {
      source: "movie-time-bridge",
      type: "TICK",
      time: timeSec,
      paused: paused,
      duration: durationSec,
      isAd: provider.isAdPlaying()
    },
    "*"
  );
}


// Eventi nativi HTML5 per inviare subito i cambi di stato senza attendere il tick periodico
const VIDEO_EVENTS: Array<keyof HTMLMediaElementEventMap> = [
  "play",
  "pause",
  "seeked",
  "durationchange",
];

let boundVideoEl: HTMLVideoElement | null = null;
const onNativeVideoEvent = () => emitTick();

function ensureVideoListeners() {
  const provider = providerManager.getProvider();
  const video = provider.getVideoElement();
  if (video === boundVideoEl) return;

  if (boundVideoEl) {
    VIDEO_EVENTS.forEach((ev) => boundVideoEl!.removeEventListener(ev, onNativeVideoEvent));
  }

  boundVideoEl = video;
  if (boundVideoEl) {
    VIDEO_EVENTS.forEach((ev) => boundVideoEl!.addEventListener(ev, onNativeVideoEvent));
  }
}

ensureVideoListeners();


// Heartbeat player → content (tempo/pausa)
// Usato da videoSync per:
//   - stimare la posizione locale corrente
//   - rilevare azioni manuali (play/pause/seek) dell’utente locale
setInterval(() => {
  ensureVideoListeners();
  emitTick();
}, 500);



console.log("[Bridge] initialized. Active provider:", providerManager.getProvider().name);
