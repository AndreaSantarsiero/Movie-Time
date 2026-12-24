// Self-NAT-diagnostic basato esclusivamente su STUN / ICE.
// Obiettivo: capire quanto la rete locale è favorevole a P2P via UDP hole punching,
// restituendo un esito ad alta sintesi per la UI del popup:
//
//   - "GREEN"  → Cone NAT / Endpoint-Independent (alta probabilità di successo)
//   - "YELLOW" → Test parziale / ambiguo (potrebbe funzionare, non garantito)
//   - "RED"    → NAT simmetrico o STUN/UDP bloccato (molto improbabile senza TURN)
//   - "ERROR"  → Test non riuscito / nessuna risposta STUN
//
// Strategia RFC 5780-style in una singola RTCPeerConnection:
//   - interroghiamo server STUN di provider/IP diversi (Google + Cloudflare);
//   - filtriamo solo candidati UDP di tipo `srflx`;
//   - separiamo IPv4 e IPv6 (un dual-stack v4+v6 NON è multi-NAT!);
//   - raggruppiamo i candidati IPv4 per socket locale (`relatedAddress:relatedPort`);
//   - se dallo stesso socket locale otteniamo porte pubbliche o IPv4 diversi
//     verso server STUN diversi → NAT simmetrico (RED).

export type NatOutcome = "GREEN" | "YELLOW" | "RED" | "ERROR";

export type NatBehavior =
  | "ENDPOINT_INDEPENDENT"          // cone-like, molto friendly (stessa ip:port su più STUN)
  | "ADDRESS_OR_PORT_DEPENDENT"     // ambiguo / parziale (es. un solo STUN o interfacce non distinguibili)
  | "SYMMETRIC_OR_MULTIPLE_NAT"     // NAT simmetrico (porte o IPv4 pubblici diversi sullo stesso socket locale)
  | "UNKNOWN";


export interface NatSample {
  stunUrl: string;
  attemptIndex: number;
  publicIp?: string;
  publicPort?: number;
  family?: "ipv4" | "ipv6";
  relatedAddress?: string;
  relatedPort?: number;
  rawCandidates: string[];
  durationMs: number;
}


export interface NatMetrics {
  totalSamples: number;
  successfulSamples: number;
  successRatio: number;

  distinctPublicIps: number;
  sameIpRatio: number;

  distinctMappings: number;
  portStabilityScore: number;

  distinctStunUrls: number;
  hasIpv6: boolean;
  stunErrorCount: number;

  hasMultiNatSymptoms: boolean;
  hasSymmetricSymptoms: boolean;

  approxDurationMs: number;
}


export interface NatTestResult {
  outcome: NatOutcome;
  natBehavior: NatBehavior;
  reason: string;
  warnings: string[];
  metrics: NatMetrics;
  samples: NatSample[];
}


export interface NatTestOptions {
  perRoundTimeoutMs?: number;
  stunUrls?: string[];
  samplesPerServer?: number;
}


interface SrflxInfo {
  ip: string;
  port: number;
  family: "ipv4" | "ipv6";
  protocol: string;
  relatedAddress: string;
  relatedPort: number;
}



// -------------------------------
// Utility: parsing candidati srflx
// -------------------------------

function parseSrflx(candidateInit: RTCIceCandidateInit): SrflxInfo | null {
  const c = candidateInit.candidate || "";

  // Parsing stringa SDP per estrarre in modo affidabile anche protocollo e raddr/rport:
  // candidate:<foundation> <comp> <transport> <priority> <ip> <port> typ srflx [raddr <ip>] [rport <port>] ...
  const m = c.match(
    /candidate:\S+\s+\d+\s+(\w+)\s+\d+\s+([0-9a-fA-F\.:]+)\s+(\d+)\s+typ\s+srflx/i
  );

  const anyCandidate: any = candidateInit as any;
  const protocol = (m?.[1] || anyCandidate.protocol || "").toLowerCase();
  if (protocol && protocol !== "udp") {
    return null;
  }

  const ip = m?.[2] || (anyCandidate.type === "srflx" ? String(anyCandidate.address || "") : "");
  const port = m?.[3] ? Number(m[3]) : (anyCandidate.type === "srflx" ? Number(anyCandidate.port) : NaN);

  if (!ip || !Number.isFinite(port) || port <= 0) {
    return null;
  }

  const raddrMatch = c.match(/\braddr\s+([0-9a-fA-F\.:]+)/i);
  const rportMatch = c.match(/\brport\s+(\d+)/i);

  const relatedAddress =
    raddrMatch?.[1] ||
    (typeof anyCandidate.relatedAddress === "string" ? anyCandidate.relatedAddress : "");
  const relatedPort =
    rportMatch?.[1]
      ? Number(rportMatch[1])
      : typeof anyCandidate.relatedPort === "number"
        ? anyCandidate.relatedPort
        : -1;

  const family: "ipv4" | "ipv6" = ip.includes(":") ? "ipv6" : "ipv4";

  return {
    ip,
    port,
    family,
    protocol: protocol || "udp",
    relatedAddress,
    relatedPort,
  };
}


interface SocketGroupStats {
  socketKey: string;
  hasReliableSocket: boolean;
  samples: NatSample[];
  distinctIps: Set<string>;
  distinctMappings: Set<string>;
  distinctStunUrls: Set<string>;
}


function groupIpv4ByLocalSocket(ipv4Samples: NatSample[]): SocketGroupStats[] {
  const groups = new Map<string, SocketGroupStats>();

  for (const s of ipv4Samples) {
    const raddr = s.relatedAddress || "";
    const rport = typeof s.relatedPort === "number" && s.relatedPort > 0 ? s.relatedPort : -1;
    const hasReliableSocket = rport > 0;
    const socketKey = hasReliableSocket ? `${raddr || "masked"}:${rport}` : "unknown";

    let g = groups.get(socketKey);
    if (!g) {
      g = {
        socketKey,
        hasReliableSocket,
        samples: [],
        distinctIps: new Set(),
        distinctMappings: new Set(),
        distinctStunUrls: new Set(),
      };
      groups.set(socketKey, g);
    }

    g.samples.push(s);
    if (s.publicIp) g.distinctIps.add(s.publicIp);
    if (s.publicIp && typeof s.publicPort === "number") {
      g.distinctMappings.add(`${s.publicIp}:${s.publicPort}`);
    }
    g.distinctStunUrls.add(s.stunUrl);
  }

  return Array.from(groups.values());
}



// -------------------------------
// Analisi dei campioni raccolti
// -------------------------------

function analyzeSamples(
  samples: NatSample[],
  stunErrorCount: number,
  durationMs: number,
  gatheringCompleted: boolean
): { metrics: NatMetrics; behavior: NatBehavior; outcome: NatOutcome; reason: string; warnings: string[] } {
  const ipv4Samples = samples.filter((s) => s.family === "ipv4" && s.publicIp && typeof s.publicPort === "number");
  const ipv6Samples = samples.filter((s) => s.family === "ipv6" && s.publicIp && typeof s.publicPort === "number");
  const hasIpv6 = ipv6Samples.length > 0;

  const totalSamples = samples.length;
  const successfulSamples = ipv4Samples.length + ipv6Samples.length;
  const successRatio = totalSamples > 0 ? successfulSamples / totalSamples : 0;

  const allStunUrls = new Set(samples.map((s) => s.stunUrl));
  const distinctStunUrls = allStunUrls.size;

  // Per le metriche principali usiamo solo IPv4 (dove esiste il NAT); se manca IPv4, usiamo IPv6
  const primarySamples = ipv4Samples.length > 0 ? ipv4Samples : ipv6Samples;
  const ipCounts = new Map<string, number>();
  const mappingCounts = new Map<string, number>();
  const portCounts = new Map<number, number>();

  for (const s of primarySamples) {
    const ip = s.publicIp as string;
    const port = s.publicPort as number;
    ipCounts.set(ip, (ipCounts.get(ip) ?? 0) + 1);
    const key = `${ip}:${port}`;
    mappingCounts.set(key, (mappingCounts.get(key) ?? 0) + 1);
    portCounts.set(port, (portCounts.get(port) ?? 0) + 1);
  }

  const distinctPublicIps = ipCounts.size;
  const distinctMappings = mappingCounts.size;

  const sameIpRatio =
    primarySamples.length > 0 && ipCounts.size > 0
      ? Math.max(...Array.from(ipCounts.values())) / primarySamples.length
      : 0;

  const portStabilityScore =
    primarySamples.length > 0 && portCounts.size > 0
      ? Math.max(...Array.from(portCounts.values())) / primarySamples.length
      : 0;

  // Raggruppamento IPv4 per socket locale per individuare il vero NAT simmetrico
  const socketGroups = groupIpv4ByLocalSocket(ipv4Samples);
  const reliableGroups = socketGroups.filter((g) => g.hasReliableSocket);

  // NAT simmetrico: dallo stesso socket locale, risposte diverse (porte o IPv4 diversi)
  const symmetricGroup = reliableGroups.find(
    (g) => g.distinctMappings.size > 1 || g.distinctIps.size > 1
  );

  // Fallback se il browser non espone relatedPort: osserviamo se ci sono più mapping IPv4 su più STUN
  const fallbackSymmetric =
    reliableGroups.length === 0 &&
    ipv4Samples.length >= 2 &&
    distinctStunUrls >= 2 &&
    distinctMappings > 1;

  // Cone / Endpoint-Independent: sullo stesso socket locale, ≥ 2 STUN diversi danno esattamente lo stesso ip:port
  const coneGroup = reliableGroups.find(
    (g) => g.distinctStunUrls.size >= 2 && g.distinctMappings.size === 1
  );
  const fallbackCone =
    reliableGroups.length === 0 &&
    distinctStunUrls >= 2 &&
    distinctMappings === 1;

  const hasMultiNatSymptoms = Boolean(
    reliableGroups.some((g) => g.distinctIps.size > 1)
  );
  const hasSymmetricSymptoms = Boolean(symmetricGroup || fallbackSymmetric);

  const metrics: NatMetrics = {
    totalSamples,
    successfulSamples,
    successRatio,
    distinctPublicIps,
    sameIpRatio,
    distinctMappings,
    portStabilityScore,
    distinctStunUrls,
    hasIpv6,
    stunErrorCount,
    hasMultiNatSymptoms,
    hasSymmetricSymptoms,
    approxDurationMs: durationMs,
  };

  console.log("[NAT TEST] metrics", metrics, "socketGroups", socketGroups);

  // ---- Classificazione ----
  if (successfulSamples === 0) {
    if (stunErrorCount > 0) {
      return {
        metrics,
        behavior: "UNKNOWN",
        outcome: "RED",
        reason: "Your network seems to be blocking Movie Time. Try another Wi-Fi.",
        warnings: ["Try a home Wi-Fi or disable VPN/firewall temporarily."],
      };
    }

    return {
      metrics,
      behavior: "UNKNOWN",
      outcome: "ERROR",
      reason: "Could not check your connection. Check your internet and try again.",
      warnings: ["Check your internet connection and try again."],
    };
  }

  // Caso solo IPv6 (nessun NAT IPv4 di mezzo)
  if (ipv4Samples.length === 0 && hasIpv6) {
    return {
      metrics,
      behavior: "ENDPOINT_INDEPENDENT",
      outcome: "GREEN",
      reason: "High chance Movie Time will work.",
      warnings: [],
    };
  }

  // NAT simmetrico confermato sullo stesso socket locale
  if (symmetricGroup) {
    const warnings = ["Try switching to a home Wi-Fi (avoid 4G/5G hotspot or corporate Wi-Fi)."];
    if (hasIpv6) {
      warnings.push("IPv6 was also detected, which may help if your peer uses IPv6 too.");
    }
    return {
      metrics,
      behavior: "SYMMETRIC_OR_MULTIPLE_NAT",
      outcome: "RED",
      reason: "Low chance Movie Time will work on this network.",
      warnings,
    };
  }

  // Fallback simmetrico senza relatedPort (meno certo ma forte indizio)
  if (fallbackSymmetric) {
    return {
      metrics,
      behavior: "SYMMETRIC_OR_MULTIPLE_NAT",
      outcome: "RED",
      reason: "Low chance Movie Time will work on this network.",
      warnings: ["Try a home Wi-Fi or disable VPN if active."],
    };
  }

  // Cone NAT confermato:
  // 1) almeno 2 STUN diversi hanno restituito esattamente lo stesso IPv4:porta; OPPURE
  // 2) ICE gathering completato senza errori STUN e un'unica IPv4:porta (deduplica Chrome); OPPURE
  // 3) dopo l'attesa completa senza errori STUN, tutti i candidati IPv4 sullo stesso socket
  //    condividono un'unica IPv4:porta (es. uno STUN o IPv6 ha impiegato troppo senza errori).
  const singleStableMappingNoErrors =
    stunErrorCount === 0 &&
    ipv4Samples.length >= 1 &&
    distinctMappings === 1;

  if (coneGroup || fallbackCone || (singleStableMappingNoErrors && gatheringCompleted)) {
    return {
      metrics,
      behavior: "ENDPOINT_INDEPENDENT",
      outcome: "GREEN",
      reason: "High chance Movie Time will work.",
      warnings: [],
    };
  }

  if (singleStableMappingNoErrors && !gatheringCompleted) {
    return {
      metrics,
      behavior: "ENDPOINT_INDEPENDENT",
      outcome: "GREEN",
      reason: "High chance Movie Time will work.",
      warnings: [],
    };
  }

  // Test parziale o ambiguo
  return {
    metrics,
    behavior: "ADDRESS_OR_PORT_DEPENDENT",
    outcome: "YELLOW",
    reason: "Movie Time might work, but it's not guaranteed.",
    warnings: ["If connection fails, try another network or disable VPN."],
  };
}



// -------------------------------
// API principale da usare nel popup
// -------------------------------

export async function runNatSelfTest(
  opts: NatTestOptions = {}
): Promise<NatTestResult> {
  const timeoutMs = opts.perRoundTimeoutMs ?? 4000;
  const stunUrls =
    opts.stunUrls ??
    [
      "stun:stun.l.google.com:19302",
      "stun:stun.cloudflare.com:3478",
      "stun:stun1.l.google.com:19302",
    ];

  const iceServers: RTCIceServer[] = stunUrls.map((url) => ({ urls: url }));

  const samples: NatSample[] = [];
  const seenKeys = new Set<string>();
  let stunErrorCount = 0;
  const start = typeof performance !== "undefined" ? performance.now() : Date.now();

  let pc: RTCPeerConnection | null = null;
  let onGatheringChange: (() => void) | null = null;
  let resolveGathering: (() => void) | null = null;
  let gatheringCompleted = false;

  try {
    pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy: "all",
    });

    pc.createDataChannel("nat-probe");

    const gatheringDone = new Promise<void>((resolve) => {
      resolveGathering = resolve;
    });

    pc.onicecandidate = (ev) => {
      if (!ev.candidate) {
        gatheringCompleted = true;
        resolveGathering?.();
        return;
      }
      const json = ev.candidate.toJSON();
      const srflx = parseSrflx(json);
      if (!srflx) return;

      const anyCand: any = ev.candidate;
      const stunUrlFromCandidate: string = anyCand.url || "stun:unknown";

      const dedupeKey = `${stunUrlFromCandidate}|${srflx.family}|${srflx.ip}|${srflx.port}|${srflx.relatedAddress}|${srflx.relatedPort}`;
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);

      const sample: NatSample = {
        stunUrl: stunUrlFromCandidate,
        attemptIndex: samples.length,
        publicIp: srflx.ip,
        publicPort: srflx.port,
        family: srflx.family,
        relatedAddress: srflx.relatedAddress,
        relatedPort: srflx.relatedPort,
        rawCandidates: [ev.candidate.candidate],
        durationMs: 0,
      };
      samples.push(sample);
      console.log("[NAT TEST] srflx", {
        stunUrl: sample.stunUrl,
        family: sample.family,
        ip: sample.publicIp,
        port: sample.publicPort,
        raddr: sample.relatedAddress,
        rport: sample.relatedPort,
      });
    };

    pc.onicecandidateerror = (ev) => {
      stunErrorCount += 1;
      console.warn("[NAT TEST] icecandidateerror", {
        url: ev.url,
        errorCode: ev.errorCode,
        errorText: ev.errorText,
      });
    };

    onGatheringChange = () => {
      if (pc && pc.iceGatheringState === "complete") {
        gatheringCompleted = true;
        resolveGathering?.();
      }
    };
    pc.addEventListener("icegatheringstatechange", onGatheringChange);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      gatheringDone.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  } catch (err) {
    console.error("[NAT TEST] runNatSelfTest error", err);
  } finally {
    if (pc && onGatheringChange) {
      pc.removeEventListener("icegatheringstatechange", onGatheringChange);
    }
    if (pc) {
      pc.onicecandidate = null;
      pc.onicecandidateerror = null;
      pc.close();
    }
  }

  const end = typeof performance !== "undefined" ? performance.now() : Date.now();
  const durationMs = end - start;

  for (const s of samples) {
    s.durationMs = durationMs;
  }

  const { metrics, behavior, outcome, reason, warnings } = analyzeSamples(
    samples,
    stunErrorCount,
    durationMs,
    gatheringCompleted
  );

  console.log("[NAT TEST] behavior", behavior);
  console.log("[NAT TEST] outcome", outcome, reason);

  return {
    outcome,
    natBehavior: behavior,
    reason,
    warnings,
    metrics,
    samples,
  };
}



// -------------------------------
// Helper per il popup: stringhe brevi
// -------------------------------

export function formatNatPopupSummary(
  result: NatTestResult
): { label: string; description: string } {
  const { outcome, reason } = result;

  if (outcome === "GREEN") {
    return {
      label: "Good connection",
      description: reason,
    };
  }
  if (outcome === "YELLOW") {
    return {
      label: "Uncertain",
      description: reason,
    };
  }
  if (outcome === "RED") {
    return {
      label: "Poor connection",
      description: reason,
    };
  }

  return {
    label: "Test failed",
    description: reason,
  };
}
