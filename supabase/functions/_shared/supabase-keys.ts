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

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** Jetons déjà vérifiés auprès de la plateforme (empreinte → expiration), par instance. */
const verifiedTokens = new Map<string, number>()
const VERIFIED_TTL_MS = 10 * 60 * 1000

export type CallerCheck = "ok" | "missing" | "forbidden" | "unverifiable"

/**
 * Appel interne autorisé ? Ne dépend PAS de verify_jwt :
 *  1. nouvelle clé : en-tête `apikey` strictement égal à une clé `sb_secret_…` du projet ;
 *  2. ancienne clé : JWT strictement égal à SUPABASE_SERVICE_ROLE_KEY ;
 *  3. autre JWT annonçant le rôle `service_role` (ex. secret Vault émis à une autre date) :
 *     sa SIGNATURE est vérifiée par la plateforme elle-même (PostgREST refuse en 401 tout jeton
 *     falsifié, expiré ou signé avec un autre secret), puis mise en cache 10 min.
 *     Le rôle n'est lu dans le jeton qu'après cette vérification.
 * Les fonctions n'ont pas accès au secret JWT historique : c'est la seule vérification
 * cryptographique possible sans ajouter de secret.
 */
export async function authorizeServiceCaller(
  req: Request,
  opts: { supabaseUrl: string; env?: Env; fetchImpl?: typeof fetch },
): Promise<CallerCheck> {
  const env = opts.env ?? Deno.env
  const apikey = req.headers.get("apikey")?.trim() ?? ""
  if (apikey.startsWith("sb_secret_")) {
    return secretKeys(env).some((key) => safeEqual(key, apikey)) ? "ok" : "forbidden"
  }
  if (apikey.startsWith("sb_")) return "forbidden" // clé publishable : jamais un appel de service
  const auth = req.headers.get("authorization") ?? ""
  if (!auth.toLowerCase().startsWith("bearer ")) return "missing"
  const token = auth.slice(7).trim()
  if (!token) return "missing"

  const legacy = env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim()
  if (legacy && safeEqual(legacy, token)) return "ok"
  if (jwtRole(token) !== "service_role") return "forbidden"

  const fingerprint = await sha256(token)
  const until = verifiedTokens.get(fingerprint)
  if (until && until > Date.now()) return "ok"

  let res: Response
  try {
    res = await (opts.fetchImpl ?? fetch)(
      `${opts.supabaseUrl}/rest/v1/lead_notifications?select=id&limit=0`,
      { headers: { apikey: token, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) },
    )
  } catch {
    return "unverifiable"
  }
  await res.body?.cancel()
  // 200 : signature valide et droit de lecture du service. 404 (table absente du cache, avant la
  // migration) : la requête a passé la vérification du jeton, qui précède la résolution du chemin.
  if (res.status === 200 || res.status === 404) {
    verifiedTokens.set(fingerprint, Date.now() + VERIFIED_TTL_MS)
    return "ok"
  }
  if (res.status === 401 || res.status === 403) return "forbidden"
  return "unverifiable"
}
