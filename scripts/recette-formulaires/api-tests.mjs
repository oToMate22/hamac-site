// Recette API des formulaires Hamac — environnement isolé uniquement (127.0.0.1:54399).
// Usage : node api-tests.mjs > resultats.json
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

const BASE = "http://127.0.0.1:54399"
if (!BASE.startsWith("http://127.0.0.1")) throw new Error("refus : cible non locale")
const keys = Object.fromEntries(
  readFileSync(new URL("./.work/keys.env", import.meta.url), "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)),
)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let ipSeq = 10
const freshIp = () => `198.51.100.${ipSeq++}`

const sql = (q) =>
  execFileSync("docker", ["exec", "hamac-recette-db", "psql", "-U", "supabase_admin", "-d", "postgres", "-tAc", q], { encoding: "utf8" }).trim()

const outbox = () =>
  execFileSync("sh", ["-c", "docker logs hamac-recette-edge 2>&1"], { encoding: "utf8", maxBuffer: 64e6 })
    .split("\n")
    .filter((l) => l.includes("[RECETTE-OUTBOX]"))
    .map((l) => JSON.parse(l.slice(l.indexOf("{"))))

async function submit(form, data, { token = "PASS", ip = freshIp(), origin = "http://localhost:5173", raw } = {}) {
  const res = await fetch(`${BASE}/functions/v1/submit-form`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, "x-recette-ip": ip, apikey: keys.ANON_KEY, authorization: `Bearer ${keys.ANON_KEY}` },
    body: raw ?? JSON.stringify({ form, turnstileToken: token, data }),
  })
  let body = null
  try { body = await res.json() } catch {}
  return { status: res.status, body, acao: res.headers.get("access-control-allow-origin") }
}

const results = []
const check = (id, label, ok, detail) => {
  results.push({ id, label, ok: !!ok, detail })
  console.error(`${ok ? "OK " : "KO "} ${id} ${label}${ok ? "" : " → " + JSON.stringify(detail)}`)
}

const M = (f) => `tristan+recette-${f}@otomateagency.com`
const valid = {
  contact: { nom: "Recette Contact", email: M("contact"), telephone: "06 00 00 00 00", message: "[RECETTE HAMAC] [Projet: Vendre] demande de test", type_contact: "contact" },
  bien: { nom: "Recette Bien", email: M("bien"), telephone: "+33 6 00 00 00 00", message: "[RECETTE HAMAC] visite", type_contact: "bien", bien_ref: "85972208" },
  estimation: { prenom: "Recette", nom: "Estimation", email: M("estimation"), telephone: "0600000000", property_type: "Appartement", city: "Oullins", surface_habitable: "72", nombre_pieces: 3, nombre_chambres: 2, surface_terrain: "", message: "[RECETTE HAMAC] estimation" },
  offmarket: { first_name: "Recette", last_name: "Off-Market", email: M("offmarket"), phone: "06.00.00.00.00", property_type: "Maison", sector: "Ouest lyonnais", budget: "800 000 – 1 200 000 €" },
}
const table = { contact: "leads", bien: "leads", estimation: "estimation_submissions", offmarket: "offmarket_submissions" }

// ── 1. Soumissions valides + enregistrement + notifications ────────────────
for (const form of Object.keys(valid)) {
  const before = outbox().length
  const r = await submit(form, valid[form])
  check(`${form}.valid`, "soumission valide → 200 + id", r.status === 200 && r.body?.ok && r.body?.id, r)
  if (!r.body?.id) continue
  const row = JSON.parse(sql(`select to_jsonb(t) from public.${table[form]} t where id='${r.body.id}'`) || "null")
  check(`${form}.db`, "ligne enregistrée", !!row, row)
  if (form === "contact" || form === "bien") {
    check(`${form}.db.data`, "données exactes (normalisées)", row.nom === valid[form].nom && row.email === valid[form].email && row.type_contact === form && row.telephone === valid[form].telephone.replace(/[\s.]/g, "") && row.message === valid[form].message, row)
  }
  if (form === "bien") check("bien.ref", "référence du bien enregistrée", row.bien_ref === "85972208", row.bien_ref)
  if (form === "estimation") check("estimation.db.data", "données exactes (entiers convertis, vide → null)", row.surface_habitable === 72 && row.nombre_pieces === 3 && row.surface_terrain === null && row.city === "Oullins" && row.prenom === "Recette", row)
  if (form === "offmarket") check("offmarket.db.data", "données exactes", row.first_name === "Recette" && row.phone === "0600000000" && row.budget === valid.offmarket.budget, row)
  await sleep(2500)
  const mails = outbox().slice(before)
  const agence = mails.find((m) => m.to.includes(M("agence")))
  const accuse = mails.find((m) => m.to.includes(valid[form].email))
  check(`${form}.notif.agence`, "notification interne vers Tristan uniquement", agence && agence.to.length === 1, mails.map((m) => ({ to: m.to, subject: m.subject })))
  check(`${form}.notif.accuse`, "accusé de réception prospect", !!accuse && accuse.html_len > 0, accuse?.subject)
  check(`${form}.notif.isolation`, "aucun destinataire hors tristan+…@otomateagency.com", mails.every((m) => m.to.every((t) => /^tristan\+recette-[a-z0-9-]+@otomateagency\.com$/.test(t))), mails.map((m) => m.to))
  if (form === "bien") check("bien.notif.ref", "référence du bien dans les e-mails", agence?.subject.includes("85972208") && accuse?.subject.includes("85972208"), [agence?.subject, accuse?.subject])
  results.push({ id: `${form}.mails`, mails: mails.map((m) => ({ from: m.from, to: m.to, subject: m.subject, reply_to: m.reply_to, text: m.text })) })
}

// ── 2. Champs obligatoires et validation ───────────────────────────────────
const required = { contact: ["nom", "email", "telephone"], bien: ["nom", "email", "telephone", "bien_ref"], estimation: ["nom", "prenom", "email", "telephone", "property_type", "city"], offmarket: ["first_name", "last_name", "email", "phone"] }
for (const [form, fields] of Object.entries(required)) {
  for (const f of fields) {
    const data = { ...valid[form] }; delete data[f]
    const r = await submit(form, data)
    check(`${form}.required.${f}`, `champ ${f} absent → 400`, r.status === 400 && r.body?.fields?.some((e) => e.field === f), r.body)
  }
}
const invalids = [
  ["contact", { nom: "Robot 2000" }, "nom avec chiffres"],
  ["contact", { email: "pas-un-email" }, "e-mail invalide"],
  ["contact", { email: "x@yopmail.com" }, "e-mail jetable"],
  ["contact", { telephone: "12" }, "téléphone trop court"],
  ["contact", { message: "a".repeat(2001) }, "message > 2000 caractères"],
  ["bien", { bien_ref: "../../etc" }, "référence du bien invalide"],
  ["estimation", { surface_habitable: "-5" }, "surface négative"],
  ["offmarket", { budget: "x".repeat(81) }, "budget > 80 caractères"],
]
for (const [form, patch, label] of invalids) {
  const r = await submit(form, { ...valid[form], ...patch })
  check(`${form}.invalid.${label}`, `${label} → 400`, r.status === 400 && r.body?.error === "invalid_payload", r.body)
}
const intl = await submit("contact", { ...valid.contact, nom: "Zoë O’Brien-Lefèvre", telephone: "+41 79 000 00 00" })
check("contact.valid.intl", "accents, apostrophe typographique, numéro suisse acceptés", intl.status === 200, intl.body)

// ── 3. Turnstile et requêtes invalides ─────────────────────────────────────
const tcases = [["", "missing_token"], ["FAIL", "invalid-input-response"], ["DOWN", "siteverify_unreachable"], ["BADHOST", "hostname_mismatch"], ["BADACTION", "action_mismatch"], ["x".repeat(3000), "token_too_long"]]
for (const [token, reason] of tcases) {
  const count = sql("select count(*) from public.leads")
  const r = await submit("contact", valid.contact, { token })
  check(`turnstile.${reason}`, `jeton ${reason} → 403 sans insertion`, r.status === 403 && r.body?.reason === reason && sql("select count(*) from public.leads") === count, r.body)
}
let r = await submit(null, null, { raw: "{pas du json" })
check("req.invalid_body", "corps non JSON → 400", r.status === 400 && r.body?.error === "invalid_body", r.body)
r = await submit("autre", valid.contact)
check("req.invalid_form", "formulaire inconnu → 400", r.status === 400 && r.body?.error === "invalid_form", r.body)
r = await fetch(`${BASE}/functions/v1/submit-form`, { method: "GET" })
check("req.method", "GET → 405", r.status === 405, r.status)
r = await submit("contact", { ...valid.contact, nom: "Origine Externe" }, { origin: "https://evil.example", token: "FAIL" })
check("cors.evil", "origine étrangère : pas d'en-tête CORS", r.acao === null, r.acao)

// ── 4. Quota par IP (5 / 10 min) ───────────────────────────────────────────
const ip = freshIp()
const statuses = []
for (let i = 0; i < 6; i++) statuses.push((await submit("contact", { ...valid.contact, nom: "Recette Quota" }, { ip })).status)
check("throttle.ip", "6e envoi depuis la même IP → 429", statuses.slice(0, 5).every((s) => s === 200) && statuses[5] === 429, statuses)
check("throttle.noinsert", "le refus 429 n'enregistre rien", sql("select count(*) from public.leads where nom='Recette Quota'") === "5", sql("select count(*) from public.leads where nom='Recette Quota'"))

// ── 5. Double soumission simultanée ────────────────────────────────────────
const dbl = await Promise.all([1, 2].map(() => submit("contact", { ...valid.contact, nom: "Recette Doublon" })))
check("double.server", "deux envois identiques simultanés → 2 lignes (aucune déduplication serveur)", dbl.every((x) => x.status === 200), dbl.map((x) => x.status))
results.push({ id: "double.rows", count: sql("select count(*) from public.leads where nom='Recette Doublon'") })

// ── 6. Accès direct à la base avec la clé publique ─────────────────────────
const anon = { apikey: keys.ANON_KEY, authorization: `Bearer ${keys.ANON_KEY}`, "content-type": "application/json" }
for (const t of ["leads", "estimation_submissions", "offmarket_submissions"]) {
  const ins = await fetch(`${BASE}/rest/v1/${t}`, { method: "POST", headers: anon, body: JSON.stringify(t === "offmarket_submissions" ? { first_name: "Intrus", last_name: "Direct", email: "a@b.fr", phone: "0600000000" } : t === "leads" ? { nom: "Intrus", email: "a@b.fr", type_contact: "contact" } : { nom: "Intrus", prenom: "Direct", email: "a@b.fr", telephone: "0600000000", property_type: "x", city: "y" }) })
  const sel = await fetch(`${BASE}/rest/v1/${t}?select=*&limit=1`, { headers: anon })
  check(`rls.${t}`, "INSERT et SELECT directs refusés à anon", ins.status >= 401 && sel.status >= 401, [ins.status, sel.status, await sel.text()])
}
for (const fn of ["claim_form_slot", "delivery_failure_record", "dashboard_metrics_read"]) {
  const x = await fetch(`${BASE}/rest/v1/rpc/${fn}`, { method: "POST", headers: anon, body: "{}" })
  check(`rpc.${fn}`, "fonction interdite à anon", x.status >= 401, x.status)
}

// ── 7. Échec Resend sur l'accusé → demande conservée, envoi remis en file (plus de perte) ──
const notif = (id, kind) => JSON.parse(sql(`select coalesce(to_jsonb(n), 'null') from public.lead_notifications n where row_id='${id}' and kind='${kind}'`) || "null")
r = await submit("contact", { ...valid.contact, nom: "Recette Resend", email: "tristan+recette-resend500@otomateagency.com" })
await sleep(2500)
let n = r.body?.id ? notif(r.body.id, "prospect") : null
check("resend.prospect500", "accusé en échec 500 : demande enregistrée, accusé « failed » à retenter, agence envoyée", r.status === 200 && n?.status === "failed" && n?.attempts === 1 && n?.last_http === 500 && new Date(n.next_attempt_at) > new Date() && notif(r.body.id, "agency")?.status === "sent", n)
r = await submit("contact", { ...valid.contact, nom: "Recette Resend", email: "tristan+recette-resenddown@otomateagency.com" })
await sleep(2500)
n = r.body?.id ? notif(r.body.id, "prospect") : null
check("resend.prospectdown", "Resend injoignable : accusé « failed » (unreachable), à retenter", r.status === 200 && n?.status === "failed" && n?.last_error === "unreachable", n)

// ── 8. Noms avec initiale (A4) ─────────────────────────────────────────────
for (const nom of ["J. Dupont", "Jean-P. Martin", "St. Pierre", "Dupont J."]) {
  const x = await submit("contact", { ...valid.contact, nom })
  check(`names.ok.${nom}`, `« ${nom} » accepté`, x.status === 200, x.body)
}
for (const nom of ["www.site.com", "J..Dupont", ".Dupont", "J.Dupont", "Jean 2. Dupont"]) {
  const x = await submit("contact", { ...valid.contact, nom })
  check(`names.ko.${nom}`, `« ${nom} » refusé`, x.status === 400 && x.body?.fields?.[0]?.field === "nom", x.body)
}
const off = await submit("offmarket", { ...valid.offmarket, first_name: "J.", last_name: "Dupont" })
check("names.ok.offmarket", "initiale acceptée aussi en off-market", off.status === 200, off.body)

console.log(JSON.stringify(results, null, 2))
