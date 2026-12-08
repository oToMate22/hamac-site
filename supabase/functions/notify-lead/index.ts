import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { authorizeServiceCaller, keyHeaders, serviceKey } from "../_shared/supabase-keys.ts"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const TEXT_MAX = 4000
const DEFAULT_FROM =
  "Hamac Investissements et Patrimoine <notifications@send.hamacpatrimoine.com>"
const DEFAULT_PROSPECT_FROM =
  "Hamac Investissements & Patrimoine <contact@send.hamacpatrimoine.com>"
const AGENCE_REPLY_TO = "agence@hamacpatrimoine.com"

type FormTable = "leads" | "estimation_submissions" | "offmarket_submissions"
type SendResult = { ok: boolean; status: number; providerId?: string; code?: string }

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })

function truncate(value: string): string {
  return value.length > TEXT_MAX ? value.slice(0, TEXT_MAX) : value
}

/** Champ affiché : tiret cadratin si absent, jamais null/undefined. */
function field(value: unknown): string {
  if (value === null || value === undefined) return "—"
  if (typeof value === "number" && Number.isFinite(value)) return truncate(String(value))
  if (typeof value !== "string") return "—"
  const trimmed = value.trim()
  return trimmed ? truncate(trimmed) : "—"
}

function parseRecipients(raw: string | undefined): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(",")) {
    const email = part.trim()
    if (!email || !EMAIL_RE.test(email) || seen.has(email.toLowerCase())) continue
    seen.add(email.toLowerCase())
    out.push(email)
  }
  return out
}

function formatParisDate(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!raw) return "—"
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return "—"
  const parts = new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? ""
  const day = get("day")
  const month = get("month")
  const year = get("year")
  const hour = get("hour")
  const minute = get("minute")
  if (!day || !month || !year || !hour || !minute) return "—"
  return `${day}/${month}/${year} ${hour}:${minute}`
}

async function sendResend(
  apiKey: string,
  body: Record<string, unknown>,
  idempotencyKey: string,
): Promise<SendResult> {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        // Même clé à chaque tentative : Resend n'envoie pas deux fois le même e-mail (24 h).
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    })
    let providerId: string | undefined
    let code: string | undefined
    try {
      const parsed = (await res.json()) as { id?: string; name?: string }
      if (res.ok) providerId = parsed.id
      else code = typeof parsed.name === "string" ? parsed.name.slice(0, 40) : undefined
    } catch {
      /* corps illisible : seul le statut HTTP compte */
    }
    return { ok: res.ok, status: res.status, providerId, code }
  } catch (err) {
    console.error(
      "[notify-lead] send error",
      err instanceof Error ? err.name : "unknown",
    )
    return { ok: false, status: 0 }
  }
}

function buildEmail(
  table: FormTable,
  record: Record<string, unknown>,
): { subject: string; text: string; replyTo: string | undefined } {
  const date = formatParisDate(record.created_at)

  if (table === "estimation_submissions") {
    const city = field(record.city)
    const email = field(record.email)
    const subject = `Nouvelle demande d'estimation — ${city}`
    const text = [
      `Prénom : ${field(record.prenom)}`,
      `Nom : ${field(record.nom)}`,
      `Email : ${email}`,
      `Téléphone : ${field(record.telephone)}`,
      `Type de bien : ${field(record.property_type)}`,
      `Commune : ${city}`,
      `Surface habitable (m²) : ${field(record.surface_habitable)}`,
      `Surface terrain (m²) : ${field(record.surface_terrain)}`,
      `Pièces : ${field(record.nombre_pieces)}`,
      `Chambres : ${field(record.nombre_chambres)}`,
      `Date : ${date}`,
      `Message : ${field(record.message)}`,
    ].join("\n")
    const replyRaw = typeof record.email === "string" ? record.email.trim() : ""
    return { subject: truncate(subject), text, replyTo: EMAIL_RE.test(replyRaw) ? replyRaw : undefined }
  }

  if (table === "offmarket_submissions") {
    const sector = field(record.sector)
    const email = field(record.email)
    const subject = `Nouvelle demande off-market — ${sector}`
    const text = [
      `Prénom : ${field(record.first_name)}`,
      `Nom : ${field(record.last_name)}`,
      `Email : ${email}`,
      `Téléphone : ${field(record.phone)}`,
      `Type de bien : ${field(record.property_type)}`,
      `Secteur : ${sector}`,
      `Budget : ${field(record.budget)}`,
      `Date : ${date}`,
    ].join("\n")
    const replyRaw = typeof record.email === "string" ? record.email.trim() : ""
    return { subject: truncate(subject), text, replyTo: EMAIL_RE.test(replyRaw) ? replyRaw : undefined }
  }

  // leads (défaut)
  const typeContact = field(record.type_contact)
  const bienRef = field(record.bien_ref)
  const email = field(record.email)
  let subject: string
  if (typeContact === "bien") {
    subject = `Nouvelle demande sur un bien — réf. ${bienRef}`
  } else if (typeContact === "contact") {
    subject = "Nouveau message depuis le formulaire de contact"
  } else {
    subject = `Nouveau contact — ${typeContact}`
  }

  const lines = [
    `Nom : ${field(record.nom)}`,
    `Email : ${email}`,
    `Téléphone : ${field(record.telephone)}`,
  ]
  if (typeContact === "bien") {
    lines.push(`Référence bien : ${bienRef}`)
  }
  lines.push(`Date : ${date}`, `Message : ${field(record.message)}`)

  const replyRaw = typeof record.email === "string" ? record.email.trim() : ""
  return {
    subject: truncate(subject),
    text: lines.join("\n"),
    replyTo: EMAIL_RE.test(replyRaw) ? replyRaw : undefined,
  }
}

const SIGNATURE = [
  "",
  "Bien cordialement,",
  "",
  "L'équipe Hamac Investissements & Patrimoine",
  "19 Bd Baron du Marais, 69110 Sainte-Foy-lès-Lyon",
  "04 78 85 08 27 — agence@hamacpatrimoine.com",
].join("\n")

/** Premier mot d'un champ texte : sert au « Bonjour <prénom> ». */
function prenom(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) {
      return value.trim().split(/\s+/)[0]
    }
  }
  return ""
}

function salutation(record: Record<string, unknown>, ...keys: string[]): string {
  const p = prenom(record, ...keys)
  return p ? `Bonjour ${p},` : "Bonjour,"
}

const LOGO_URL =
  "https://hamacpatrimoine.com/fr/images/Logo/logo-hamac-email.png"

const FONT = "font-family:Arial,Helvetica,sans-serif"

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/** Signature d'agence : logo hébergé sur le site, jamais de pièce jointe. */
function signatureHtml(): string {
  return [
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;">',
    "<tr>",
    '<td style="padding:0 0 24px 0;">',
    '<div style="height:1px;background-color:#e3e0da;font-size:0;line-height:0;">&nbsp;</div>',
    "</td>",
    "</tr>",
    "<tr>",
    '<td style="padding:0 0 16px 0;">',
    `<img src="${LOGO_URL}" width="180" height="36" alt="HAMAC Investissements &amp; Patrimoine" style="display:block;border:0;outline:none;text-decoration:none;width:180px;height:36px;">`,
    "</td>",
    "</tr>",
    "<tr>",
    `<td style="${FONT};font-size:13px;line-height:22px;color:#6b6b6b;">`,
    '<strong style="color:#142a38;font-size:14px;">L&#39;équipe Hamac Investissements &amp; Patrimoine</strong><br>',
    '04 78 85 08 27 &middot; <a href="mailto:agence@hamacpatrimoine.com" style="color:#142a38;text-decoration:none;">agence@hamacpatrimoine.com</a><br>',
    "19 Bd Baron du Marais, 69110 Sainte-Foy-lès-Lyon<br>",
    '<a href="https://hamacpatrimoine.com" style="color:#142a38;text-decoration:none;">hamacpatrimoine.com</a>',
    "</td>",
    "</tr>",
    "</table>",
  ].join("\n")
}

/** Corps HTML : tables et styles en ligne uniquement — Outlook ignore `<style>`. */
function confirmationHtml(hello: string, paragraphs: string[]): string {
  const body = paragraphs
    .map(
      (p) =>
        `<p style="margin:0 0 16px 0;${FONT};font-size:15px;line-height:24px;color:#1a1614;">${escapeHtml(p)}</p>`,
    )
    .join("\n")
  return [
    "<!DOCTYPE html>",
    '<html lang="fr">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>Hamac Investissements &amp; Patrimoine</title>",
    "</head>",
    '<body style="margin:0;padding:0;background-color:#f7f4ef;">',
    '<div style="display:none;font-size:1px;color:#f7f4ef;line-height:1px;max-height:0;max-width:0;overflow:hidden;">Nous avons bien reçu votre demande.</div>',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f7f4ef;">',
    "<tr>",
    '<td align="center" style="padding:24px 12px;">',
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;background-color:#ffffff;border-collapse:collapse;">',
    "<tr>",
    '<td bgcolor="#142a38" height="4" style="background-color:#142a38;height:4px;font-size:0;line-height:0;">&nbsp;</td>',
    "</tr>",
    "<tr>",
    '<td style="padding:32px;">',
    `<p style="margin:0 0 16px 0;${FONT};font-size:15px;line-height:24px;color:#1a1614;">${escapeHtml(hello)}</p>`,
    body,
    `<p style="margin:0 0 24px 0;${FONT};font-size:15px;line-height:24px;color:#1a1614;">Bien cordialement,</p>`,
    signatureHtml(),
    "</td>",
    "</tr>",
    "</table>",
    "</td>",
    "</tr>",
    "</table>",
    "</body>",
    "</html>",
  ].join("\n")
}

/** Version texte : même contenu, sans balise, pour les clients qui n'affichent pas le HTML. */
function confirmationText(hello: string, paragraphs: string[]): string {
  return [hello, "", paragraphs.join("\n\n"), SIGNATURE].join("\n")
}

function buildConfirmation(
  table: FormTable,
  record: Record<string, unknown>,
): { to: string; subject: string; text: string; html: string } | null {
  const rawEmail = typeof record.email === "string" ? record.email.trim() : ""
  if (!EMAIL_RE.test(rawEmail)) return null

  if (table === "estimation_submissions") {
    const city = field(record.city)
    const lieu = city === "—" ? "" : ` pour votre bien à ${city}`
    const hello = salutation(record, "prenom", "nom")
    const paragraphs = [
      `Nous avons bien reçu votre demande d'estimation${lieu} et nous vous en remercions.`,
      "Un membre de notre équipe vous contacte sous 24 heures ouvrées pour préciser votre projet et convenir, si vous le souhaitez, d'un rendez-vous sur place.",
      "Si vous avez une question d'ici là, notre agence répond au 04 78 85 08 27.",
    ]
    return {
      to: rawEmail,
      subject: truncate(
        city === "—"
          ? "Votre demande d'estimation — Hamac"
          : `Votre demande d'estimation — ${city}`,
      ),
      text: confirmationText(hello, paragraphs),
      html: confirmationHtml(hello, paragraphs),
    }
  }

  if (table === "offmarket_submissions") {
    const sector = field(record.sector)
    const secteur = sector === "—" ? "" : ` dans le secteur ${sector}`
    const hello = salutation(record, "first_name", "last_name")
    const paragraphs = [
      `Nous avons bien reçu votre inscription off-market${secteur} et nous vous en remercions.`,
      "Votre demande est traitée de façon confidentielle. Un membre de notre équipe vous contacte sous 24 heures ouvrées pour préciser votre recherche.",
      "Si vous avez une question d'ici là, notre agence répond au 04 78 85 08 27.",
    ]
    return {
      to: rawEmail,
      subject: truncate(
        sector === "—"
          ? "Votre inscription off-market — Hamac"
          : `Votre inscription off-market — ${sector}`,
      ),
      text: confirmationText(hello, paragraphs),
      html: confirmationHtml(hello, paragraphs),
    }
  }

  // leads — deux cas : demande sur un bien ou message de contact
  const typeContact = field(record.type_contact)
  if (typeContact === "bien") {
    const bienRef = field(record.bien_ref)
    const ref = bienRef === "—" ? "" : ` (réf. ${bienRef})`
    const hello = salutation(record, "nom")
    const paragraphs = [
      `Nous avons bien reçu votre demande concernant le bien${ref} et nous vous en remercions.`,
      "Un membre de notre équipe vous contacte sous 24 heures ouvrées pour vous répondre et, si vous le souhaitez, organiser une visite.",
      "Si vous avez une question d'ici là, notre agence répond au 04 78 85 08 27.",
    ]
    return {
      to: rawEmail,
      subject: truncate(`Votre demande sur un bien — réf. ${bienRef}`),
      text: confirmationText(hello, paragraphs),
      html: confirmationHtml(hello, paragraphs),
    }
  }

  const hello = salutation(record, "nom")
  const paragraphs = [
    "Nous avons bien reçu votre message et nous vous en remercions.",
    "Un membre de notre équipe vous répond sous 24 heures ouvrées.",
    "Si votre demande est urgente, vous pouvez nous joindre au 04 78 85 08 27.",
  ]
  return {
    to: rawEmail,
    subject: "Nous avons bien reçu votre message — Hamac",
    text: confirmationText(hello, paragraphs),
    html: confirmationHtml(hello, paragraphs),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Traitement fiabilisé (migration 20261209090000_lead_notifications.sql)
//
//   trigger / pg_cron ──► notify-lead { table, id } ou { mode: "sweep" }
//     1. notification_claim   réserve les envois dus (exclusif, SKIP LOCKED, jeton unique)
//     2. lecture de la demande en base (jamais confiance dans le corps reçu)
//     3. envoi Resend, clé d'idempotence stable par (table, demande, type)
//     4. notification_complete avec le jeton : sent | retry | dead | skipped
//        (un jeton périmé n'écrit rien : fencing)
//     5. alertes « agence en échec définitif » : reprise persistante, sans donnée personnelle
//
//   Ancien trigger ──► { table, record } SANS `id` : mode compatibilité (envoi direct),
//   uniquement pendant le déploiement et après le retour arrière. Même clé d'idempotence.
// ─────────────────────────────────────────────────────────────────────────────

type DeliveryKind = "agency" | "prospect"
type Delivery = {
  id: string
  source_table: FormTable
  row_id: string
  form: string
  kind: DeliveryKind
  attempts: number
  max_attempts: number
  claim_token: string | null
  first_attempt_at: string | null
  created_at: string
}
type Outcome = { outcome: "sent" | "retry" | "dead" | "skipped"; http?: number; error?: string; providerId?: string }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TABLES: FormTable[] = ["leads", "estimation_submissions", "offmarket_submissions"]
/** Resend conserve une clé d'idempotence 24 h : au-delà, un nouvel essai peut doubler l'envoi. */
const IDEMPOTENCY_WINDOW_MS = 23 * 3600 * 1000

/** Clé d'idempotence identique en mode normal et en mode compatibilité. */
const idempotencyKey = (table: string, rowId: string, kind: DeliveryKind) =>
  `hamac-notif-${table}-${rowId}-${kind}`

/** 4xx hors 408/409/429 : inutile de réessayer (adresse refusée, requête invalide). */
const isPermanent = (status: number) => status >= 400 && status < 500 && ![408, 409, 429].includes(status)

function classify(result: SendResult): Outcome {
  if (result.ok) return { outcome: "sent", http: result.status, providerId: result.providerId }
  if (result.status === 0) return { outcome: "retry", error: "unreachable" }
  // Même clé, contenu différent : Resend a déjà accepté une requête sous cette clé, mais
  // on ne peut pas prouver laquelle. Pas de nouvel essai aveugle : échec signalé, à vérifier.
  if (result.status === 409 && result.code === "invalid_idempotent_request") {
    return { outcome: "dead", http: 409, error: "idempotency_conflict" }
  }
  if (isPermanent(result.status)) return { outcome: "dead", http: result.status, error: `http_${result.status}` }
  return { outcome: "retry", http: result.status, error: `http_${result.status}${result.code ? `_${result.code}` : ""}`.slice(0, 60) }
}

type Ctx = {
  supabaseUrl: string
  key: string
  apiKey: string | undefined
  recipients: string[]
  from: string
  prospectFrom: string
  prospectReplyTo: string
}

class RpcError extends Error {
  constructor(fn: string, readonly status: number) {
    super(`rpc ${fn} ${status}`)
  }
}

async function rpc<T>(ctx: Ctx, fn: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${ctx.supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...keyHeaders(ctx.key) },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(8_000),
  })
  if (!res.ok) throw new RpcError(fn, res.status)
  return (await res.json()) as T
}

async function loadRecord(ctx: Ctx, table: FormTable, id: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(`${ctx.supabaseUrl}/rest/v1/${table}?id=eq.${id}&select=*`, {
    headers: keyHeaders(ctx.key),
    signal: AbortSignal.timeout(8_000),
  })
  if (!res.ok) throw new Error(`load ${table} ${res.status}`)
  const rows = (await res.json()) as Record<string, unknown>[]
  return rows[0] ?? null
}

async function deliver(
  ctx: Ctx,
  table: FormTable,
  rowId: string,
  kind: DeliveryKind,
  record: Record<string, unknown>,
): Promise<Outcome> {
  const key = idempotencyKey(table, rowId, kind)
  if (kind === "agency") {
    if (!ctx.apiKey || ctx.recipients.length === 0) return { outcome: "retry", error: "unconfigured" }
    const { subject, text, replyTo } = buildEmail(table, record)
    const body: Record<string, unknown> = {
      from: ctx.from,
      to: ctx.recipients,
      subject,
      text,
      headers: { "X-Entity-Ref-ID": rowId },
    }
    if (replyTo) body.reply_to = replyTo
    return classify(await sendResend(ctx.apiKey, body, key))
  }

  const confirmation = buildConfirmation(table, record)
  if (!confirmation) return { outcome: "skipped", error: "no_valid_email" }
  if (!ctx.apiKey) return { outcome: "retry", error: "unconfigured" }
  return classify(
    await sendResend(
      ctx.apiKey,
      {
        from: ctx.prospectFrom,
        to: [confirmation.to],
        subject: confirmation.subject,
        text: confirmation.text,
        html: confirmation.html,
        reply_to: ctx.prospectReplyTo,
        headers: { "X-Entity-Ref-ID": `${rowId}-accuse` },
      },
      key,
    ),
  )
}

/**
 * Alertes « notification agence définitivement perdue », reprises tant qu'elles ne sont pas
 * parties (bail + délai croissant en base, clé d'idempotence par ligne). Aucune donnée du prospect.
 */
async function processAlerts(ctx: Ctx): Promise<number> {
  const to = parseRecipients(Deno.env.get("ALERT_EMAIL_TO"))
  if (!ctx.apiKey || to.length === 0) return 0
  let rows: Delivery[]
  try {
    rows = await rpc<Delivery[]>(ctx, "notification_claim_alerts", { p_limit: 10 })
  } catch (err) {
    console.error("[notify-lead] alertes : réservation impossible", err instanceof Error ? err.message : "unknown")
    return 0
  }
  let sent = 0
  const alertFrom = Deno.env.get("ALERT_EMAIL_FROM")?.trim() || ctx.from
  for (const d of rows) {
    const row = d as Delivery & { last_error?: string | null; alert_attempts?: number }
    const text = [
      "Une demande reçue sur le site n'a pas pu être transmise à l'agence par e-mail.",
      "",
      `Formulaire : ${d.form}`,
      `Table : ${d.source_table}`,
      `Identifiant de la demande : ${d.row_id}`,
      `Reçue le : ${formatParisDate(d.created_at)}`,
      `Tentatives : ${d.attempts}`,
      `Dernière erreur : ${row.last_error ?? "—"}`,
      "",
      row.last_error === "record_missing"
        ? "La demande est introuvable en base (supprimée ?) : vérifier dans Supabase."
        : row.last_error === "idempotency_conflict"
          ? "Resend signale un envoi antérieur sous la même clé : vérifier dans Resend > Emails s'il est parti."
          : "La demande est bien enregistrée : la consulter dans Supabase (table ci-dessus) et la transmettre à l'agence.",
      "Suivi : table public.lead_notifications.",
    ].join("\n")
    const result = await sendResend(
      ctx.apiKey,
      { from: alertFrom, to, subject: `[Hamac] Demande ${d.form} non transmise à l'agence`, text },
      `hamac-alert-${d.id}`,
    )
    if (result.ok) {
      await rpc(ctx, "notification_mark_alerted", { p_id: d.id }).catch(() => null)
      sent++
    } else {
      console.error(`[notify-lead] ALERTE en échec status=${result.status} notif=${d.id} essai=${row.alert_attempts ?? "?"}`)
    }
  }
  return sent
}

async function processDelivery(
  ctx: Ctx,
  d: Delivery,
  records: Map<string, Promise<Record<string, unknown> | null>>,
): Promise<{ id: string; kind: DeliveryKind; status: string }> {
  if (d.first_attempt_at && Date.now() - Date.parse(d.first_attempt_at) > IDEMPOTENCY_WINDOW_MS) {
    // Au-delà de 24 h, Resend a oublié la clé : si un essai précédent était parti sans être
    // enregistré, celui-ci fera un doublon. Choix assumé : un doublon plutôt qu'une perte.
    console.warn(`[notify-lead] notif=${d.id} hors fenêtre d'idempotence Resend (24 h)`)
  }
  let outcome: Outcome
  try {
    const cacheKey = `${d.source_table}:${d.row_id}`
    if (!records.has(cacheKey)) records.set(cacheKey, loadRecord(ctx, d.source_table, d.row_id))
    const record = await records.get(cacheKey)!
    if (record) {
      outcome = await deliver(ctx, d.source_table, d.row_id, d.kind, record)
    } else {
      // Demande introuvable : l'agence n'a rien reçu, ce n'est jamais un succès silencieux.
      outcome = d.kind === "agency"
        ? { outcome: "dead", error: "record_missing" }
        : { outcome: "skipped", error: "record_missing" }
    }
  } catch (err) {
    console.error("[notify-lead] lecture de la demande impossible", err instanceof Error ? err.message : "unknown")
    outcome = { outcome: "retry", error: "db_unreachable" }
  }

  let status = "unknown"
  try {
    status =
      (await rpc<string | null>(ctx, "notification_complete", {
        p_id: d.id,
        p_claim_token: d.claim_token,
        p_outcome: outcome.outcome,
        p_http: outcome.http ?? null,
        p_error: outcome.error ?? null,
        p_provider_id: outcome.providerId ?? null,
      })) ?? "unknown"
  } catch (err) {
    // La ligne reste « sending » : le filet de sécurité la libère après stale_after.
    // L'idempotence Resend évite un second e-mail si celui-ci était parti (fenêtre de 24 h).
    console.error("[notify-lead] résultat non enregistré", err instanceof Error ? err.message : "unknown")
  }

  console.log(`[notify-lead] notif=${d.id} table=${d.source_table} kind=${d.kind} attempt=${d.attempts} -> ${status}${outcome.error ? ` (${outcome.error})` : ""}`)
  return { id: d.id, kind: d.kind, status }
}

/**
 * Mode compatibilité : appel de l'ANCIEN trigger ({ table, record } sans `id`), c'est-à-dire
 * migration pas encore appliquée ou retour arrière en cours. Il n'existe alors aucun suivi
 * pour cette demande : envoi direct, comme l'ancienne fonction, en relisant la demande en base.
 * La clé d'idempotence est la même qu'en mode normal : si un suivi existait malgré tout,
 * Resend ne renverrait pas l'e-mail (dans la fenêtre de 24 h).
 */
async function legacyDeliver(ctx: Ctx, table: FormTable, id: string): Promise<Response> {
  let record: Record<string, unknown> | null
  try {
    record = await loadRecord(ctx, table, id)
  } catch {
    return json({ error: "unavailable" }, 503)
  }
  if (!record) {
    console.error(`[notify-lead] compat : demande introuvable table=${table} id=${id}`)
    return json({ error: "record_missing" }, 404)
  }
  const results: Array<{ kind: DeliveryKind; status: string }> = []
  for (const kind of ["agency", "prospect"] as DeliveryKind[]) {
    const outcome = await deliver(ctx, table, id, kind, record)
    console.log(`[notify-lead] compat table=${table} kind=${kind} -> ${outcome.outcome}${outcome.error ? ` (${outcome.error})` : ""}`)
    results.push({ kind, status: outcome.outcome })
  }
  return json({ ok: true, mode: "legacy", processed: results })
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405)

  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim()
  const key = serviceKey()
  if (!supabaseUrl || !key) {
    console.error("[notify-lead] SUPABASE_URL ou clé de service absente")
    return json({ error: "unavailable" }, 500)
  }

  const auth = await authorizeServiceCaller(req, { supabaseUrl })
  if (auth !== "ok") {
    if (auth === "unverifiable") return json({ error: "unavailable" }, 503)
    return json({ error: "forbidden" }, auth === "missing" ? 401 : 403)
  }

  let payload: { table?: unknown; id?: unknown; record?: { id?: unknown } | null; mode?: unknown }
  try {
    payload = (await req.json()) as typeof payload
  } catch {
    return json({ error: "invalid_body" }, 400)
  }
  if (!payload || typeof payload !== "object") return json({ error: "invalid_body" }, 400)

  // Resend refuse tout caractère non-ASCII dans `from` (422).
  const fromEnv = Deno.env.get("LEAD_NOTIFY_FROM")?.trim()
  const ctx: Ctx = {
    supabaseUrl,
    key,
    apiKey: Deno.env.get("RESEND_API_KEY")?.trim() || undefined,
    recipients: parseRecipients(Deno.env.get("LEAD_NOTIFY_TO")),
    from: fromEnv && /^[\x00-\x7F]+$/.test(fromEnv) ? fromEnv : DEFAULT_FROM,
    prospectFrom: Deno.env.get("PROSPECT_FROM")?.trim() || DEFAULT_PROSPECT_FROM,
    prospectReplyTo: Deno.env.get("PROSPECT_REPLY_TO")?.trim() || AGENCE_REPLY_TO,
  }

  const sweep = payload.mode === "sweep"
  const table = (payload.table ?? "leads") as FormTable
  // Le format de l'appel désigne le circuit, pas la réponse (parfois périmée) de l'API.
  const legacyCall = !sweep && payload.id === undefined && payload.record !== undefined
  const id = legacyCall ? payload.record?.id : payload.id
  if (!sweep) {
    if (!TABLES.includes(table)) return json({ error: "invalid_table" }, 400)
    if (typeof id !== "string" || !UUID_RE.test(id)) return json({ error: "invalid_id" }, 400)
  }
  if (legacyCall) return legacyDeliver(ctx, table, id as string)

  let claimed: Delivery[]
  try {
    claimed = sweep
      ? await rpc<Delivery[]>(ctx, "notification_claim", { p_limit: 20 })
      : await rpc<Delivery[]>(ctx, "notification_claim", { p_table: table, p_row_id: id })
  } catch (err) {
    // Rien n'a été réservé : les lignes restent en file, le balayage reprendra.
    // Un 404 ici (cache de schéma périmé) ne déclenche JAMAIS d'envoi direct.
    console.error("[notify-lead] réservation impossible", err instanceof Error ? err.message : "unknown")
    return json({ error: "unavailable" }, 503)
  }

  const records = new Map<string, Promise<Record<string, unknown> | null>>()
  const results: Array<{ id: string; kind: DeliveryKind; status: string }> = []
  if (sweep) {
    // En série : respecte la limite de débit de Resend (quelques requêtes par seconde).
    for (const d of claimed) results.push(await processDelivery(ctx, d, records))
  } else {
    results.push(...(await Promise.all(claimed.map((d) => processDelivery(ctx, d, records)))))
  }
  const alerts = sweep || results.some((r) => r.kind === "agency" && r.status === "dead") ? await processAlerts(ctx) : 0

  return json({ ok: true, mode: sweep ? "sweep" : "record", processed: results, alerts })
})
