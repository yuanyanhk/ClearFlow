import { deflateSync } from 'node:zlib';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    c = (CRC32_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBytes, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBytes, Buffer.from(data), crcBuf]);
}

export function createSyntheticPngBuffer(
  width = 16,
  height = 16,
  rgb: readonly [number, number, number] = [34, 139, 230],
): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB color type
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace

  const stride = 1 + width * 3;
  const rawScanlines = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    rawScanlines[rowStart] = 0; // filter type None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      rawScanlines[px] = rgb[0];
      rawScanlines[px + 1] = rgb[1];
      rawScanlines[px + 2] = rgb[2];
    }
  }

  const compressed = deflateSync(rawScanlines);

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdrData),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function createSyntheticPngDataUrl(
  width = 16,
  height = 16,
  rgb: readonly [number, number, number] = [34, 139, 230],
): string {
  return `data:image/png;base64,${createSyntheticPngBuffer(width, height, rgb).toString('base64')}`;
}

export const SAMPLE_COFFEE_BILL_PNG_BUFFER: Buffer = createSyntheticPngBuffer(24, 24, [42, 118, 92]);
export const SAMPLE_COFFEE_BILL_PNG_DATA_URL: string = `data:image/png;base64,${SAMPLE_COFFEE_BILL_PNG_BUFFER.toString('base64')}`;

export const SAMPLE_PET_BILL_PNG_BUFFER: Buffer = createSyntheticPngBuffer(24, 24, [180, 96, 54]);
export const SAMPLE_PET_BILL_PNG_DATA_URL: string = `data:image/png;base64,${SAMPLE_PET_BILL_PNG_BUFFER.toString('base64')}`;

export const SAMPLE_RECURRING_BILL_PNG_DATA_URL: string = createSyntheticPngDataUrl(
  20,
  20,
  [75, 85, 99],
);
