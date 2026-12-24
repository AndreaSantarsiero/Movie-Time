// - Gestisce RTCPeerConnection (solo STUN).
// - Espone metodi per signaling (createOffer/applyRemote).
// - Espone setLocalStream/onRemoteStream per A/V.
// - Espone canale dati "sync" + helper sendSync/onSyncMessage.
// - Espone onRTCConnected per notificare quando la connessione è stabilita.
//

type SyncHandler = (msg: any) => void;
type RTCConnectedHandler = () => void;
type CallClosedHandler = () => void;

let __rtcSingleton: RTCLink | null = null;

let _localStream: MediaStream | null = null;
let _remoteStreamCb: ((s: MediaStream) => void) | null = null;
let _lastRemoteStream: MediaStream | null = null;
const _waiters: Array<(ok: boolean) => void> = [];

const __syncHandlers: SyncHandler[] = [];
const __callClosedHandlers: CallClosedHandler[] = [];

const __rtcConnectedHandlers: RTCConnectedHandler[] = [];
let __rtcHasConnected = false;

// Keepalive & disconnect detection
const KEEPALIVE_INTERVAL_MS = 1500;
const DISCONNECT_TIMEOUT_MS = 5000;

let __keepaliveTimer: number | null = null;
let __disconnectGraceTimer: number | null = null;
let __lastInboundAt = 0;


function stopKeepalive() {
  if (__keepaliveTimer !== null) {
    clearInterval(__keepaliveTimer);
    __keepaliveTimer = null;
  }
  if (__disconnectGraceTimer !== null) {
    clearTimeout(__disconnectGraceTimer);
    __disconnectGraceTimer = null;
  }
  __lastInboundAt = 0;
}


function notifyCallClosedOnce(reason: string) {
  if (!__rtcHasConnected && !__rtcSingleton) return;
  console.log("[RTC] Peer disconnected / call closed:", reason);
  stopKeepalive();

  const handlers = __callClosedHandlers.slice();
  handlers.forEach((fn) => {
    try {
      fn();
    } catch (err) {
      console.error("[RTC] callClosed handler error", err);
    }
  });
}


function startKeepalive() {
  if (__keepaliveTimer !== null) return;
  __lastInboundAt = Date.now();

  __keepaliveTimer = window.setInterval(() => {
    const rtc = __rtcSingleton;
    if (!rtc || !__rtcHasConnected) {
      stopKeepalive();
      return;
    }

    if (!rtc.dc || rtc.dc.readyState !== "open") {
      // Non facciamo scattare il timeout keepalive prima che il DataChannel sia effettivamente aperto
      return;
    }

    try {
      rtc.dc.send(JSON.stringify({ __ch: "sync", type: "KEEPALIVE_PING" }));
    } catch {
      // ignore send error; timeout check below will handle disconnect
    }

    if (__lastInboundAt > 0 && Date.now() - __lastInboundAt >= DISCONNECT_TIMEOUT_MS) {
      notifyCallClosedOnce("keepalive-timeout");
    }
  }, KEEPALIVE_INTERVAL_MS) as unknown as number;
}


// --- API per il canale di sync ---
export function onSyncMessage(fn: SyncHandler): () => void {
  if (typeof fn !== "function") return () => {};
  __syncHandlers.push(fn);
  return () => {
    const idx = __syncHandlers.indexOf(fn);
    if (idx !== -1) __syncHandlers.splice(idx, 1);
  };
}


export function onCallClosed(fn: CallClosedHandler): () => void {
  if (typeof fn !== "function") return () => {};
  __callClosedHandlers.push(fn);
  return () => {
    const idx = __callClosedHandlers.indexOf(fn);
    if (idx !== -1) __callClosedHandlers.splice(idx, 1);
  };
}


export function sendCloseCall() {
  const rtc = __rtcSingleton;
  if (!rtc || !rtc.dc || rtc.dc.readyState !== "open") return;
  const obj = { __ch: "sync", type: "CLOSE_CALL" };
  try {
    rtc.dc.send(JSON.stringify(obj));
  } catch (e) {
    console.warn("[RTC] Failed to send CLOSE_CALL:", e);
  }
}


/** Callback eseguite quando il link WebRTC è "connected" (ICE connected/completed, DC aperto o media remoti ricevuti) */
export function onRTCConnected(fn: RTCConnectedHandler) {
  if (typeof fn !== "function") return;
  __rtcConnectedHandlers.push(fn);

  // Se la connessione è già stata segnalata, chiamiamo subito la callback
  if (__rtcHasConnected) {
    try {
      fn();
    } catch (err) {
      console.error("[RTC] onRTCConnected handler error (late)", err);
    }
  }
}


function notifyRTCConnectedOnce(source: string = "unknown") {
  if (__rtcHasConnected) return;
  __rtcHasConnected = true;

  console.log("[RTC] Connection considered established from", source, "→ notifying handlers");
  for (const fn of __rtcConnectedHandlers) {
    try {
      fn();
    } catch (err) {
      console.error("[RTC] onRTCConnected handler error", err);
    }
  }
}


/** Chiamato dall’overlay quando lo stream locale (fake o reale) è pronto */
export function setLocalStream(stream: MediaStream) {
  _localStream = stream;
  // sveglia eventuali attese (es. waitForLocalStream in content.ts)
  _waiters.splice(0).forEach((cb) => cb(true));

  // se la PC esiste già, attacca subito le tracce
  if (__rtcSingleton && _localStream) {
    _localStream.getTracks().forEach((t) => {
      try {
        __rtcSingleton!.pc.addTrack(t, _localStream as MediaStream);
      } catch {
        // ignore (es. doppia addTrack sulla stessa track)
      }
    });
  }
}


/** Attende la disponibilità dello stream locale (fake o reale) */
export function waitForLocalStream(timeoutMs = 10000): Promise<boolean> {
  if (_localStream) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = window.setTimeout(() => resolve(false), timeoutMs);
    _waiters.push((ok) => {
      clearTimeout(t);
      resolve(ok);
    });
  });
}


/** Registra callback per lo stream remoto */
export function onRemoteStream(cb: (s: MediaStream) => void): () => void {
  _remoteStreamCb = cb;
  if (_lastRemoteStream) cb(_lastRemoteStream);
  return () => {
    if (_remoteStreamCb === cb) {
      _remoteStreamCb = null;
    }
  };
}


/** Accesso al singleton RTCLink (se già creato) */
export function getSingletonRTC() {
  return __rtcSingleton;
}


/**
 * Chiude e azzera completamente lo stato della connessione WebRTC corrente,
 * permettendo di avviare una nuova chiamata nello stesso tab senza reload.
 */
export function resetRTC() {
  stopKeepalive();

  const rtc = __rtcSingleton;
  if (rtc) {
    try {
      if (rtc.dc) {
        rtc.dc.onopen = null;
        rtc.dc.onclose = null;
        rtc.dc.onerror = null;
        rtc.dc.onmessage = null;
        if (rtc.dc.readyState === "open" || rtc.dc.readyState === "connecting") {
          rtc.dc.close();
        }
        rtc.dc = null;
      }
    } catch { }

    try {
      if (rtc.pc) {
        rtc.pc.ontrack = null;
        rtc.pc.oniceconnectionstatechange = null;
        rtc.pc.ondatachannel = null;
        rtc.pc.getSenders().forEach((s) => {
          try {
            s.track?.stop();
          } catch { }
        });
        if (rtc.pc.signalingState !== "closed") {
          rtc.pc.close();
        }
      }
    } catch { }
  }

  __rtcSingleton = null;
  __rtcHasConnected = false;
  _localStream = null;
  _lastRemoteStream = null;
  _remoteStreamCb = null;
  _waiters.splice(0).forEach((cb) => cb(false));

  console.log("[RTC] Connection state reset");
}


/** Helper di invio sul DataChannel "sync" */
export function sendSync(payload: any) {
  const rtc = __rtcSingleton;
  if (!rtc || !rtc.dc || rtc.dc.readyState !== "open") return;

  const obj = { __ch: "sync", ...payload };

  try {
    rtc.dc.send(JSON.stringify(obj));
  } catch (e) {
    console.warn("[RTC] Failed to send on DC:", e);
  }
}




// --- Implementazione RTCPeerConnection / DataChannel ---
export class RTCLink {

  public pc: RTCPeerConnection;
  public dc: RTCDataChannel | null = null;

  private appliedOffer = false;
  private appliedAnswer = false;

  private remoteStream: MediaStream;


  constructor() {
    // Crea singleton
    __rtcSingleton = this;

    this.pc = new RTCPeerConnection({
      iceServers: [
        {
          urls: [
            "stun:stun.l.google.com:19302",
            "stun:stun1.l.google.com:19302",
            "stun:stun2.l.google.com:19302",
          ],
        },
      ],
    });

    this.remoteStream = new MediaStream();

    // Media: in arrivo
    this.pc.ontrack = (ev) => {
      console.log("[RTC] ontrack received:", ev.track.kind);
      if (ev.streams && ev.streams[0]) {
        this.remoteStream = ev.streams[0];
      } else {
        this.remoteStream.addTrack(ev.track);
      }
      _lastRemoteStream = this.remoteStream;
      if (_remoteStreamCb) _remoteStreamCb(this.remoteStream);

      // Se stiamo già ricevendo media remoti, consideriamo la connessione operativa
      notifyRTCConnectedOnce("remote-track");
    };

    // Media: in uscita
    if (_localStream) {
      _localStream
        .getTracks()
        .forEach((t) => this.pc.addTrack(t, _localStream as MediaStream));
    }

    // ICE logging + notifica connessione / disconnessione
    this.pc.oniceconnectionstatechange = () => {
      const state = this.pc.iceConnectionState;
      console.log("[RTC] ICE state:", state);

      if (state === "connected" || state === "completed") {
        if (__disconnectGraceTimer !== null) {
          clearTimeout(__disconnectGraceTimer);
          __disconnectGraceTimer = null;
        }
        __lastInboundAt = Date.now();
        notifyRTCConnectedOnce("ice-connection-state");
      } else if (state === "disconnected" && __rtcHasConnected) {
        if (__disconnectGraceTimer === null) {
          __disconnectGraceTimer = window.setTimeout(() => {
            __disconnectGraceTimer = null;
            const current = this.pc.iceConnectionState;
            if (current === "disconnected" || current === "failed" || current === "closed") {
              notifyCallClosedOnce(`ice-${current}-timeout`);
            }
          }, DISCONNECT_TIMEOUT_MS) as unknown as number;
        }
      } else if (state === "failed" && __rtcHasConnected) {
        notifyCallClosedOnce("ice-failed");
      }
    };

    // DataChannel lato callee
    this.pc.ondatachannel = (ev) => {
      if (ev.channel.label === "sync") {
        this.attachDc(ev.channel);
      } else {
        console.log("[RTC] Unknown data channel:", ev.channel.label);
      }
    };
  }


  private attachDc(dc: RTCDataChannel) {
    this.dc = dc;
    this.dc.onopen = () => {
      console.log("[RTC] DataChannel 'sync' open");
      __lastInboundAt = Date.now();
      startKeepalive();
      // Quando il DC è open, la connessione è operativa: notifichiamo eventuali listener
      notifyRTCConnectedOnce("datachannel-open");
    };
    this.dc.onclose = () => {
      console.log("[RTC] DataChannel 'sync' close");
      if (__rtcHasConnected) {
        notifyCallClosedOnce("datachannel-close");
      }
    };
    this.dc.onerror = (e) => console.error("[RTC] DataChannel error", e);
    this.dc.onmessage = (e) => {
      __lastInboundAt = Date.now();
      try {
        const obj = JSON.parse(e.data);
        if (!obj || obj.__ch !== "sync") {
          console.log("[RTC] DC message (ignored non-sync):", obj);
          return;
        }

        if (obj.type === "KEEPALIVE_PING") {
          if (this.dc && this.dc.readyState === "open") {
            try {
              this.dc.send(JSON.stringify({ __ch: "sync", type: "KEEPALIVE_PONG" }));
            } catch { }
          }
          return;
        }

        if (obj.type === "KEEPALIVE_PONG") {
          return;
        }

        if (obj.type === "CLOSE_CALL") {
          notifyCallClosedOnce("remote-close-call");
          return;
        }

        __syncHandlers.forEach((fn) => {
          try {
            fn(obj);
          } catch (err) {
            console.error("[RTC] sync handler error", err);
          }
        });

      } catch {
        console.log("[RTC] DC (text) message:", e.data);
      }
    };
  }


  /** Crea un'offerta e apre il DataChannel "sync" lato caller */
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    // DC lato caller
    if (!this.dc) {
      const dc = this.pc.createDataChannel("sync");
      this.attachDc(dc);
    }

    // Assicura tracce locali presenti (fake o reali, se disponibili al momento)
    if (_localStream) {
      _localStream.getTracks().forEach((t) => {
        try {
          this.pc.addTrack(t, _localStream as MediaStream);
        } catch {
          // ignore doppie addTrack
        }
      });
    }

    const offer = await this.pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: true,
    } as any);
    await this.pc.setLocalDescription(offer);

    // Attendi ICE gathering completo per SDP più compatto
    await new Promise<void>((res) => {
      if (this.pc.iceGatheringState === "complete") return res();
      const onState = () => {
        if (this.pc.iceGatheringState === "complete") {
          this.pc.removeEventListener("icegatheringstatechange", onState as any);
          res();
        }
      };
      this.pc.addEventListener("icegatheringstatechange", onState as any);
      // timeout di sicurezza
      setTimeout(() => res(), 3000);
    });

    return this.pc.localDescription as RTCSessionDescriptionInit;
  }


  /** Applica un SDP remoto. Se è un'offerta, restituisce l'answer. */
  async applyRemote(
    desc: RTCSessionDescriptionInit
  ): Promise<RTCSessionDescriptionInit | void> {
    if (!desc || !desc.type) throw new Error("Invalid remote description");

    if (desc.type === "offer") {
      if (this.appliedOffer) {
        console.warn("[RTC] Duplicate OFFER ignored");
      } else {
        await this.pc.setRemoteDescription(desc);
        this.appliedOffer = true;
      }

      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);

      // Attendi ICE gathering
      await new Promise<void>((res) => {
        if (this.pc.iceGatheringState === "complete") return res();
        const onState = () => {
          if (this.pc.iceGatheringState === "complete") {
            this.pc.removeEventListener("icegatheringstatechange", onState as any);
            res();
          }
        };
        this.pc.addEventListener("icegatheringstatechange", onState as any);
        setTimeout(() => res(), 3000);
      });

      return this.pc.localDescription as RTCSessionDescriptionInit;
    } else {
      // answer
      if (this.appliedAnswer) {
        console.warn("[RTC] Duplicate ANSWER ignored");
        return;
      }
      await this.pc.setRemoteDescription(desc);
      this.appliedAnswer = true;
    }
  }
}



/** Factory singleton */
export function ensureRTC(): RTCLink {
  if (!__rtcSingleton) __rtcSingleton = new RTCLink();
  return __rtcSingleton;
}
