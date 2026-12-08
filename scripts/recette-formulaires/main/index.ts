// Passerelle de recette : imite la passerelle Supabase (Kong) pour un environnement isolé.
//   /rest/v1/*          -> PostgREST (réseau interne). Une clé `sb_secret_…` (apikey) est
//                          traduite en JWT service_role, comme le fait la passerelle Supabase.
//   /functions/v1/<fn>  -> worker Edge Runtime ; verify_jwt imité : JWT signé valide, ou
//                          nouvelle clé (publishable / secret) reconnue sur l'en-tête apikey.
// cf-connecting-ip est imposé par la passerelle (comme Cloudflare en prod) ;
// l'en-tête x-recette-ip permet aux scripts de simuler plusieurs visiteurs.

const JWT_SECRET = Deno.env.get("RECETTE_JWT_SECRET") ?? ""
const SERVICE_JWT = Deno.env.get("RECETTE_SERVICE_JWT") ?? ""
const POSTGREST = Deno.env.get("RECETTE_POSTGREST") ?? "http://postgrest:3000"
const NEW_KEYS = [
  ...Object.values(JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}") as Record<string, string>),
  ...Object.values(JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}") as Record<string, string>),
]
const SECRET_KEYS = Object.values(JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}") as Record<string, string>)
const VERIFY_JWT: Record<string, boolean> = {
  "notify-lead": Deno.env.get("RECETTE_NOTIFY_VERIFY_JWT") !== "0",
  "submit-form": false,
}

function b64urlDecode(s: string): Uint8Array {
  const pad = "==".slice(0, (4 - (s.length % 4)) % 4)
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad), (c) => c.charCodeAt(0))
}

async function validJwt(token: string): Promise<boolean> {
  const [h, p, s] = token.split(".")
  if (!h || !p || !s) return false
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
  )
  return crypto.subtle.verify("HMAC", key, b64urlDecode(s), new TextEncoder().encode(`${h}.${p}`))
}

async function gatewayAccepts(req: Request): Promise<boolean> {
  const apikey = req.headers.get("apikey") ?? ""
  if (apikey.startsWith("sb_")) return NEW_KEYS.includes(apikey)
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")
  return validJwt(token)
}

Deno.serve(async (req: Request, info: Deno.ServeHandlerInfo) => {
  const url = new URL(req.url)
  const headers = new Headers(req.headers)
  const remote = (info.remoteAddr as Deno.NetAddr).hostname
  headers.set("cf-connecting-ip", req.headers.get("x-recette-ip") ?? remote)
  headers.delete("x-forwarded-for")
  const body = ["GET", "HEAD", "OPTIONS"].includes(req.method) ? undefined : await req.arrayBuffer()

  if (url.pathname.startsWith("/rest/v1/")) {
    const apikey = headers.get("apikey") ?? ""
    if (apikey.startsWith("sb_")) {
      if (!SECRET_KEYS.includes(apikey)) return Response.json({ message: "Invalid API key" }, { status: 401 })
      headers.set("authorization", `Bearer ${SERVICE_JWT}`)
    }
    const target = POSTGREST + url.pathname.slice("/rest/v1".length) + url.search
    return fetch(target, { method: req.method, headers, body })
  }

  const m = url.pathname.match(/^\/functions\/v1\/([a-z0-9-]+)/)
  if (!m) return new Response("not found", { status: 404 })
  const name = m[1]
  if (!(name in VERIFY_JWT)) return new Response("unknown function", { status: 404 })
  if (VERIFY_JWT[name] && req.method !== "OPTIONS" && !(await gatewayAccepts(req))) {
    return Response.json({ code: 401, message: "Invalid JWT" }, { status: 401 })
  }

  const envVars = Object.entries(Deno.env.toObject())
  // @ts-ignore EdgeRuntime est fourni par le runtime
  const worker = await EdgeRuntime.userWorkers.create({
    servicePath: `/home/deno/functions/${name}`,
    memoryLimitMb: 150,
    workerTimeoutMs: 60_000,
    noModuleCache: false,
    envVars,
    forceCreate: false,
    netAccessDisabled: false,
    cpuTimeSoftLimitMs: 10_000,
    cpuTimeHardLimitMs: 20_000,
  })
  const fwd = new Request(req.url, { method: req.method, headers, body })
  // @ts-ignore API du runtime
  EdgeRuntime.applySupabaseTag(req, fwd)
  return worker.fetch(fwd)
})
