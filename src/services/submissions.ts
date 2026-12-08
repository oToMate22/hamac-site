// ─────────────────────────────────────────────
// src/services/submissions.ts
// Envoi unique des 4 formulaires vers l'Edge Function `submit-form`.
// Remplace l'insertion anonyme directe : plus aucune clé publique ne peut
// écrire dans les tables depuis le navigateur.
// ─────────────────────────────────────────────

import { FunctionsFetchError, FunctionsRelayError } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'
import { isPreviewSubmissionBlocked, PREVIEW_BLOCKED_MESSAGE } from './previewGuard'

export type FormKind = 'contact' | 'bien' | 'estimation' | 'offmarket'

export type FieldError = { field: string; message: string }

export type SubmissionErrorCode = 'turnstile' | 'rate_limited' | 'invalid' | 'network' | 'unavailable' | 'server'

export class SubmissionError extends Error {
  code: SubmissionErrorCode
  fields: FieldError[]

  constructor(code: SubmissionErrorCode, message: string, fields: FieldError[] = []) {
    super(message)
    this.name = 'SubmissionError'
    this.code = code
    this.fields = fields
  }
}

const MESSAGES = {
  turnstile: 'La vérification anti-robot n’a pas abouti. Rechargez la page et réessayez.',
  rate_limited: 'Trop de demandes envoyées depuis votre connexion. Merci de réessayer dans quelques minutes ou de nous appeler.',
  invalid: 'Certaines informations sont invalides. Vérifiez vos coordonnées.',
  network:
    'Votre demande n’a pas pu être envoyée : la connexion semble interrompue. Vérifiez votre réseau puis réessayez, ou appelez-nous au 04 78 85 08 27.',
  unavailable:
    'Notre service est momentanément indisponible. Merci de réessayer dans quelques minutes ou de nous appeler au 04 78 85 08 27.',
  server: 'Une erreur est survenue. Merci de réessayer ou de nous contacter par téléphone.',
} as const

type ErrorBody = { error?: string; fields?: FieldError[] }

async function readErrorBody(error: unknown): Promise<ErrorBody | null> {
  const context = (error as { context?: unknown })?.context
  if (context && typeof (context as Response).json === 'function') {
    try {
      return (await (context as Response).json()) as ErrorBody
    } catch {
      return null
    }
  }
  return null
}

/**
 * @param data charge utile telle qu'attendue par la table cible
 * @param turnstileToken token Cloudflare, vérifié côté serveur
 * @returns l'identifiant de la ligne créée (ou null)
 */
export async function submitForm(
  form: FormKind,
  data: Record<string, unknown>,
  turnstileToken: string | null,
): Promise<string | null> {
  if (isPreviewSubmissionBlocked(import.meta.env)) throw new SubmissionError('unavailable', PREVIEW_BLOCKED_MESSAGE)
  if (!turnstileToken) throw new SubmissionError('turnstile', MESSAGES.turnstile)

  try {
    const { data: response, error } = await supabase.functions.invoke('submit-form', {
      body: { form, turnstileToken, data },
    })

    if (error) {
      // Requête jamais arrivée (réseau coupé, DNS, bloqueur) : ce n'est pas une erreur serveur.
      if (error instanceof FunctionsFetchError) throw new SubmissionError('network', MESSAGES.network)
      if (error instanceof FunctionsRelayError) throw new SubmissionError('unavailable', MESSAGES.unavailable)
      const body = await readErrorBody(error)
      switch (body?.error) {
        case 'turnstile_failed':
          throw new SubmissionError('turnstile', MESSAGES.turnstile)
        case 'rate_limited':
          throw new SubmissionError('rate_limited', MESSAGES.rate_limited)
        case 'unavailable':
          throw new SubmissionError('unavailable', MESSAGES.unavailable)
        case 'invalid_payload':
          throw new SubmissionError(
            'invalid',
            body.fields?.[0]?.message ?? MESSAGES.invalid,
            body.fields ?? [],
          )
        default:
          throw new SubmissionError('server', MESSAGES.server)
      }
    }

    const id = (response as { id?: string } | null)?.id
    // Sans identifiant, l'enregistrement n'est pas confirmé : pas de generate_lead.
    if (!id) throw new SubmissionError('server', MESSAGES.server)
    return id
  } catch (err) {
    if (err instanceof SubmissionError) throw err
    throw new SubmissionError('network', MESSAGES.network)
  }
}

/** Message affichable, quel que soit l'erreur remontée. */
export function submissionErrorMessage(error: unknown): string {
  return error instanceof SubmissionError ? error.message : MESSAGES.server
}
