import { concatBytes } from "@noble/hashes/utils.js";
import { hexToBytes, utf8ToBytes } from "./encoding.js";
import { b64 } from "./matrict/bytes.js";

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-";
const MAX_SIDE = 512;
/** Small pictures are enlarged by whole steps up to this size, so that no renderer blurs them. */
const TARGET_SIDE = 256;
const MAX_STORED_BLOCK = 65_535;
const COLOR = /^(?:[0-9a-f]{8}){1,64}$/i;

const isSide = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_SIDE;

/** The first frame of an `xian.pixelgrid.v2` token as a PNG data URL, or null if it cannot be drawn. */
export function pixelGridImage(token: Record<string, unknown>, content: string): string | null {
  const { width, height, palette } = token;
  if (token.render_schema !== "xian.pixelgrid.v2" || token.encoding !== "palette-index-64") return null;
  if (!isSide(width) || !isSide(height) || typeof palette !== "string" || !COLOR.test(palette)) return null;
  const colors = hexToBytes(palette);
  const pixels = Uint8Array.from(content.slice(0, width * height), (char) => ALPHABET.indexOf(char));
  if (pixels.length !== width * height || pixels.some((color) => color >= colors.length / 4)) return null;

  const scale = Math.max(1, Math.floor(TARGET_SIDE / Math.max(width, height)));
  return `data:image/png;base64,${b64(indexedPng(pixels, width, height, scale, colors))}`;
}

function indexedPng(pixels: Uint8Array, width: number, height: number, scale: number, colors: Uint8Array): Uint8Array {
  // Each row starts with its filter type, 0 for none.
  const rowLength = 1 + width * scale;
  const rows = new Uint8Array(rowLength * height * scale);
  for (let y = 0; y < height * scale; y++) {
    for (let x = 0; x < width * scale; x++) {
      rows[y * rowLength + 1 + x] = pixels[Math.floor(y / scale) * width + Math.floor(x / scale)]!;
    }
  }
  const header = concatBytes(uint32(width * scale), uint32(height * scale), Uint8Array.of(8, 3, 0, 0, 0));
  return concatBytes(
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk("IHDR", header),
    chunk("PLTE", colors.filter((_, index) => index % 4 !== 3)),
    chunk("tRNS", colors.filter((_, index) => index % 4 === 3)),
    chunk("IDAT", storedZlib(rows)),
    chunk("IEND", new Uint8Array())
  );
}

function uint32(value: number): Uint8Array {
  return Uint8Array.of(value >>> 24, value >>> 16, value >>> 8, value);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const body = concatBytes(utf8ToBytes(type), data);
  return concatBytes(uint32(data.length), body, uint32(crc32(body)));
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc;
}

/** A zlib stream that stores its data uncompressed. */
function storedZlib(data: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(0x78, 0x01)];
  for (let start = 0; start < data.length; start += MAX_STORED_BLOCK) {
    const block = data.subarray(start, start + MAX_STORED_BLOCK);
    const last = start + MAX_STORED_BLOCK >= data.length;
    const { length } = block;
    parts.push(Uint8Array.of(Number(last), length, length >>> 8, ~length, ~length >>> 8), block);
  }
  return concatBytes(...parts, uint32(adler32(data)));
}

function adler32(bytes: Uint8Array): number {
  let low = 1;
  let high = 0;
  for (const byte of bytes) {
    low = (low + byte) % 65_521;
    high = (high + low) % 65_521;
  }
  return (high << 16) | low;
}
