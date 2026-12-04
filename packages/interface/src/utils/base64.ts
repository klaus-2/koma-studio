type Uint8ArrayWithBase64Ctor = Uint8ArrayConstructor & {
  fromBase64?: (input: string) => Uint8Array<ArrayBuffer>;
};

type Uint8ArrayWithToBase64 = Uint8Array & {
  toBase64?: () => string;
};

export const decodeBase64ToBytes = (payload: string): Uint8Array<ArrayBuffer> => {
  const ctor = Uint8Array as Uint8ArrayWithBase64Ctor;
  if (typeof ctor.fromBase64 === "function") {
    return ctor.fromBase64(payload);
  }
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

const BASE64_CHUNK_SIZE = 0x8000;

export const encodeBytesToBase64 = (bytes: Uint8Array): string => {
  const withNative = bytes as Uint8ArrayWithToBase64;
  if (typeof withNative.toBase64 === "function") {
    return withNative.toBase64();
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
};
