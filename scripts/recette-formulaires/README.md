# Recette isolée des formulaires

Rejoue la recette des 4 formulaires **sans toucher à la production et sans envoyer d'e-mail**.
Rapport de référence : `docs/recette-formulaires-2026-12-08.md`.

```bash
bash scripts/recette-formulaires/up.sh          # monte la pile, applique les migrations 20261209*, preuve d'isolation
node scripts/recette-formulaires/api-tests.mjs > /dev/null        # 83 contrôles (4 formulaires), résultat sur stderr
node scripts/recette-formulaires/fiabilite-tests.mjs > /dev/null  # 48 contrôles : pannes, concurrence, fencing, idempotence, auth, retour arrière
bash scripts/recette-formulaires/down.sh        # supprime tout
```

Tests dans le navigateur :

1. `node scripts/recette-formulaires/front-proxy.mjs &` (port 54398 : `apimo-proxy` vers la prod en lecture, tout le reste vers la pile isolée).
2. Créer `.env.recette.local` (ignoré par Git) :
   ```
   VITE_SUPABASE_URL=http://127.0.0.1:54398
   VITE_SUPABASE_ANON_KEY=<ANON_KEY de scripts/recette-formulaires/.work/keys.env>
   VITE_TURNSTILE_SITE_KEY=1x00000000000000000000AA
   VITE_GA_MEASUREMENT_ID=
   ```
3. `npx vite --mode recette --port 5175`, puis supprimer `.env.recette.local` à la fin.

Lire les e-mails interceptés :

```bash
docker logs hamac-recette-edge 2>&1 | grep RECETTE-OUTBOX
```

Variables de `up.sh` :

- `RECETTE_SKIP_MIGRATIONS=1` : pile identique à la prod actuelle (sans `lead_notifications`).
- `RECETTE_KEY_MODE=new` : crée le secret Vault `notify_secret_key` (clé `sb_secret_…` locale) pour tester le nouveau mode d'authentification.
- `bash edge.sh` recrée seulement le conteneur des fonctions (après modification du code). Variables : `RECETTE_IDEM_TTL_MS` (conservation des clés d'idempotence simulées, 24 h par défaut), `RECETTE_NOTIFY_VERIFY_JWT=0` (simule `verify_jwt = false`), `RECETTE_ALERT_TO` (destinataire des alertes, `tristan+…` uniquement).
- Comme en production, le secret Vault `service_role` est un JWT distinct de la clé des fonctions (vérifié par la plateforme, voir `docs/fiabilisation-formulaires.md` § 1.2).

Pilotage des pannes (harness/patch.ts) : jeton Turnstile `FAIL`, `DOWN`, `BADHOST`, `BADACTION` ; adresse prospect contenant `resend500` ou `resenddown` ; `RECETTE_NOTIFY_TO=tristan+recette-agency500@otomateagency.com bash up.sh` pour faire échouer la notification agence. Adresse prospect contenant `invalid422` (refus définitif), `flaky` (1er essai en 500) ou `lostresponse` (accepté par Resend puis réponse perdue) ; Resend émulé respecte l'en-tête `Idempotency-Key` comme le vrai : conservation 24 h (`[RECETTE-IDEM-EXPIRED]` au-delà), même contenu rejoué (`[RECETTE-REPLAY]`), contenu différent refusé en 409 (`[RECETTE-CONFLICT]`).

Recette réelle des 4 formulaires (uniquement vers tristan@otomateagency.com) : `recette-reelle.mjs`, voir `docs/checklist-mise-en-production.md` (B2) ; `--simulation` pour un essai à blanc.

Envoi réel contrôlé (uniquement vers Tristan, voir `docs/fiabilisation-formulaires.md` § 5) : `RECETTE_RESEND_LIVE=1 RECETTE_RESEND_KEY=… RECETTE_NOTIFY_TO=tristan+recette-agence@otomateagency.com bash edge.sh`. Toute adresse hors `tristan(+…)@otomateagency.com` est alors bloquée par le harness.

Règles : ne jamais mettre une vraie clé Resend ni une adresse d'agent dans cette pile sans accord explicite de Tristan.
