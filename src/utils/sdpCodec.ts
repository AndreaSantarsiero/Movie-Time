const COMPRESSED_PREFIX = "mt1.";
const UNCOMPRESSED_PREFIX = "mt0.";


type CompactSdp = {
  t: "o" | "a";
  s: string;
};



function bytesToBase64Url(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    binary += String.fromCharCode.apply(null, Array.from(chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}


function base64UrlToBytes(b64url: string): Uint8Array {
  let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}



async function compressDeflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  writer.write(new Uint8Array(bytes));
  writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(buf);
}


async function decompressDeflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  writer.write(new Uint8Array(bytes));
  writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(buf);
}



function compactDesc(desc: RTCSessionDescriptionInit): CompactSdp | RTCSessionDescriptionInit {
  if (desc.type === "offer" && typeof desc.sdp === "string") {
    return { t: "o", s: desc.sdp };
  }
  if (desc.type === "answer" && typeof desc.sdp === "string") {
    return { t: "a", s: desc.sdp };
  }
  return desc;
}


function expandDesc(obj: any): RTCSessionDescriptionInit {
  if (obj && (obj.t === "o" || obj.t === "a") && typeof obj.s === "string") {
    return {
      type: obj.t === "o" ? "offer" : "answer",
      sdp: obj.s,
    };
  }
  return obj as RTCSessionDescriptionInit;
}



export async function encodeSdp(desc: RTCSessionDescriptionInit): Promise<string> {
  const json = JSON.stringify(compactDesc(desc));
  const rawBytes = new TextEncoder().encode(json);

  if (typeof CompressionStream !== "undefined") {
    try {
      const compressed = await compressDeflateRaw(rawBytes);
      return COMPRESSED_PREFIX + bytesToBase64Url(compressed);
    } catch (err) {
      console.warn("[sdpCodec] deflate-raw compression failed, falling back to uncompressed:", err);
    }
  }

  return UNCOMPRESSED_PREFIX + bytesToBase64Url(rawBytes);
}


export async function decodeSdp(input: string): Promise<RTCSessionDescriptionInit> {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Empty SDP input");
  }

  if (trimmed.startsWith(COMPRESSED_PREFIX)) {
    const payload = trimmed.slice(COMPRESSED_PREFIX.length);
    const compressed = base64UrlToBytes(payload);
    const rawBytes = await decompressDeflateRaw(compressed);
    const json = new TextDecoder().decode(rawBytes);
    return expandDesc(JSON.parse(json));
  }

  if (trimmed.startsWith(UNCOMPRESSED_PREFIX)) {
    const payload = trimmed.slice(UNCOMPRESSED_PREFIX.length);
    const rawBytes = base64UrlToBytes(payload);
    const json = new TextDecoder().decode(rawBytes);
    return expandDesc(JSON.parse(json));
  }

  // Backward compatibility: legacy unprefixed base64url
  try {
    const rawBytes = base64UrlToBytes(trimmed);
    const json = new TextDecoder().decode(rawBytes);
    return expandDesc(JSON.parse(json));
  } catch {
    // Fallback: raw JSON string
    return expandDesc(JSON.parse(trimmed));
  }
}
