/**
 * A small PNG encoder: the "up" filter, then deflate with fixed Huffman codes and run-length matches. Cards are
 * mostly flat colour, so that already shrinks them many times over.
 */
const CRC = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC[n] = c >>> 0;
}

function deflate(data) {
  const out = [0x78, 0x01];
  let bits = 0;
  let count = 0;
  const write = (value, length) => {
    bits |= value << count;
    count += length;
    while (count >= 8) {
      out.push(bits & 255);
      bits >>>= 8;
      count -= 8;
    }
  };
  // Huffman codes are written most significant bit first
  const code = (value, length) => {
    let reversed = 0;
    for (let i = 0; i < length; i++) reversed |= ((value >> i) & 1) << (length - 1 - i);
    write(reversed, length);
  };
  const symbol = (s) => {
    if (s < 144) code(0x30 + s, 8);
    else if (s < 256) code(0x190 + s - 144, 9);
    else if (s < 280) code(s - 256, 7);
    else code(0xc0 + s - 280, 8);
  };
  // lengths 3..258: symbols 257..285 with 0..5 extra bits (RFC 1951)
  const bases = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const extra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  write(1, 1); // last block
  write(1, 2); // fixed codes
  let i = 0;
  while (i < data.length) {
    let run = 0;
    if (i > 0) while (run < 258 && i + run < data.length && data[i + run] === data[i - 1]) run++;
    if (run >= 3) {
      let k = bases.length - 1;
      while (bases[k] > run) k--;
      symbol(257 + k);
      if (extra[k]) write(run - bases[k], extra[k]);
      code(0, 5); // distance 1
      i += run;
    } else {
      symbol(data[i++]);
    }
  }
  symbol(256);
  if (count) out.push(bits & 255);
  let a = 1;
  let b = 0;
  for (let k = 0; k < data.length; k++) {
    a = (a + data[k]) % 65521;
    b = (b + a) % 65521;
  }
  out.push(b >> 8, b & 255, a >> 8, a & 255);
  return out;
}

const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

function chunk(type, data) {
  const bytes = new Uint8Array(data.length + 12);
  bytes.set(u32(data.length), 0);
  bytes.set([...type].map((c) => c.charCodeAt(0)), 4);
  bytes.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < data.length + 8; i++) crc = CRC[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  bytes.set(u32((crc ^ 0xffffffff) >>> 0), data.length + 8);
  return bytes;
}

/** `pixels` is RGB, three bytes per pixel, row by row. */
export function encodePng(pixels, width, height) {
  const stride = width * 3;
  const filtered = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    filtered[row] = 2;
    for (let x = 0; x < stride; x++) {
      filtered[row + 1 + x] = pixels[y * stride + x] - (y ? pixels[(y - 1) * stride + x] : 0);
    }
  }
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', [...u32(width), ...u32(height), 8, 2, 0, 0, 0]),
    chunk('IDAT', deflate(filtered)),
    chunk('IEND', []),
  ];
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    png.set(part, at);
    at += part.length;
  }
  return png;
}
