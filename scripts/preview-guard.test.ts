// Garde des préversions Vercel : aucune soumission vers la base de production.
import assert from 'node:assert/strict'
import { isPreviewSubmissionBlocked } from '../src/services/previewGuard'

const PROD = 'https://lxkhozdshbpdjnanbnzi.supabase.co'
const cases: Array<[string, Parameters<typeof isPreviewSubmissionBlocked>[0], boolean]> = [
  ['préversion + base de prod → bloqué', { VERCEL_ENV: 'preview', VITE_SUPABASE_URL: PROD }, true],
  ['production → autorisé', { VERCEL_ENV: 'production', VITE_SUPABASE_URL: PROD }, false],
  ['local (pas de VERCEL_ENV) → autorisé', { VERCEL_ENV: '', VITE_SUPABASE_URL: PROD }, false],
  ['préversion + base de test → autorisé', { VERCEL_ENV: 'preview', VITE_SUPABASE_URL: 'http://127.0.0.1:54398' }, false],
  ['préversion + prod + dérogation explicite → autorisé', { VERCEL_ENV: 'preview', VITE_SUPABASE_URL: PROD, VITE_ALLOW_PREVIEW_SUBMIT: 'true' }, false],
  ['préversion + prod + dérogation mal écrite → bloqué', { VERCEL_ENV: 'preview', VITE_SUPABASE_URL: PROD, VITE_ALLOW_PREVIEW_SUBMIT: '1' }, true],
]
for (const [label, env, expected] of cases) {
  assert.equal(isPreviewSubmissionBlocked(env), expected, label)
  console.log(`OK  ${label}`)
}
