// Recette de fiabilité des notifications (A1, A2) — environnement isolé uniquement.
// Panne, reprise, idempotence, non-duplication, escalade, alerte, clés, retour arrière.
// Usage : node fiabilite-tests.mjs > resultats.json   (journal lisible sur stderr)
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

const BASE = "http://127.0.0.1:54399"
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
  check("f1.unique", "1 seul accusé, clé Idempotency-Key hamac-notif-<id de suivi>", mails.length === 1 && /^hamac-notif-[0-9a-f-]{36}$/.test(mails[0].idempotency_key), mails.map((m) => m.idempotency_key))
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

// ── F4. Concurrence : 5 appels simultanés → 1 seul e-mail par type ──────────
{
  setEndpoint(DEAD_EP)
  const r = await submit("offmarket", { first_name: "Recette", last_name: "Concurrence", email: M("f4"), phone: "0600000000", sector: "Écully" })
  await sleep(2000)
  setEndpoint(LOCAL_EP)
  const calls = await Promise.all([1, 2, 3, 4, 5].map(() => notifyLead({ table: "offmarket_submissions", id: r.body.id }, SERVICE)))
  await sleep(1000)
  const processed = calls.reduce((acc, c) => acc + (c.body?.processed?.length ?? 0), 0)
  const n = notifs(r.body.id)
  const agency = lines("RECETTE-OUTBOX").filter((m) => m.to.includes(AGENCE) && m.headers?.["X-Entity-Ref-ID"] === r.body.id)
  check("f4.concurrence", "5 appels parallèles : 2 envois au total (1 agence, 1 accusé), aucun doublon", processed === 2 && agency.length === 1 && outboxTo(M("f4")).length === 1 && n.agency.attempts === 1, { statuses: calls.map((c) => c.status), processed, agency: agency.length })
  const again = await notifyLead({ table: "offmarket_submissions", id: r.body.id }, SERVICE)
  check("f4.rejeu", "rappel après envoi : rien à traiter", again.status === 200 && again.body?.processed?.length === 0, again.body)
  const legacy = await notifyLead({ table: "offmarket_submissions", record: { id: r.body.id } }, SERVICE)
  check("f4.compat", "ancien format { table, record } accepté (transition)", legacy.status === 200 && legacy.body?.processed?.length === 0, legacy.body)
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
  sql(`select vault.create_secret('${keys.SERVICE_KEY}','service_role')`)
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
  const bad = await notifyLead({ table: "users", id: "x" }, SERVICE)
  const badId = await notifyLead({ table: "leads", id: "1 or 1=1" }, SERVICE)
  check("f13.input", "table inconnue et identifiant non UUID refusés (400)", bad.status === 400 && badId.status === 400, [bad.body, badId.body])
}

// ── F14. Droits : rien n'est exposé à la clé publique ──────────────────────
{
  const anon = { apikey: keys.ANON_KEY, authorization: `Bearer ${keys.ANON_KEY}`, "content-type": "application/json" }
  const sel = await fetch(`${BASE}/rest/v1/lead_notifications?select=id&limit=1`, { headers: anon })
  const rpcs = await Promise.all(["notification_claim", "notification_complete", "notification_mark_alerted", "notification_health"].map((fn) =>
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

// ── F16. Retour arrière puis ré-application de la migration ────────────────
{
  psqlFile(`${ROOT}supabase/fiabilisation/rollback.sql`)
  const def = sql("select pg_get_functiondef('private.notify_form_submission()'::regprocedure)")
  const job = sql("select count(*) from cron.job where jobname='hamac-lead-notifications'")
  check("f16.rollback", "rollback.sql : trigger d'origine restauré, tâche cron retirée, données conservées", def.includes("notify_form: vault secret service_role absent") && job === "0" && Number(sql("select count(*) from public.lead_notifications")) > 0, { job })
  // F17. Nouvelle fonction + ancien trigger (état pendant le déploiement et après retour arrière SQL).
  // Le réseau de la base est interne : l'appel du trigger d'origine vers la prod échoue sans sortir.
  await sleep(2000)
  const before = lines("RECETTE-OUTBOX").length
  const rl = await submit("contact", contact("f17"))
  const legacy = await notifyLead({ table: "leads", record: { id: rl.body?.id } }, SERVICE)
  await sleep(1000)
  const agencyMails = lines("RECETTE-OUTBOX").slice(before).filter((m) => m.to.includes(AGENCE))
  check("f17.compat", "sans les fonctions de suivi, l'ancien format envoie directement agence + accusé (1 fois chacun)", legacy.status === 200 && legacy.body?.mode === "legacy" && legacy.body.processed.every((p) => p.status === "sent") && outboxTo(M("f17")).length === 1 && agencyMails.length === 1, [legacy, agencyMails.length])
  const sw = await notifyLead({ mode: "sweep" }, SERVICE)
  await sleep(500)
  check("f17.sweep", "un balayage reçu sans fonctions de suivi ne fabrique aucun e-mail", sw.status === 200 && sw.body?.legacy === true && sw.body.processed.length === 0 && lines("RECETTE-OUTBOX").length === before + 2, sw)
  psqlFile(`${ROOT}supabase/migrations/20261209090000_lead_notifications.sql`)
  setEndpoint(LOCAL_EP)
  await sleep(2000) // rechargement asynchrone du cache de schéma PostgREST
  const r = await submit("contact", contact("f16"))
  await sleep(3000)
  check("f16.reapply", "migration ré-appliquée sans erreur, envoi de nouveau OK", notifs(r.body.id).agency?.status === "sent", notifs(r.body.id))
}

sql("select cron.alter_job(jobid, active := true) from cron.job where jobname='hamac-lead-notifications'")

// ── Bilan d'isolation ──────────────────────────────────────────────────────
{
  const all = lines("RECETTE-OUTBOX").flatMap((m) => m.to)
  check("isolation", "tous les e-mails simulés vont à tristan+recette-…@otomateagency.com", all.length > 0 && all.every((t) => /^tristan\+recette-[a-z0-9-]+@otomateagency\.com$/.test(t)), [...new Set(all)].filter((t) => !t.startsWith("tristan+recette-")))
  check("isolation.blocked", "aucune requête vers un domaine interdit", logs().filter((l) => l.includes("RECETTE-BLOCKED")).length === 0, null)
}

console.log(JSON.stringify(results, null, 2))
