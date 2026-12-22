/**
 * Finds passwords, keys and tokens in free text (scripts, queries, notes) before it leaves the computer as a file.
 * Text with a finding is refused, never changed: a script that silently lost a part would do something else.
 */

const RULES: { what: string; re: RegExp }[] = [
  // Everything up to the last @: passwords are not always escaped as they should be.
  { what: 'a connection string with a sign-in', re: /\bmongodb(?:\+srv)?:\/\/[^\s"'`]*@/i },
  { what: 'an address with a password', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`/@]*:[^\s"'`/]+@/i },
  { what: 'a connection string with a secret option', re: /[?&](?:tlsCertificateKeyFilePassword|sslPass|proxyPassword|password|access_token|sig|X-Amz-Signature)=[^\s"'`&]+/i },
  { what: 'an AWS session token', re: /AWS_SESSION_TOKEN(?::|%3A|\s*=\s*)["'`]?[^\s"'`,&]+/i },
  { what: 'a sign-in with a password', re: /\bauth\s*\(\s*(["'`])[^"'`]*\1\s*,\s*(["'`])[^"'`]+\2/ },
  { what: 'a private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { what: 'an access key', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bsk-[A-Za-z0-9_-]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { what: 'a sign-in token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*|\bBearer\s+[A-Za-z0-9._~+/-]{16,}/ },
  {
    what: 'a password or key',
    re: /(?:^|[^A-Za-z0-9])["'`]?[A-Za-z0-9_-]*(?:pwd|passwd|password|passphrase|secret|api[_-]?key|access[_-]?key|private[_-]?key|token)["'`]?\s*[:=]\s*(?:"[^"\n]+"|'[^'\n]+'|`[^`]+`)/i
  },
  { what: 'a password on a command line', re: /(?:^|\s)--?(?:password|passwd|sslPEMKeyPassword|awsSecretAccessKey|awsSessionToken)[ =]+["']?[^\s"'-][^\s"']*/i }
]

/** What kind of secret the text seems to hold, or null. */
export function secretIn(text: string): string | null {
  return RULES.find((r) => r.re.test(text))?.what ?? null
}

/** Same for every text inside a value, field names of BSON values left alone. */
export function secretInside(v: unknown): string | null {
  if (typeof v === 'string') return secretIn(v)
  if (Array.isArray(v)) {
    for (const x of v) {
      const f = secretInside(x)
      if (f) return f
    }
    return null
  }
  if (v === null || typeof v !== 'object' || v instanceof Date || v instanceof RegExp || ArrayBuffer.isView(v) || '_bsontype' in v) return null
  return secretInside(Object.values(v))
}
