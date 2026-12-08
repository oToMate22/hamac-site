// ─────────────────────────────────────────────
// src/services/previewGuard.ts
// Une préversion Vercel est construite avec les variables de production : sans garde,
// un test sur une préversion créerait une vraie demande et préviendrait l'agence.
// ─────────────────────────────────────────────

/** Référence du projet Supabase de production. */
export const PROD_SUPABASE_REF = 'lxkhozdshbpdjnanbnzi'

export const PREVIEW_BLOCKED_MESSAGE =
  'Formulaire désactivé sur cette version de test : aucune demande n’est envoyée. Utilisez hamacpatrimoine.com ou appelez le 04 78 85 08 27.'

/**
 * Vrai si l'envoi doit être bloqué : build de préversion Vercel visant la base de production,
 * sauf dérogation explicite (VITE_ALLOW_PREVIEW_SUBMIT=true, à ne poser que sur une branche
 * de préversion reliée à une base de test).
 */
export function isPreviewSubmissionBlocked(env: {
  VERCEL_ENV?: string
  VITE_SUPABASE_URL?: string
  VITE_ALLOW_PREVIEW_SUBMIT?: string
}): boolean {
  if (env.VERCEL_ENV !== 'preview') return false
  if (env.VITE_ALLOW_PREVIEW_SUBMIT === 'true') return false
  return (env.VITE_SUPABASE_URL ?? '').includes(PROD_SUPABASE_REF)
}
