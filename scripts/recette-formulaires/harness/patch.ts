// Harnais de recette Hamac — chargé AVANT le code de la fonction.
// Intercepte toute requête vers Resend et Cloudflare siteverify : aucune
// requête ne sort vers ces services. Les envois sont journalisés en console
// (préfixe [RECETTE-OUTBOX]) et relus par les scripts de recette.
//
// Simulation fidèle de Resend : un même en-tête Idempotency-Key ne produit qu'UN e-mail
// (le second appel renvoie le même identifiant, journalisé [RECETTE-REPLAY]).
//
// Pilotage par les données de test :
//   Turnstile : jeton "PASS" | "XXXX.DUMMY.TOKEN.XXXX" (clé test Cloudflare) -> succès
//               "FAIL" -> invalid-input-response ; "DOWN" -> exception réseau
//               "BADHOST" -> hostname étranger ; "BADACTION" -> action différente
//   Resend    : destinataire contenant
//               "resend500"   -> 500 à chaque essai        "resenddown" -> exception réseau
//               "agency500"   -> idem (pour LEAD_NOTIFY_TO)  "invalid422" -> 422 (définitif)
//               "flaky"       -> 500 au premier essai d'une clé, succès ensuite
//               "lostresponse"-> e-mail ACCEPTÉ mais réponse perdue au premier essai
//
// Mode réel (procédure docs/fiabilisation-formulaires.md § Resend) : RECETTE_RESEND_LIVE=1
// transmet à la vraie API Resend, UNIQUEMENT si tous les destinataires sont
// tristan[+…]@otomateagency.com. Tout autre destinataire lève une erreur.

const realFetch = globalThis.fetch.bind(globalThis)
const BLOCKED = /(^|\.)resend\.com$|(^|\.)supabase\.co$|(^|\.)hamacpatrimoine\.com$/i
const LIVE = Deno.env.get("RECETTE_RESEND_LIVE") === "1"
const LIVE_ALLOWED = /^tristan(\+[a-z0-9-]+)?@otomateagency\.com$/i
// Idempotency-Key -> envoi simulé. Comme Resend : clé conservée 24 h (RECETTE_IDEM_TTL_MS),
// même clé + même contenu = même réponse sans renvoi ; même clé + autre contenu = 409.
const IDEM_TTL_MS = Number(Deno.env.get("RECETTE_IDEM_TTL_MS") || 86_400_000)
const sent = new Map<string, { id: string; at: number; body: string }>()
const attemptsByKey = new Map<string, number>()

function hostOf(input: RequestInfo | URL): string {
  const raw = input instanceof Request ? input.url : String(input)
  try {
    return new URL(raw).hostname
  } catch {
    return ""
  }
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  const h = new Headers(init?.headers ?? {})
  return h.get(name)
}

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const host = hostOf(input)

  if (host === "challenges.cloudflare.com") {
    const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body ?? ""))
    const token = body.get("response") ?? ""
    console.log(`[RECETTE-TURNSTILE] token=${token.slice(0, 24)} remoteip=${body.get("remoteip") ?? "-"}`)
    if (token === "DOWN") throw new TypeError("mock: siteverify unreachable")
    if (token === "FAIL") return Response.json({ success: false, "error-codes": ["invalid-input-response"] })
    if (token === "BADHOST") return Response.json({ success: true, hostname: "evil.example", action: "" })
    if (token.startsWith("BADACTION")) return Response.json({ success: true, hostname: "localhost", action: "autre" })
    if (token === "PASS" || token === "XXXX.DUMMY.TOKEN.XXXX") {
      return Response.json({ success: true, hostname: "localhost", action: "" })
    }
    return Response.json({ success: false, "error-codes": ["invalid-input-response"] })
  }

  if (host === "api.resend.com") {
    const payload = JSON.parse(String(init?.body ?? "{}"))
    const to: string[] = payload.to ?? []
    const joined = to.join(",")
    const key = headerOf(init, "idempotency-key") ?? ""
    const attempt = (attemptsByKey.get(key) ?? 0) + 1
    attemptsByKey.set(key, attempt)

    if (LIVE) {
      if (!to.length || !to.every((t) => LIVE_ALLOWED.test(t))) {
        console.error(`[RECETTE-LIVE-REFUS] destinataire hors liste blanche : envoi bloqué`)
        throw new TypeError("recette: destinataire interdit en mode réel")
      }
      console.log(`[RECETTE-LIVE] envoi réel vers ${joined} sujet=${payload.subject}`)
      return realFetch(input, init)
    }

    const prior = key ? sent.get(key) : undefined
    if (prior && Date.now() - prior.at < IDEM_TTL_MS) {
      if (prior.body !== String(init?.body ?? "")) {
        console.log(`[RECETTE-CONFLICT] ${JSON.stringify({ key, to })}`)
        return Response.json({ name: "invalid_idempotent_request" }, { status: 409 })
      }
      console.log(`[RECETTE-REPLAY] ${JSON.stringify({ key, to })}`)
      return Response.json({ id: prior.id })
    }
    if (prior) console.log(`[RECETTE-IDEM-EXPIRED] ${JSON.stringify({ key, to })}`)
    const meta = { at: new Date().toISOString(), idempotency_key: key, attempt }
    const sentBody = { ...payload }
    delete sentBody.html
    if (joined.includes("resenddown")) throw new TypeError("mock: resend unreachable")
    if (joined.includes("resend500") || joined.includes("agency500")) {
      console.log(`[RECETTE-REFUSED] ${JSON.stringify({ ...meta, to, status: 500 })}`)
      return Response.json({ name: "application_error" }, { status: 500 })
    }
    if (joined.includes("invalid422")) {
      console.log(`[RECETTE-REFUSED] ${JSON.stringify({ ...meta, to, status: 422 })}`)
      return Response.json({ name: "validation_error" }, { status: 422 })
    }
    if (joined.includes("flaky") && attempt === 1) {
      console.log(`[RECETTE-REFUSED] ${JSON.stringify({ ...meta, to, status: 500 })}`)
      return Response.json({ name: "application_error" }, { status: 500 })
    }
    const id = crypto.randomUUID()
    if (key) sent.set(key, { id, at: Date.now(), body: String(init?.body ?? "") })
    console.log(`[RECETTE-OUTBOX] ${JSON.stringify({ ...meta, ...sentBody, html_len: payload.html?.length ?? 0 })}`)
    if (joined.includes("lostresponse") && attempt === 1) {
      throw new TypeError("mock: réponse perdue après acceptation")
    }
    return Response.json({ id })
  }

  if (BLOCKED.test(host)) {
    console.error(`[RECETTE-BLOCKED] requête vers ${host} refusée par le harnais`)
    throw new TypeError(`recette: ${host} bloqué`)
  }

  return realFetch(input, init)
}
