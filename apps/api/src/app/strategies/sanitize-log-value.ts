import { stripVTControlCharacters } from 'node:util';

const API_KEY_LOG_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,})\b/g;
const SECRET_FIELD_LOG_PATTERN =
  /(\b(?:authorization|x-api-key|[\w-]*(?:api[-_]?key|token|password|secret))["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:Bearer|Basic)\s+)?(?:\[redacted\]|[^\s,;}\]]+))/gi;
const AUTH_SCHEME_LOG_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi;
const URL_CREDENTIAL_LOG_PATTERN = /\b(https?:\/\/)[^/\s@]+@/gi;

export function sanitizeLogValue(value: string): string {
  return stripVTControlCharacters(value)
    .replace(SECRET_FIELD_LOG_PATTERN, '$1[redacted]')
    .replace(AUTH_SCHEME_LOG_PATTERN, '$1 [redacted]')
    .replace(URL_CREDENTIAL_LOG_PATTERN, '$1[redacted]@')
    .replace(API_KEY_LOG_PATTERN, '[redacted]')
    .slice(0, 500);
}
