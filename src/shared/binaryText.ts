/** Bytes as text for the binary editor. The readers return null for text that is not valid, instead of guessing. */
export const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

export function fromHex(text: string): Uint8Array | null {
  const s = text.replace(/\s+/g, '').replace(/^0x/i, '')
  if (s.length % 2 || !/^[0-9a-f]*$/i.test(s)) return null
  return Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16))
}

export function toBase64(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s)
}

/** Standard and URL-safe base64, with or without padding. */
export function fromBase64(text: string): Uint8Array | null {
  const s = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/={1,2}$/, '')
  if (s.length % 4 === 1 || !/^[A-Za-z0-9+/]*$/.test(s)) return null
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
}

export const sizeText = (n: number): string => (n < 1024 ? `${n} byte${n === 1 ? '' : 's'}` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)
