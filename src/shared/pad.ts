// Length padding: hide how long a message (or file) really is.
//
// Encryption hides content but not size, and size alone says a lot: "ok"
// and a long paragraph look nothing alike, and a known file can be spotted
// by its exact byte count. So before encrypting we pad the plaintext up to
// the next size bucket, and the server only ever sees bucket sizes.
//
// Format: data, one 0x80 byte, then zero bytes up to the bucket size (the
// ISO/IEC 7816-4 scheme). Unpadding strips the zeros and the 0x80. Data
// that was never padded (older messages) is JSON and ends in "}", so it is
// returned as is.

/** Chat messages: 256 B, 512 B, 1 KiB ... 64 KiB, then whole 64 KiB steps. */
export function messageBucket(n: number): number {
  let b = 256;
  while (b < n && b < 65536) b *= 2;
  return b >= n ? b : Math.ceil(n / 65536) * 65536;
}

/**
 * Files and history packages: powers of two up to 1 MiB, then steps of 1/8
 * of the power of two at or below the size (at most 12.5% overhead).
 */
export function fileBucket(n: number): number {
  if (n <= 1024) return 1024;
  if (n <= 1 << 20) return 2 ** Math.ceil(Math.log2(n));
  const step = 2 ** Math.floor(Math.log2(n)) / 8;
  return Math.ceil(n / step) * step;
}

export function pad(data: Uint8Array, bucket: (n: number) => number = messageBucket): Uint8Array {
  const out = new Uint8Array(bucket(data.length + 1));
  out.set(data);
  out[data.length] = 0x80;
  return out;
}

export function unpad(data: Uint8Array): Uint8Array {
  let end = data.length;
  while (end > 0 && data[end - 1] === 0) end--;
  if (end > 0 && data[end - 1] === 0x80) return data.subarray(0, end - 1);
  return data; // not padded
}
