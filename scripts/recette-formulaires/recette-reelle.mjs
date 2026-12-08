// Recette réelle des 4 formulaires — UNIQUEMENT vers l'adresse OTOMATE de Tristan.
// Pile isolée (base locale) + vrais envois Resend. Aucun contact avec la base de production,
// aucun destinataire de production : LEAD_NOTIFY_TO, accusés et alertes = tristan@otomateagency.com.
//
// Préparation (voir docs/fiabilisation-formulaires.md § 5) :
//   bash scripts/recette-formulaires/up.sh
//   RECETTE_RESEND_LIVE=1 RECETTE_RESEND_KEY=<clé Resend dédiée « recette »> \
//   RECETTE_NOTIFY_TO=tristan@otomateagency.com RECETTE_ALERT_TO=tristan@otomateagency.com \
//   bash scripts/recette-formulaires/edge.sh
//   node scripts/recette-formulaires/recette-reelle.mjs            # 8 e-mails réels (4 agence + 4 accusés)
// Sans le mode réel, le script refuse de s'exécuter, sauf `--simulation` (Resend simulé).
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

const TO = "tristan@otomateagency.com"
const ALLOWED = /^tristan(\+[a-z0-9-]+)?@otomateagency\.com$/i
const BASE = "http://127.0.0.1:54399"
const simulation = process.argv.includes("--simulation")
const keys = Object.fromEntries(
  readFileSync(new URL("./.work/keys.env", import.meta.url), "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)),
)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sql = (q) =>
  execFileSync("docker", ["exec", "hamac-recette-db", "psql", "-U", "postgres", "-d", "postgres", "-tAc", q], { encoding: "utf8" }).trim()

// ── Garde-fous avant tout envoi ────────────────────────────────────────────
const env = Object.fromEntries(
  execFileSync("docker", ["inspect", "hamac-recette-edge", "-f", "{{range .Config.Env}}{{println .}}{{end}}"], { encoding: "utf8" })
    .split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)),
)
const live = env.RECETTE_RESEND_LIVE === "1"
const recipients = [env.LEAD_NOTIFY_TO, env.ALERT_EMAIL_TO].flatMap((v) => (v ?? "").split(",").map((s) => s.trim()))
if (!recipients.every((r) => ALLOWED.test(r))) {
  console.error("REFUS : destinataire hors tristan@otomateagency.com dans la pile :", recipients)
  process.exit(1)
}
if (!live && !simulation) {
  console.error("REFUS : la pile n'est pas en mode réel (RECETTE_RESEND_LIVE=1). Ajouter --simulation pour un essai à blanc.")
  process.exit(1)
}
if (live && simulation) {
  console.error("REFUS : --simulation demandé alors que la pile est en mode réel.")
  process.exit(1)
}
console.error(`Mode : ${live ? "RÉEL (Resend)" : "simulation"} — agence et accusés vers ${TO}`)

// ── Les 4 formulaires ──────────────────────────────────────────────────────
const stamp = new Date().toISOString().slice(0, 16).replace("T", " ")
const message = `[RECETTE HAMAC] Recette réelle ${stamp} — test, ne pas traiter.`
const forms = [
  ["contact", "leads", { nom: "Recette Contact", email: TO, telephone: "0600000000", message, type_contact: "contact" }],
  ["bien", "leads", { nom: "Recette Bien", email: TO, telephone: "0600000000", message, type_contact: "bien", bien_ref: "85972208" }],
  ["estimation", "estimation_submissions", { prenom: "Recette", nom: "Estimation", email: TO, telephone: "0600000000", property_type: "Maison", city: "Oullins", message }],
  ["offmarket", "offmarket_submissions", { first_name: "Recette", last_name: "Offmarket", email: TO, phone: "0600000000", sector: "Écully" }],
]

let ip = 40
const results = []
for (const [form, table, data] of forms) {
  const res = await fetch(`${BASE}/functions/v1/submit-form`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:5173", "x-recette-ip": `198.18.1.${ip++}`, apikey: keys.ANON_KEY, authorization: `Bearer ${keys.ANON_KEY}` },
    body: JSON.stringify({ form, turnstileToken: "PASS", data }),
  })
  const body = await res.json().catch(() => null)
  results.push({ form, table, status: res.status, id: body?.id })
  await sleep(1500) // limite de débit Resend
}
await sleep(8000)

let ok = true
for (const r of results) {
  const rows = r.id
    ? sql(`select kind || ':' || status || ':' || attempts || ':' || coalesce(provider_id, '-') from public.lead_notifications where row_id = '${r.id}' order by kind`).split("\n")
    : []
  const good = r.status === 200 && rows.length === 2 && rows.every((x) => x.split(":")[1] === "sent")
  ok &&= good
  console.log(`${good ? "OK " : "KO "} ${r.form.padEnd(10)} HTTP ${r.status}  ${rows.join("  ")}`)
}
const outgoing = execFileSync("sh", ["-c", "docker logs hamac-recette-edge 2>&1 | grep -E 'RECETTE-LIVE|RECETTE-OUTBOX|RECETTE-LIVE-REFUS' || true"], { encoding: "utf8" })
if (outgoing.includes("RECETTE-LIVE-REFUS")) {
  ok = false
  console.log("KO  un envoi vers un destinataire non autorisé a été bloqué par le harnais")
}
console.log(ok ? "\nRecette réelle : OK. Vérifier la réception des 8 e-mails et les identifiants ci-dessus dans Resend > Emails." : "\nRecette réelle : ÉCHEC, voir ci-dessus.")
process.exit(ok ? 0 : 1)
