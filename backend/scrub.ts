/**
 * Mask credentials in text that goes to the Dockge log, the status line or the stored last result.
 * Pure, no imports, so the pure update logic and the runner can both use it.
 */
const MASK = "***";

/** keys whose value is a secret: NPM_TOKEN, client_secret, DB_PASSWORD, passwd, api_key, apikey, _authToken, AUTH, Authorization ... */
const KEY_VALUE_RE = /([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|auth)[A-Za-z0-9_.-]*)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|(?:Bearer|Basic)\s+[^\s"']+|[^\s"',;&]+)/gi;
/** words that contain "auth" but are not credentials ("error: unauthorized: access denied") */
const NOT_A_KEY_RE = /^(?:un)?authori[sz]ed$|^authors?$/i;
const FLAG_RE = /(--?[a-z-]*(?:token|secret|password|passwd|api-?key)[a-z-]*)(\s+)(?!-)[^\s"']+/gi;
const BEARER_RE = /\bBearer\s+(?!\*\*\*)[A-Za-z0-9._~+/=-]{8,}/gi;
const TOKEN_SHAPE_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abp]-[A-Za-z0-9-]{10,})/g;

export function scrub(text : string) : string {
    return text
        .replace(/:\/\/[^@\s/]+@/g, "://***@")
        .replace(KEY_VALUE_RE, (match, key : string, sep : string) => (NOT_A_KEY_RE.test(key) ? match : `${key}${sep}${MASK}`))
        .replace(FLAG_RE, `$1$2${MASK}`)
        .replace(BEARER_RE, `Bearer ${MASK}`)
        .replace(TOKEN_SHAPE_RE, MASK);
}
