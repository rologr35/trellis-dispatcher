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
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
  return [...mac].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Compares two strings in time that does not depend on where they differ.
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
