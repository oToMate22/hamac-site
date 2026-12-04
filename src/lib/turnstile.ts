// ─────────────────────────────────────────────
// src/lib/turnstile.ts
// Chargement du widget Cloudflare Turnstile et récupération d'un token
// au moment exact de l'envoi (les tokens expirent en 300 s et sont à usage
// unique : inutile de les demander à l'affichage du formulaire).
//
// Le token n'est PAS une preuve : il est vérifié côté serveur par l'Edge
// Function `submit-form` (siteverify). Ici on ne fait que le produire.
// ─────────────────────────────────────────────

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

const SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__hamacTurnstileOnload'

export const TURNSTILE_SITE_KEY = (import.meta.env.VITE_TURNSTILE_SITE_KEY ?? '').trim()

type TurnstileOptions = {
  sitekey: string
  action?: string
  appearance?: 'always' | 'execute' | 'interaction-only'
  execution?: 'render' | 'execute'
  theme?: 'light' | 'dark' | 'auto'
  language?: string
  callback?: (token: string) => void
  'error-callback'?: (code?: string) => void
  'expired-callback'?: () => void
  'timeout-callback'?: () => void
}

type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileOptions) => string | null | undefined
  execute: (widgetId: string) => void
  reset: (widgetId: string) => void
  remove: (widgetId: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
    __hamacTurnstileOnload?: () => void
  }
}

let loader: Promise<TurnstileApi | null> | null = null

/** Charge le script officiel une seule fois. `null` = widget indisponible. */
export function loadTurnstile(): Promise<TurnstileApi | null> {
  if (!TURNSTILE_SITE_KEY) return Promise.resolve(null)
  if (typeof window === 'undefined') return Promise.resolve(null)
  // Pendant le prerender (Chromium headless), on n'injecte rien :
  // le HTML statique ne doit pas embarquer de challenge.
  if (navigator.webdriver) return Promise.resolve(null)
  if (window.turnstile) return Promise.resolve(window.turnstile)
  if (loader) return loader

  loader = new Promise<TurnstileApi | null>((resolve) => {
    const finish = (api: TurnstileApi | null) => {
      clearTimeout(timer)
      resolve(api)
    }
    const timer = setTimeout(() => finish(null), 10_000)
    window.__hamacTurnstileOnload = () => finish(window.turnstile ?? null)
    const script = document.createElement('script')
    script.src = SCRIPT_SRC
    script.async = true
    script.defer = true
    script.onerror = () => finish(null)
    document.head.appendChild(script)
  })

  return loader
}

type Pending = {
  resolve: (token: string) => void
  reject: () => void
}

export type TurnstileHandle = {
  containerRef: RefObject<HTMLDivElement | null>
  /** Demande un token frais ; `null` si la vérification est impossible. */
  getToken: (timeoutMs?: number) => Promise<string | null>
  reset: () => void
  status: 'loading' | 'ready' | 'unavailable'
}

export function useTurnstile(action: string): TurnstileHandle {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const widgetIdRef = useRef<string | null>(null)
  // Élément dans lequel le widget courant a été rendu. Le conteneur peut
  // n'apparaître qu'après le chargement des données (fiche bien) ou être
  // remplacé entre deux rendus : on compare pour savoir s'il faut (re)rendre.
  const renderedInRef = useRef<HTMLDivElement | null>(null)
  const pendingRef = useRef<Pending | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'unavailable'>('loading')

  const removeWidget = useCallback(() => {
    const id = widgetIdRef.current
    widgetIdRef.current = null
    renderedInRef.current = null
    if (id && window.turnstile) {
      try {
        window.turnstile.remove(id)
      } catch {
        /* widget déjà détruit */
      }
    }
  }, [])

  /**
   * Rend le widget dans le conteneur actuellement monté, s'il ne l'est pas déjà.
   * Renvoie l'identifiant du widget, ou `null` si le conteneur ou l'API manquent.
   */
  const ensureWidget = useCallback(
    (api: TurnstileApi | null | undefined): string | null => {
      const container = containerRef.current
      if (!api || !container) return null
      if (widgetIdRef.current && renderedInRef.current === container) return widgetIdRef.current
      // Le conteneur a changé (ou a été démonté puis remonté) : l'ancien widget est orphelin.
      if (widgetIdRef.current) removeWidget()

      let id: string | null = null
      try {
        id =
          api.render(container, {
            sitekey: TURNSTILE_SITE_KEY,
            action,
            // N'apparaît que si Cloudflare juge une interaction nécessaire.
            appearance: 'interaction-only',
            // Pas de token avant l'appel explicite à execute().
            execution: 'execute',
            theme: 'light',
            language: 'fr',
            callback: (token) => {
              pendingRef.current?.resolve(token)
              pendingRef.current = null
            },
            'error-callback': () => {
              pendingRef.current?.reject()
              pendingRef.current = null
            },
            'timeout-callback': () => {
              pendingRef.current?.reject()
              pendingRef.current = null
            },
            'expired-callback': () => {
              pendingRef.current?.reject()
              pendingRef.current = null
            },
          }) ?? null
      } catch {
        id = null
      }
      widgetIdRef.current = id
      renderedInRef.current = id ? container : null
      return id
    },
    [action, removeWidget],
  )

  // Chargement du script, puis premier rendu si le conteneur est déjà là.
  useEffect(() => {
    let cancelled = false

    loadTurnstile().then((api) => {
      if (cancelled) return
      if (!api) {
        setStatus('unavailable')
        return
      }
      // Conteneur absent : pas une panne, il sera rendu dès son apparition (effet ci-dessous).
      if (ensureWidget(api)) setStatus('ready')
    })

    return () => {
      cancelled = true
      pendingRef.current?.reject()
      pendingRef.current = null
      removeWidget()
    }
  }, [ensureWidget, removeWidget])

  // À chaque rendu : si le conteneur vient d'apparaître ou a été remplacé
  // (fiche bien chargée après coup, navigation d'un bien à l'autre), on y
  // rend le widget. Sans effet tant que rien n'a changé.
  useEffect(() => {
    if (!window.turnstile || !containerRef.current) return
    if (renderedInRef.current === containerRef.current) return
    if (ensureWidget(window.turnstile)) setStatus('ready')
  })

  const getToken = useCallback(
    async (timeoutMs = 20_000): Promise<string | null> => {
      const api = window.turnstile ?? (await loadTurnstile())
      if (!api) return null
      // Dernier filet : rend le widget maintenant s'il ne l'a pas encore été.
      const fresh = !(widgetIdRef.current && renderedInRef.current === containerRef.current)
      const id = ensureWidget(api)
      if (!id) return null

      return new Promise<string | null>((resolve) => {
        let settled = false
        const done = (token: string | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          pendingRef.current = null
          resolve(token)
        }
        const timer = setTimeout(() => done(null), timeoutMs)
        pendingRef.current = { resolve: (token) => done(token), reject: () => done(null) }
        try {
          if (!fresh) api.reset(id)
          api.execute(id)
        } catch {
          done(null)
        }
      })
    },
    [ensureWidget],
  )

  const reset = useCallback(() => {
    const id = widgetIdRef.current
    if (id && window.turnstile) {
      try {
        window.turnstile.reset(id)
      } catch {
        /* ignoré */
      }
    }
  }, [])

  return { containerRef, getToken, reset, status }
}
