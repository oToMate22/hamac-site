// Recette de fiabilité des notifications (A1, A2) — environnement isolé uniquement.
// Panne, reprise, idempotence, non-duplication, escalade, alerte, clés, retour arrière.
// Usage : node fiabilite-tests.mjs > resultats.json   (journal lisible sur stderr)
import { execFileSync } from "node:child_process"
import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"

const BASE = "http://127.0.0.1:54399"
// Après recréation du conteneur edge, Node réutilise parfois une connexion keep-alive vers
// l'ancien conteneur (ECONNRESET) : une seule nouvelle tentative, sur cette erreur seulement.
const nativeFetch = globalThis.fetch
globalThis.fetch = async (...args) => {
  try {
    return await nativeFetch(...args)
  } catch (e) {
    if (e?.cause?.code !== "ECONNRESET") throw e
    await new Promise((r) => setTimeout(r, 500))
    return nativeFetch(...args)
  }
}
const DIR = new URL(".", import.meta.url).pathname
const ROOT = new URL("../../", import.meta.url).pathname
const keys = Object.fromEntries(
  readFileSync(new URL("./.work/keys.env", import.meta.url), "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)),
)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let ipSeq = 10
const freshIp = () => `198.18.0.${ipSeq++}`
const LOCAL_EP = "http://edge:9000/functions/v1/notify-lead"
const DEAD_EP = "http://edge-absent:9000/functions/v1/notify-lead"

const sql = (q) =>
  execFileSync("docker", ["exec", "hamac-recette-db", "psql", "-U", "supabase_admin", "-d", "postgres", "-tAc", q], { encoding: "utf8" }).trim()
const psqlFile = (file) =>
  execFileSync("sh", ["-c", `docker exec -i hamac-recette-db psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres < "${file}"`], { encoding: "utf8" })
const logs = () => execFileSync("sh", ["-c", "docker logs hamac-recette-edge 2>&1"], { encoding: "utf8", maxBuffer: 64e6 }).split("\n")
const lines = (tag) => logs().filter((l) => l.includes(`[${tag}]`)).map((l) => JSON.parse(l.slice(l.indexOf("{"))))
const outboxTo = (addr) => lines("RECETTE-OUTBOX").filter((m) => m.to.includes(addr))
const replaysTo = (addr) => lines("RECETTE-REPLAY").filter((m) => m.to.includes(addr))
const notifs = (id) => JSON.parse(sql(`select coalesce(json_object_agg(kind, json_build_object('status',status,'attempts',attempts,'last_error',last_error,'last_http',last_http,'provider',provider_id is not null,'escalated',escalated_at is not null,'alerted',alerted_at is not null)), '{}') from public.lead_notifications where row_id='${id}'`))
const failures = () => Number(sql("select count(*) from public.delivery_failures"))
const setEndpoint = (ep) => sql(`update private.notification_settings set endpoint='${ep}'`)
const sweep = () => JSON.parse(sql("select private.notification_sweep()"))
const backdate = (id, interval) => sql(`update public.lead_notifications set created_at = created_at - interval '${interval}', next_attempt_at = least(next_attempt_at, now()) where row_id='${id}'`)
const dueNow = (id) => sql(`update public.lead_notifications set next_attempt_at = now() where row_id='${id}' and status='failed'`)
const psqlForce = (file) =>
  execFileSync("sh", ["-c", `(echo "select set_config('hamac.rollback_force','on',false);"; cat "${file}") | docker exec -i hamac-recette-db psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres`], { encoding: "utf8" })
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const signJwt = (payload, secret = keys.JWT_SECRET, alg = "HS256") => {
  const h = b64({ alg, typ: "JWT" }), p = b64(payload)
  return alg === "none" ? `${h}.${p}.` : `${h}.${p}.${createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")}`
}
const bearer = (t) => ({ authorization: `Bearer ${t}`, apikey: t })
const svcRpc = async (fn, args) => {
  const res = await fetch(`${BASE}/rest/v1/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json", ...SERVICE }, body: JSON.stringify(args) })
  return { status: res.status, body: await res.json().catch(() => null) }
}
const reloadSchema = async () => { sql("notify pgrst, 'reload schema'"); await sleep(2000) }
const ROLLBACK1 = `${ROOT}supabase/fiabilisation/rollback-1-drain.sql`
const ROLLBACK2 = `${ROOT}supabase/fiabilisation/rollback-2-finalize.sql`
const MIGRATION = `${ROOT}supabase/migrations/20261209090000_lead_notifications.sql`
const openCount = () => Number(sql("select count(*) from public.lead_notifications where status in ('pending','sending','failed')"))
const edge = (env = {}) => {
  execFileSync("bash", [`${DIR}edge.sh`], { env: { ...process.env, ...env }, stdio: "ignore" })
}

async function submit(form, data, token = "PASS") {
  const res = await fetch(`${BASE}/functions/v1/submit-form`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:5173", "x-recette-ip": freshIp(), apikey: keys.ANON_KEY, authorization: `Bearer ${keys.ANON_KEY}` },
    body: JSON.stringify({ form, turnstileToken: token, data }),
  })
  let body = null
  try { body = await res.json() } catch {}
  return { status: res.status, body }
}
async function notifyLead(body, headers) {
  const res = await fetch(`${BASE}/functions/v1/notify-lead`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  let json = null
  try { json = await res.json() } catch {}
  return { status: res.status, body: json }
}
const SERVICE = { authorization: `Bearer ${keys.SERVICE_KEY}`, apikey: keys.SERVICE_KEY }

const results = []
const check = (id, label, ok, detail) => {
  results.push({ id, label, ok: !!ok, detail })
  console.error(`${ok ? "OK " : "KO "} ${id} ${label}${ok ? "" : " → " + JSON.stringify(detail)}`)
}
const M = (tag) => `tristan+recette-${tag}@otomateagency.com`
const AGENCE = M("agence")
const contact = (tag, extra = {}) => ({ nom: "Recette Fiabilite", email: M(tag), telephone: "0600000000", message: "[RECETTE HAMAC] fiabilité", ...extra })

// pg_cron suspendu pendant les tests pour des résultats déterministes (balayages lancés à la main).
sql("select cron.alter_job(jobid, active := false) from cron.job where jobname='hamac-lead-notifications'")

// ── F1. Nominal : suivi créé, envoyé une fois, clé d'idempotence stable ──────
{
  const r = await submit("contact", contact("f1"))
  await sleep(3000)
  const n = notifs(r.body?.id)
  const mails = outboxTo(M("f1"))
  check("f1.suivi", "2 lignes de suivi « sent », 1 tentative chacune, id Resend conservé", n.agency?.status === "sent" && n.prospect?.status === "sent" && n.agency.attempts === 1 && n.prospect.attempts === 1 && n.agency.provider, n)
  check("f1.unique", "1 seul accusé, clé Idempotency-Key hamac-notif-<table>-<demande>-<type>", mails.length === 1 && mails[0].idempotency_key === `hamac-notif-leads-${r.body?.id}-prospect`, mails.map((m) => m.idempotency_key))
}

// ── F2. notify-lead inaccessible : demande conservée, reprise par le filet ───
{
  setEndpoint(DEAD_EP)
  const r = await submit("bien", { ...contact("f2"), bien_ref: "85972208", type_contact: "bien" })
  await sleep(3000)
  const before = notifs(r.body?.id)
  check("f2.enregistre", "fonction injoignable : demande enregistrée (200) et suivi « pending », aucun e-mail", r.status === 200 && before.agency?.status === "pending" && before.prospect?.status === "pending" && outboxTo(M("f2")).length === 0, { r, before })
  backdate(r.body.id, "2 minutes")
  const s1 = sweep()
  await sleep(3000)
  check("f2.toujours_en_file", "balayage pendant la panne : rien de perdu, toujours en file", notifs(r.body.id).agency?.status === "pending" && s1.due >= 2, s1)
  setEndpoint(LOCAL_EP)
  const s2 = sweep()
  await sleep(4000)
  const after = notifs(r.body.id)
  const agencyMails = lines("RECETTE-OUTBOX").filter((m) => m.to.includes(AGENCE) && m.subject.includes("85972208") && m.headers?.["X-Entity-Ref-ID"] === r.body.id)
  check("f2.reprise", "fonction rétablie : balayage → agence et accusé envoyés, une seule fois", after.agency?.status === "sent" && after.prospect?.status === "sent" && agencyMails.length === 1 && outboxTo(M("f2")).length === 1, { s2, after, agency: agencyMails.length })
}

// ── F3. Escalade unique après 30 min, sans dépendre de notify-lead ──────────
{
  setEndpoint(DEAD_EP)
  const f0 = failures()
  const r = await submit("estimation", { prenom: "Recette", nom: "Escalade", email: M("f3"), telephone: "0600000000", property_type: "Maison", city: "Oullins" })
  await sleep(2000)
  backdate(r.body.id, "31 minutes")
  sweep()
  const f1 = failures()
  const kinds = sql(`select string_agg(stage||':'||reason, ',' order by stage) from public.delivery_failures where created_at > now() - interval '10 seconds'`)
  sweep()
  const f2 = failures()
  check("f3.escalade", "après 30 min : 1 signalement par e-mail (agence + accusé, « unreachable »), pas de doublon au balayage suivant", f1 === f0 + 2 && f2 === f1 && kinds === "agency_notify:unreachable,prospect_confirm:unreachable", { f0, f1, f2, kinds })
  setEndpoint(LOCAL_EP)
  sweep()
  await sleep(4000)
  const n = notifs(r.body.id)
  check("f3.rattrapage", "envoi tardif réussi ensuite, sans nouveau signalement", n.agency?.status === "sent" && n.agency.escalated && failures() === f2, n)
}

// ── F4. Concurrence : 20 appels + 3 balayages simultanés → 1 seul e-mail par type ─
{
  setEndpoint(DEAD_EP)
  const r = await submit("offmarket", { first_name: "Recette", last_name: "Concurrence", email: M("f4"), phone: "0600000000", sector: "Écully" })
  await sleep(2000)
  setEndpoint(LOCAL_EP)
  sql(`update public.lead_notifications set created_at = created_at - interval '2 minutes' where row_id='${r.body.id}'`)
  const calls = await Promise.all([
    ...Array.from({ length: 20 }, () => notifyLead({ table: "offmarket_submissions", id: r.body.id }, SERVICE)),
    ...Array.from({ length: 3 }, () => notifyLead({ mode: "sweep" }, SERVICE)),
  ])
  await sleep(1000)
  const processed = calls.reduce((acc, c) => acc + (c.body?.processed?.filter((p) => p.status === "sent").length ?? 0), 0)
  const n = notifs(r.body.id)
  const agency = lines("RECETTE-OUTBOX").filter((m) => m.to.includes(AGENCE) && m.headers?.["X-Entity-Ref-ID"] === r.body.id)
  check("f4.concurrence", "23 appels parallèles (dont 3 balayages) : 2 envois au total (1 agence, 1 accusé), aucun doublon", processed === 2 && agency.length === 1 && outboxTo(M("f4")).length === 1 && n.agency.attempts === 1, { statuses: calls.map((c) => c.status), processed, agency: agency.length })
  const again = await notifyLead({ table: "offmarket_submissions", id: r.body.id }, SERVICE)
  check("f4.rejeu", "rappel après envoi : rien à traiter", again.status === 200 && again.body?.processed?.length === 0, again.body)
  const replays0 = lines("RECETTE-REPLAY").length
  const legacy = await notifyLead({ table: "offmarket_submissions", record: { id: r.body.id } }, SERVICE)
  await sleep(500)
  const agencyAfter = lines("RECETTE-OUTBOX").filter((m) => m.to.includes(AGENCE) && m.headers?.["X-Entity-Ref-ID"] === r.body.id)
  check("f4.compat", "transition : ancien format reçu pour une demande déjà envoyée → même clé d'idempotence, Resend rejoue, aucun 2e e-mail", legacy.status === 200 && legacy.body?.mode === "legacy" && agencyAfter.length === 1 && outboxTo(M("f4")).length === 1 && lines("RECETTE-REPLAY").length === replays0 + 2, legacy.body)
}

// ── F5. Réponse Resend perdue après acceptation → pas de second e-mail ──────
{
  const r = await submit("contact", contact("lostresponse"))
  await sleep(3000)
  const first = notifs(r.body.id).prospect
  dueNow(r.body.id)
  sweep()
  await sleep(4000)
  const n = notifs(r.body.id).prospect
  check("f5.idempotence", "réponse perdue : nouvelle tentative avec la même clé → Resend rejoue, 1 seul e-mail réel", first?.status === "failed" && n?.status === "sent" && n.attempts === 2 && outboxTo(M("lostresponse")).length === 1 && replaysTo(M("lostresponse")).length === 1, { first, n, sent: outboxTo(M("lostresponse")).length, replays: replaysTo(M("lostresponse")).length })
}

// ── F6. Panne passagère (500 puis OK) → renvoi automatique ─────────────────
{
  const r = await submit("contact", contact("flaky"))
  await sleep(3000)
  const first = notifs(r.body.id).prospect
  dueNow(r.body.id)
  sweep()
  await sleep(4000)
  const n = notifs(r.body.id).prospect
  check("f6.renvoi", "500 au 1er essai → « failed » avec délai, renvoyé et « sent » au 2e", first?.status === "failed" && first.last_http === 500 && n?.status === "sent" && n.attempts === 2 && outboxTo(M("flaky")).length === 1, { first, n })
}

// ── F7. Réservation bloquée (fonction interrompue) → libérée puis envoyée ──
{
  setEndpoint(DEAD_EP)
  const r = await submit("contact", contact("f7"))
  await sleep(2000)
  sql(`update public.lead_notifications set status='sending', attempts=1, claimed_at=now()-interval '11 minutes', created_at=created_at-interval '2 minutes' where row_id='${r.body.id}'`)
  setEndpoint(LOCAL_EP)
  const s = sweep()
  await sleep(4000)
  const n = notifs(r.body.id)
  check("f7.stale", "réservation de plus de 10 min libérée, envoi repris une seule fois", s.released === 2 && n.agency?.status === "sent" && n.agency.attempts === 2 && outboxTo(M("f7")).length === 1, { s, n })
}

// ── F8. Échec définitif de la notification agence → alerte unique ─────────
{
  edge({ RECETTE_NOTIFY_TO: M("agency500") })
  const r = await submit("contact", contact("f8"))
  await sleep(3000)
  let n = notifs(r.body.id)
  for (let i = 0; i < 8 && n.agency?.status !== "dead"; i++) {
    dueNow(r.body.id)
    sweep()
    await sleep(2500)
    n = notifs(r.body.id)
  }
  const alerts = lines("RECETTE-OUTBOX").filter((m) => m.to.includes(M("alerte")))
  const alertText = alerts[0]?.text ?? ""
  check("f8.dead", "6 tentatives puis « dead », accusé prospect envoyé normalement", n.agency?.status === "dead" && n.agency.attempts === 6 && n.prospect?.status === "sent", n)
  check("f8.alerte", "1 alerte à ALERT_EMAIL_TO, sans e-mail ni téléphone du prospect", alerts.length === 1 && n.agency.alerted && !alertText.includes("@otomateagency") && !alertText.includes("0600000000") && alertText.includes(r.body.id), { alerts: alerts.length, alertText })
  const f0 = failures()
  sweep(); sweep()
  check("f8.signalement", "signalement agency_notify/send_failed unique au tableau de bord", failures() === f0 + 1 && sql("select reason from public.delivery_failures order by created_at desc limit 1") === "send_failed", failures() - f0)
  dueNow(r.body.id); sweep(); await sleep(2500)
  check("f8.stop", "plus aucune tentative ni alerte après « dead »", notifs(r.body.id).agency.attempts === 6 && lines("RECETTE-OUTBOX").filter((m) => m.to.includes(M("alerte"))).length === 1, notifs(r.body.id))
  edge()
}

// ── F9. Adresse prospect refusée (422) → abandon immédiat, pas d'alerte ────
{
  const r = await submit("contact", contact("invalid422"))
  await sleep(3000)
  const n = notifs(r.body.id)
  check("f9.permanent", "422 : accusé « dead » dès le 1er essai, agence envoyée, aucune alerte", n.prospect?.status === "dead" && n.prospect.attempts === 1 && n.agency?.status === "sent" && !n.prospect.alerted, n)
}

// ── F10. Trigger en échec : le filet de sécurité recrée le suivi ───────────
{
  sql("alter table public.leads disable trigger notify_lead_on_insert")
  const id = sql(`insert into public.leads (nom, email, telephone, type_contact) values ('Recette Filet', '${M("f10")}', '0600000000', 'contact') returning id`).split("\n")[0]
  sql("alter table public.leads enable trigger notify_lead_on_insert")
  const before = notifs(id)
  const s1 = sweep()
  backdate(id, "2 minutes")
  sweep()
  await sleep(4000)
  const n = notifs(id)
  check("f10.backfill", "demande sans suivi → suivi recréé par le balayage puis envoyé", Object.keys(before).length === 0 && s1.backfilled === 2 && n.agency?.status === "sent" && outboxTo(M("f10")).length === 1, { s1, n })
}

// ── F11. Secret Vault absent : rien n'est perdu, reprise après correction ──
{
  sql("delete from vault.secrets where name in ('service_role','notify_secret_key')")
  const r = await submit("contact", contact("f11"))
  await sleep(3000)
  const before = notifs(r.body.id)
  sql(`select vault.create_secret('${keys.VAULT_SERVICE_KEY}','service_role')`)
  backdate(r.body.id, "2 minutes")
  sweep()
  await sleep(4000)
  const n = notifs(r.body.id)
  check("f11.vault", "clé Vault absente : demande et suivi conservés, envoyés après rétablissement", r.status === 200 && before.agency?.status === "pending" && n.agency?.status === "sent", { before, n })
}

// ── F12. Nouvelle clé sb_secret (recommandation Supabase) ──────────────────
{
  sql(`select vault.create_secret('${keys.SB_SECRET}','notify_secret_key')`)
  const r = await submit("contact", contact("f12"))
  await sleep(3000)
  const n = notifs(r.body.id)
  const h = JSON.parse(sql("select private.notification_headers()"))
  check("f12.newkey", "trigger → notify-lead avec la clé sb_secret seule (en-tête apikey), envoi OK", n.agency?.status === "sent" && h.apikey === keys.SB_SECRET && !h.Authorization, { n, header_keys: Object.keys(h) })
  sql("delete from vault.secrets where name='notify_secret_key'")
}

// ── F13. Authentification de notify-lead ───────────────────────────────────
{
  const anon = await notifyLead({ mode: "sweep" }, { authorization: `Bearer ${keys.ANON_KEY}`, apikey: keys.ANON_KEY })
  const pub = await notifyLead({ mode: "sweep" }, { apikey: keys.SB_PUBLISHABLE })
  const wrong = await notifyLead({ mode: "sweep" }, { apikey: "sb_secret_inconnue" })
  const none = await notifyLead({ mode: "sweep" }, {})
  const ok = await notifyLead({ mode: "sweep" }, { apikey: keys.SB_SECRET })
  check("f13.auth", "anon 403, publishable 403, sb_secret inconnue 401, sans clé 401, sb_secret valide 200", anon.status === 403 && pub.status === 403 && wrong.status === 401 && none.status === 401 && ok.status === 200, [anon.status, pub.status, wrong.status, none.status, ok.status])
  // Sans verify_jwt (mauvaise configuration simulée) : la fonction se défend seule.
  edge({ RECETTE_NOTIFY_VERIFY_JWT: "0" })
  const exp = Math.floor(Date.now() / 1000) + 3600
  const forged = await notifyLead({ mode: "sweep" }, bearer(signJwt({ role: "service_role", exp }, "mauvais-secret-de-test-0123456789")))
  const algNone = await notifyLead({ mode: "sweep" }, bearer(signJwt({ role: "service_role", exp }, "", "none")))
  const expired = await notifyLead({ mode: "sweep" }, bearer(signJwt({ role: "service_role", exp: Math.floor(Date.now() / 1000) - 60 })))
  const anonNoGw = await notifyLead({ mode: "sweep" }, bearer(keys.ANON_KEY))
  const garbage = await notifyLead({ mode: "sweep" }, bearer("pas-un-jwt"))
  const vault = await notifyLead({ mode: "sweep" }, bearer(keys.VAULT_SERVICE_KEY))
  const otherValid = await notifyLead({ mode: "sweep" }, bearer(signJwt({ role: "service_role", iat: 1700000000, exp })))
  check("f13.forge", "verify_jwt désactivé : JWT falsifié, alg none, expiré, anon et non-JWT refusés (403) ; clé Vault distincte et autre JWT authentique acceptés (200)",
    [forged, algNone, expired, anonNoGw, garbage].every((x) => x.status === 403) && vault.status === 200 && otherValid.status === 200,
    [forged.status, algNone.status, expired.status, anonNoGw.status, garbage.status, vault.status, otherValid.status])
  // Avant migration (table de suivi absente du cache) : la vérification de signature tient toujours.
  sql("alter table public.lead_notifications rename to lead_notifications_masquee")
  await reloadSchema()
  const forgedPre = await notifyLead({ table: "leads", record: { id: "00000000-0000-0000-0000-000000000000" } }, bearer(signJwt({ role: "service_role", exp }, "mauvais-secret-de-test-0123456789")))
  const validPre = await notifyLead({ table: "leads", record: { id: "00000000-0000-0000-0000-000000000000" } }, bearer(signJwt({ role: "service_role", iat: 1600000000, exp })))
  sql("alter table public.lead_notifications_masquee rename to lead_notifications")
  await reloadSchema()
  check("f13.forge_avant_migration", "table de suivi absente : JWT falsifié refusé (403), JWT authentique accepté (demande inconnue → 404)", forgedPre.status === 403 && validPre.status === 404, [forgedPre, validPre])
  edge()
  const bad = await notifyLead({ table: "users", id: "x" }, SERVICE)
  const badId = await notifyLead({ table: "leads", id: "1 or 1=1" }, SERVICE)
  check("f13.input", "table inconnue et identifiant non UUID refusés (400)", bad.status === 400 && badId.status === 400, [bad.body, badId.body])
}

// ── F14. Droits : rien n'est exposé à la clé publique ──────────────────────
{
  const anon = { apikey: keys.ANON_KEY, authorization: `Bearer ${keys.ANON_KEY}`, "content-type": "application/json" }
  const sel = await fetch(`${BASE}/rest/v1/lead_notifications?select=id&limit=1`, { headers: anon })
  const rpcs = await Promise.all(["notification_claim", "notification_complete", "notification_claim_alerts", "notification_mark_alerted", "notification_health"].map((fn) =>
    fetch(`${BASE}/rest/v1/rpc/${fn}`, { method: "POST", headers: anon, body: "{}" }).then((x) => x.status)))
  check("f14.droits", "lead_notifications et fonctions de suivi interdites à anon", sel.status >= 401 && rpcs.every((s) => s >= 401), [sel.status, ...rpcs])
  const health = JSON.parse(sql("select public.notification_health()"))
  check("f14.health", "supervision agrégée disponible (dead_agency = 1 après F8)", health.dead_agency === 1, health)
  check("f14.cron", "tâche pg_cron hamac-lead-notifications planifiée toutes les 2 min", sql("select schedule from cron.job where jobname='hamac-lead-notifications'") === "*/2 * * * *", sql("select jobname, schedule from cron.job"))
}

// ── F15. A2 : base indisponible → 503 « unavailable », pas 429 ─────────────
{
  execFileSync("docker", ["stop", "hamac-recette-rest"], { stdio: "ignore" })
  const r = await submit("contact", contact("f15"))
  execFileSync("docker", ["start", "hamac-recette-rest"], { stdio: "ignore" })
  await sleep(3000)
  const r2 = await submit("contact", contact("f15"))
  check("f15.a2", "base indisponible → 503 unavailable ; rétablie → 200", r.status === 503 && r.body?.error === "unavailable" && r2.status === 200, [r, r2.status])
}

// ── F16. Fencing : une réservation périmée ne peut pas écraser la suivante ──
{
  setEndpoint(DEAD_EP)
  const r = await submit("contact", contact("f16"))
  await sleep(2000)
  const a = await svcRpc("notification_claim", { p_table: "leads", p_row_id: r.body.id })
  const tokenA = a.body?.find((d) => d.kind === "agency")?.claim_token
  const idA = a.body?.find((d) => d.kind === "agency")?.id
  sql(`update public.lead_notifications set claimed_at = now() - interval '11 minutes' where row_id='${r.body.id}'`)
  sweep() // libère (stale_claim)
  dueNow(r.body.id)
  const b = await svcRpc("notification_claim", { p_table: "leads", p_row_id: r.body.id })
  const tokenB = b.body?.find((d) => d.kind === "agency")?.claim_token
  const late = await svcRpc("notification_complete", { p_id: idA, p_claim_token: tokenA, p_outcome: "dead", p_error: "ancienne_execution" })
  const nul = await svcRpc("notification_complete", { p_id: idA, p_claim_token: null, p_outcome: "dead" })
  const mid = notifs(r.body.id).agency
  const good = await svcRpc("notification_complete", { p_id: idA, p_claim_token: tokenB, p_outcome: "sent" })
  const replay = await svcRpc("notification_complete", { p_id: idA, p_claim_token: tokenB, p_outcome: "dead" })
  check("f16.fencing", "jeton périmé ou absent → 'stale', aucune écriture ; seul le jeton courant enregistre ; rejeu après clôture refusé",
    tokenA && tokenB && tokenA !== tokenB && late.body === "stale" && nul.body === "stale" && mid.status === "sending" && good.body === "sent" && replay.body === "stale" && notifs(r.body.id).agency.status === "sent",
    { late: late.body, nul: nul.body, mid: mid.status, good: good.body, replay: replay.body })
  sql(`update public.lead_notifications set status='skipped' where row_id='${r.body.id}' and kind='prospect'`)
  setEndpoint(LOCAL_EP)
}

// ── F17. Cache de schéma périmé : un 404 ne déclenche jamais d'envoi direct ──
{
  sql("alter function public.notification_claim(text, uuid, integer) rename to notification_claim_masquee")
  await reloadSchema()
  const r = await submit("contact", contact("f17"))
  await sleep(3000)
  const direct = await notifyLead({ table: "leads", id: r.body.id }, SERVICE)
  const during = notifs(r.body.id)
  check("f17.cache", "fonction de réservation introuvable (cache périmé) : 503, aucun e-mail, suivi conservé « pending »", direct.status === 503 && outboxTo(M("f17")).length === 0 && during.agency?.status === "pending", { direct, during })
  sql("alter function public.notification_claim_masquee(text, uuid, integer) rename to notification_claim")
  await reloadSchema()
  backdate(r.body.id, "2 minutes")
  sweep()
  await sleep(4000)
  check("f17.reprise", "cache rétabli : envoi par le balayage, une seule fois", notifs(r.body.id).agency?.status === "sent" && outboxTo(M("f17")).length === 1, notifs(r.body.id))
}

// ── F18. Resend a accepté mais le résultat n'a pas été enregistré ───────────
{
  sql("revoke execute on function public.notification_complete(uuid, uuid, text, integer, text, text) from service_role")
  await reloadSchema()
  const r = await submit("contact", contact("f18"))
  await sleep(3000)
  const stuck = notifs(r.body.id)
  sql("grant execute on function public.notification_complete(uuid, uuid, text, integer, text, text) to service_role")
  await reloadSchema()
  sql(`update public.lead_notifications set claimed_at = now() - interval '11 minutes', created_at = created_at - interval '2 minutes' where row_id='${r.body.id}'`)
  const s = sweep()
  await sleep(4000)
  const n = notifs(r.body.id)
  check("f18.non_enregistre", "envoi accepté sans résultat enregistré → reste « sending », libéré, renvoyé avec la même clé → Resend rejoue, 1 seul e-mail",
    stuck.prospect?.status === "sending" && s.released === 2 && n.prospect?.status === "sent" && n.prospect.attempts === 2 && outboxTo(M("f18")).length === 1 && replaysTo(M("f18")).length === 1,
    { stuck, s, n, sent: outboxTo(M("f18")).length })
}

// ── F19. Au-delà de la conservation des clés Resend (24 h) : doublon possible ──
{
  edge({ RECETTE_IDEM_TTL_MS: "3000" }) // 24 h ramenées à 3 s
  const r = await submit("contact", contact("lostresponse-f19"))
  await sleep(4000)
  dueNow(r.body.id)
  sweep()
  await sleep(4000)
  const n = notifs(r.body.id).prospect
  const expired = lines("RECETTE-IDEM-EXPIRED").filter((m) => m.to.includes(M("lostresponse-f19"))).length
  check("f19.expiration", "comportement documenté : réponse perdue puis nouvel essai APRÈS expiration de la clé → 2 e-mails (doublon, jamais perte)",
    n?.status === "sent" && outboxTo(M("lostresponse-f19")).length === 2 && expired === 1, { n, sent: outboxTo(M("lostresponse-f19")).length, expired })
  edge()
}

// ── F20. Demande introuvable : jamais « skipped » côté agence ───────────────
{
  setEndpoint(DEAD_EP)
  const r = await submit("contact", contact("f20"))
  await sleep(2000)
  sql(`delete from public.leads where id='${r.body.id}'`)
  setEndpoint(LOCAL_EP)
  const f0 = failures()
  backdate(r.body.id, "2 minutes")
  sweep()
  await sleep(4000)
  const n = notifs(r.body.id)
  const alert = lines("RECETTE-OUTBOX").filter((m) => m.to.includes(M("alerte")) && m.text?.includes(r.body.id))
  sweep()
  check("f20.introuvable", "agence : « dead » record_missing + alerte « introuvable » + signalement ; accusé : skipped",
    n.agency?.status === "dead" && n.agency.last_error === "record_missing" && n.agency.alerted && alert.length === 1 && alert[0].text.includes("introuvable") && n.prospect?.status === "skipped" && failures() === f0 + 1,
    { n, alerts: alert.length, failures: failures() - f0 })
}

// ── F21. Alerte en échec : reprise persistante, sans doublon ───────────────
{
  edge({ RECETTE_NOTIFY_TO: M("agency500"), RECETTE_ALERT_TO: M("alerte-resend500") })
  const r = await submit("contact", contact("f21"))
  await sleep(3000)
  sql(`update public.lead_notifications set attempts = max_attempts - 1 where row_id='${r.body.id}' and kind='agency'`)
  dueNow(r.body.id); sweep(); await sleep(3000)
  const afterFail = notifs(r.body.id).agency
  const a1 = Number(sql(`select alert_attempts from public.lead_notifications where row_id='${r.body.id}' and kind='agency'`))
  sweep(); await sleep(2500)
  const a2 = Number(sql(`select alert_attempts from public.lead_notifications where row_id='${r.body.id}' and kind='agency'`))
  check("f21.echec_alerte", "agence « dead », alerte refusée par Resend → non marquée envoyée, pas de nouvel essai avant le délai (bail)", afterFail.status === "dead" && !afterFail.alerted && a1 === 1 && a2 === 1, { afterFail, a1, a2 })
  edge({ RECETTE_NOTIFY_TO: M("agency500") }) // Resend rétabli pour l'alerte
  sql(`update public.lead_notifications set alert_next_at = now() where row_id='${r.body.id}' and kind='agency'`)
  await Promise.all(Array.from({ length: 5 }, () => notifyLead({ mode: "sweep" }, SERVICE)))
  sweep(); await sleep(3000)
  const alerts = lines("RECETTE-OUTBOX").filter((m) => m.to.includes(M("alerte")) && m.text?.includes(r.body.id))
  check("f21.reprise", "alerte reprise automatiquement : 1 seule malgré 5 balayages simultanés, marquée envoyée", alerts.length === 1 && notifs(r.body.id).agency.alerted, { alerts: alerts.length })
  edge()
}

// ── F25. Alerte acceptée par Resend mais réponse perdue → rejouée, une seule alerte ──
async function alertScenario(tag, demandTag, env, waitMs) {
  edge({ RECETTE_NOTIFY_TO: M("agency500"), RECETTE_ALERT_TO: M(tag), ...env })
  const r = await submit("contact", contact(demandTag))
  await sleep(3000)
  sql(`update public.lead_notifications set attempts = max_attempts - 1 where row_id='${r.body.id}' and kind='agency'`)
  dueNow(r.body.id); sweep(); await sleep(3000)
  const afterLost = notifs(r.body.id).agency
  await sleep(waitMs)
  sql(`update public.lead_notifications set alert_next_at = now() where row_id='${r.body.id}' and kind='agency'`)
  sweep(); await sleep(3000)
  const n = notifs(r.body.id).agency
  const sent = outboxTo(M(tag)).length
  const replays = replaysTo(M(tag)).length
  edge()
  return { afterLost, n, sent, replays }
}
{
  const x = await alertScenario("alerte-lostresponse", "f25", {}, 0)
  check("f25.alerte_idempotente", "alerte acceptée mais réponse perdue : non marquée, reprise avec la même clé → Resend rejoue, 1 seule alerte réelle, marquée envoyée",
    x.afterLost.status === "dead" && !x.afterLost.alerted && x.n.alerted && x.sent === 1 && x.replays === 1, x)
}

// ── F26. Même cas, reprise APRÈS expiration de la clé (24 h simulées) → doublon documenté ──
{
  const x = await alertScenario("alerte-lostresponse-ttl", "f26", { RECETTE_IDEM_TTL_MS: "3000" }, 4000)
  check("f26.alerte_expiration", "comportement documenté : reprise de l'alerte après expiration de la clé → 2 alertes (doublon, jamais perte)",
    x.n.alerted && x.sent === 2 && x.replays === 0, x)
}

// ── F22. Retour arrière, étape 1 : notifications ouvertes vidangées, aucune orpheline ──
{
  setEndpoint(DEAD_EP)
  const p = await submit("contact", contact("f22-pending"))
  const f = await submit("contact", contact("f22-failed"))
  const sd = await submit("contact", contact("f22-sending"))
  await sleep(2000)
  sql(`update public.lead_notifications set status='failed', attempts=2, next_attempt_at=now()+interval '1 hour', last_error='http_500' where row_id='${f.body.id}'`)
  sql(`update public.lead_notifications set status='sending', attempts=1, claimed_at=now(), claim_token=gen_random_uuid() where row_id='${sd.body.id}'`)
  const open0 = openCount()
  psqlFile(ROLLBACK1)
  let refused = ""
  try { psqlFile(ROLLBACK2) } catch (e) { refused = String(e.stderr ?? e.message) }
  check("f22.refus", "étape 2 refusée tant que des notifications sont ouvertes (pending, failed, sending)", open0 >= 6 && refused.includes("Retour arrière refusé") && sql("select count(*) from cron.job where jobname='hamac-lead-notifications'") === "1", { open0, refused: refused.slice(0, 160) })
  // Nouvelle demande pendant la bascule : trigger d'origine (aucun suivi), appel ancien format.
  const legacyDemand = await submit("contact", contact("f22-nouvelle"))
  await sleep(1500)
  const viaOld = await notifyLead({ table: "leads", record: { id: legacyDemand.body.id } }, bearer(keys.VAULT_SERVICE_KEY))
  // Vidange : notify-lead rétablie, échéances avancées, réservation bloquée libérée.
  setEndpoint(LOCAL_EP)
  // Le temps est simulé : chaque tour avance les échéances (en réalité, au plus environ 4 h 30).
  for (let i = 0; i < 10 && openCount() > 0; i++) {
    sql(`update public.lead_notifications set created_at = created_at - interval '2 minutes', next_attempt_at = now() where status in ('pending','failed')`)
    sql(`update public.lead_notifications set claimed_at = now() - interval '11 minutes' where status = 'sending'`)
    sweep(); await sleep(3500)
  }
  const drained = ["f22-pending", "f22-failed", "f22-sending"].every((t) => outboxTo(M(t)).length === 1)
  check("f22.vidange", "pendant la bascule : les 3 demandes suivies sont envoyées une fois, la nouvelle part en mode compatibilité sans suivi recréé",
    openCount() === 0 && drained && viaOld.body?.mode === "legacy" && outboxTo(M("f22-nouvelle")).length === 1 && Object.keys(notifs(legacyDemand.body.id)).length === 0,
    { open: openCount(), viaOld: viaOld.body, nouvelle: notifs(legacyDemand.body.id) })
  psqlFile(ROLLBACK2)
  const def = sql("select pg_get_functiondef('private.notify_form_submission()'::regprocedure)")
  check("f22.finalisation", "étape 2 : trigger d'origine, tâche cron et fonctions retirées, suivi conservé", def.includes("notify_form: vault secret service_role absent") && sql("select count(*) from cron.job where jobname='hamac-lead-notifications'") === "0" && sql("select count(*) from pg_proc where proname like 'notification_%'") === "0" && Number(sql("select count(*) from public.lead_notifications")) > 0, null)
}

// ── F23. Après retour arrière : mode compatibilité, puis réapplication ───────
{
  await sleep(1000)
  const ids = []
  for (const t of ["f23-a", "f23-b", "f23-c"]) {
    const r = await submit("contact", contact(t))
    ids.push(r.body.id)
    const res = await notifyLead({ table: "leads", record: { id: r.body.id } }, bearer(keys.VAULT_SERVICE_KEY))
    if (res.body?.mode !== "legacy") console.error("f23: appel compat inattendu", res)
  }
  const sw = await notifyLead({ mode: "sweep" }, SERVICE)
  await sleep(500)
  check("f23.compat", "3 demandes reçues en mode compatibilité : envoyées une fois chacune ; un balayage égaré ne fabrique rien (503)",
    ["f23-a", "f23-b", "f23-c"].every((t) => outboxTo(M(t)).length === 1) && sw.status === 503, { sw })
  psqlFile(MIGRATION)
  sql("select cron.alter_job(jobid, active := false) from cron.job where jobname='hamac-lead-notifications'")
  setEndpoint(LOCAL_EP)
  await reloadSchema()
  const s = sweep()
  await sleep(3000)
  const r = await submit("contact", contact("f23-apres"))
  await sleep(3000)
  check("f23.reapplication", "réapplication : aucune des 3 demandes du mode compatibilité reprise (pas de doublon), nouvelle demande suivie et envoyée",
    s.backfilled === 0 && ids.every((i) => Object.keys(notifs(i)).length === 0) && ["f23-a", "f23-b", "f23-c"].every((t) => outboxTo(M(t)).length === 1) && notifs(r.body.id).agency?.status === "sent",
    { s, apres: notifs(r.body.id) })
}

// ── F24. Retour arrière forcé : rien ne disparaît en silence ───────────────
{
  setEndpoint(DEAD_EP)
  const r = await submit("estimation", { prenom: "Recette", nom: "Force", email: M("f24"), telephone: "0600000000", property_type: "Maison", city: "Oullins" })
  await sleep(2000)
  const f0 = failures()
  psqlFile(ROLLBACK1)
  psqlForce(ROLLBACK2)
  const n = notifs(r.body.id)
  check("f24.force", "étape 2 forcée : notifications restantes « dead » rollback_abandoned et signalées (2 lignes delivery_failures)",
    n.agency?.status === "dead" && n.agency.last_error === "rollback_abandoned" && n.prospect?.status === "dead" && failures() === f0 + 2 && openCount() === 0,
    { n, failures: failures() - f0 })
  psqlFile(MIGRATION)
  sql("select cron.alter_job(jobid, active := false) from cron.job where jobname='hamac-lead-notifications'")
  setEndpoint(LOCAL_EP)
  await reloadSchema()
  const r2 = await submit("contact", contact("f24-apres"))
  await sleep(3000)
  check("f24.reapplication", "réapplication après retour arrière forcé : circuit suivi de nouveau opérationnel", notifs(r2.body.id).agency?.status === "sent", notifs(r2.body.id))
}

sql("select cron.alter_job(jobid, active := true) from cron.job where jobname='hamac-lead-notifications'")

// ── Bilan d'isolation ──────────────────────────────────────────────────────
{
  const all = lines("RECETTE-OUTBOX").flatMap((m) => m.to)
  check("isolation", "tous les e-mails simulés vont à tristan+recette-…@otomateagency.com", all.length > 0 && all.every((t) => /^tristan\+recette-[a-z0-9-]+@otomateagency\.com$/.test(t)), [...new Set(all)].filter((t) => !t.startsWith("tristan+recette-")))
  check("isolation.blocked", "aucune requête vers un domaine interdit", logs().filter((l) => l.includes("RECETTE-BLOCKED")).length === 0, null)
}

console.log(JSON.stringify(results, null, 2))
