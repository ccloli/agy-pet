import { readFileSync } from 'node:fs';

export interface ImageDimensions {
  width: number;
  height: number;
  format: 'png' | 'webp';
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Parses PNG (IHDR) or WebP (VP8, VP8L, VP8X) width and height from raw bytes.
 * Zero native dependencies.
 */
export function parseImageDimensions(buf: Uint8Array): ImageDimensions | null {
  if (buf.length < 24) return null;

  // PNG: 8-byte signature + 4-byte length + "IHDR" + 4-byte width + 4-byte height
  let isPng = true;
  for (let i = 0; i < PNG_SIG.length; i += 1) {
    if (buf[i] !== PNG_SIG[i]) {
      isPng = false;
      break;
    }
  }
  if (isPng) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (
      buf[12] === 0x49 &&
      buf[13] === 0x48 &&
      buf[14] === 0x44 &&
      buf[15] === 0x52
    ) {
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width > 0 && height > 0) {
        return { width, height, format: 'png' };
      }
    }
    return null;
  }

  // WebP: "RIFF" <size> "WEBP" <fourcc>
  const riff = String.fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!);
  const webp = String.fromCharCode(buf[8]!, buf[9]!, buf[10]!, buf[11]!);
  if (riff !== 'RIFF' || webp !== 'WEBP') return null;

  const chunk = String.fromCharCode(buf[12]!, buf[13]!, buf[14]!, buf[15]!);

  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
  }

  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const b0 = buf[21]!;
    const b1 = buf[22]!;
    const b2 = buf[23]!;
    const b3 = buf[24]!;
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
  }

  if (chunk === 'VP8 ' && buf.length >= 30) {
    // Keyframe start code 0x9d 0x01 0x2a at byte offset 23..25
    if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = (buf[26]! | (buf[27]! << 8)) & 0x3fff;
      const height = (buf[28]! | (buf[29]! << 8)) & 0x3fff;
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
    }
  }

  return null;
}

export function readImageDimensions(filePath: string): ImageDimensions | null {
  try {
    const data = readFileSync(filePath);
    return parseImageDimensions(data.subarray(0, 64));
  } catch {
    return null;
  }
}
