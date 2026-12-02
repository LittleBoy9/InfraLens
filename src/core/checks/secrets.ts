/**
 * Secret detection shared by the checks. Builds on `looksSecret` (used to mask
 * values in the UI) but is stricter, because a hint must not cry wolf:
 * `auth`-only names (AUTH_METHOD, OAUTH_SCOPES) and metadata about a secret
 * (password_length, token_ttl, SECRET_FILE, secret_arn) are not secrets.
 */
import { looksSecret } from '../model/build'

const STRONG = /(password|passwd|(^|[_-])pass($|[_-])|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential)/i
const META_SUFFIX =
  /[_-](file|path|dir|name|id|arn|ttl|length|len|min|max|version|type|method|mode|url|uri|endpoint|host|port|user|username|enabled|enable|count|policy|rotation|days|expiry|expires|expires_in|header|provider|issuer|audience|location|ref|key_id|algorithm|alg|format|prefix|store)$/i

/** setting / variable / env name that holds a secret value */
export const isSecretName = (key: string) => (looksSecret(key) || /access[_-]?key/i.test(key)) && STRONG.test(key) && !META_SUFFIX.test(key)

const BOOLISH = /^(true|false|yes|no|on|off|0|1|y|n|null|none|~)$/i
/** values that point at a secret store rather than containing the secret */
const POINTER = /^(arn:|\/run\/secrets\/|op:\/\/|vault:|projects\/[^/]+\/secrets\/|https:\/\/[\w.-]+\.vault\.azure\.net)/i

/**
 * A literal value that would be a real secret: non-empty, not a boolean flag,
 * not an interpolation (`${VAR}` / `$VAR` are references, never flagged) and
 * not a pointer to a secret manager.
 */
export function isSecretLiteral(value: string | undefined): boolean {
  if (value === undefined) return false
  const v = value.trim()
  if (!v || BOOLISH.test(v)) return false
  if (/\$\{|\$[A-Za-z_]|%\{|\{\{/.test(v)) return false
  return !POINTER.test(v)
}

/** `scheme://user:password@host` with a literal password */
export function urlWithPassword(value: string): boolean {
  const m = /^[a-z][\w+.-]*:\/\/[^:/@\s]+:([^@/\s]+)@/i.exec(value.trim())
  return !!m && isSecretLiteral(m[1])
}
