const encoder = new TextEncoder();

/**
 * The HMAC-SHA256 of a body, hex encoded: how GitHub signs a delivery (`X-Hub-Signature-256`).
 * @param secret - The shared secret
 * @param body - The raw request body, exactly as received
 * @returns The lowercase hex digest
 */
export async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), {
    name: 'HMAC',
    hash: 'SHA-256'
  }, false, ['sign']);
  return hexOf(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
}

/**
 * The SHA-256 of a text, hex encoded. Two digests are as long whatever their texts, so comparing the
 * digests of a secret and of what was sent for it gives away nothing of the secret's length.
 * @param text - The text
 * @returns The lowercase hex digest
 */
export async function sha256Hex(text: string): Promise<string> {
  return hexOf(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

/**
 * Compares two strings in time that does not depend on where they differ. It answers at once for
 * strings of different lengths: where the length is the secret's, compare their `sha256Hex`.
 * @param a - One string
 * @param b - The other
 * @returns Whether they are equal
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if(a.length !== b.length) return false;
  let difference = 0;
  for(let index = 0; index < a.length; index++) difference |= (a.codePointAt(index) ?? 0) ^ (b.codePointAt(index) ?? 0);
  return difference === 0;
}

function hexOf(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
