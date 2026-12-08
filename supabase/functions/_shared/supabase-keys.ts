/**
 * Clés Supabase côté Edge Functions, compatibles avec la migration des clés API.
 *
 * Supabase déprécie les clés JWT `anon` / `service_role` (début 2027) au profit des
 * clés `sb_publishable_…` / `sb_secret_…`. Les fonctions reçoivent SUPABASE_SECRET_KEYS
 * (objet JSON { nom: clé }) ; SUPABASE_SERVICE_ROLE_KEY reste fourni tant que les
 * anciennes clés ne sont pas désactivées.
 */

type Env = { get(name: string): string | undefined }

/** Toutes les clés secrètes nouvelles déclarées pour le projet (objet JSON ou chaîne seule). */
export function secretKeys(env: Env = Deno.env): string[] {
  const raw = env.get("SUPABASE_SECRET_KEYS")?.trim()
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === "object") {
      return Object.values(parsed as Record<string, unknown>)
        .filter((value): value is string => typeof value === "string" && value.startsWith("sb_secret_"))
    }
  } catch {
    /* pas du JSON : clé seule */
  }
  return raw.startsWith("sb_secret_") ? [raw] : []
}

/** Clé de service à utiliser pour appeler l'API : nouvelle clé `default` d'abord, ancienne en repli. */
export function serviceKey(env: Env = Deno.env): string | undefined {
  const raw = env.get("SUPABASE_SECRET_KEYS")?.trim()
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const preferred = parsed?.default
      if (typeof preferred === "string" && preferred.startsWith("sb_secret_")) return preferred
    } catch {
      /* ignoré */
    }
  }
  const first = secretKeys(env)[0]
  if (first) return first
  return (env.get("SUPABASE_SERVICE_ROLE_KEY") ?? env.get("SUPABASE_SECRET_KEY"))?.trim() || undefined
}

/**
 * En-têtes d'appel à l'API REST. Une clé `sb_…` n'est pas un JWT : elle va dans `apikey`
 * seulement (recommandation Supabase). Une ancienne clé JWT va dans les deux.
 */
export function keyHeaders(key: string): Record<string, string> {
  return key.startsWith("sb_") ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` }
}

/** Comparaison à temps constant. */
export function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a)
  const eb = new TextEncoder().encode(b)
  let diff = ea.length ^ eb.length
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0)
  return diff === 0
}

function jwtRole(token: string): string | null {
  const part = token.split(".")[1]
  if (!part) return null
  try {
    const padded = part.replace(/-/g, "+").replace(/_/g, "/")
    return (JSON.parse(atob(padded)) as { role?: string }).role ?? null
  } catch {
    return null
  }
}

/**
 * Appel interne autorisé ?
 *  - nouvelle clé : en-tête `apikey` égal à l'une des clés secrètes du projet ;
 *  - ancienne clé : JWT `service_role` dans Authorization. Ce cas n'est sûr QUE si la
 *    fonction garde verify_jwt = true (la passerelle a vérifié la signature).
 */
export function isServiceCaller(req: Request, env: Env = Deno.env): boolean {
  const apikey = req.headers.get("apikey")?.trim() ?? ""
  if (apikey.startsWith("sb_secret_") && secretKeys(env).some((key) => safeEqual(key, apikey))) return true
  const auth = req.headers.get("authorization") ?? ""
  if (!auth.toLowerCase().startsWith("bearer ")) return false
  return jwtRole(auth.slice(7).trim()) === "service_role"
}
