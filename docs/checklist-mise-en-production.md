# Checklist de mise en production — fiabilisation des formulaires (PR #2)

Détails techniques : `docs/fiabilisation-formulaires.md`. Cocher chaque ligne dans l'ordre. **Ne rien sauter.**

## A. Avant le GO (vérifications du 8 décembre 2026, sans effet sur la production)

| # | Contrôle | Résultat | Preuve |
|---|---|---|---|
| A1 | Clé Vault `service_role` acceptée par l'API de production | ✅ 200, réponse vide | `net.http_get` lecture seule, requête 1899 ; jeton `service_role`, projet `lxkhozdshbpdjnanbnzi`, émis le 28/04/2026, expire en 2036 |
| A2 | Plateforme réelle : un jeton falsifié est refusé avant la résolution du chemin | ✅ 401 partout (falsifié, `alg: none`, expiré, non-JWT), y compris sur la table absente | Témoin : clé publique authentique → 404 sur la table absente, 405 sur `notify-lead` (GET, aucun envoi) |
| A3 | DKIM d'envoi | ✅ publié | `resend._domainkey.send.hamacpatrimoine.com` |
| A4 | Adresse de retour (bounces) | ✅ présente, à confirmer dans Resend | `bounce.send.hamacpatrimoine.com` → CNAME `send.forge.rmta.net` (MX `feedback.forge.rmta.net`, SPF) |
| A5 | DMARC | ⚠️ `p=none` (surveillance seule) | `_dmarc.hamacpatrimoine.com` ; amélioration possible plus tard, hors lot |
| A6 | Historique des échecs en production (30 j) | ✅ 0 ligne `delivery_failures` pour 53 demandes | Lecture seule, sans donnée personnelle |
| A7 | Destinataire des alertes | ✅ `ALERT_EMAIL_TO` déjà = tristan@otomateagency.com | Empreinte du secret identique ; déjà utilisé par les alertes du catalogue. **Aucune modification nécessaire.** |
| A8 | Turnstile côté serveur | ✅ `TURNSTILE_HOSTNAMES` absent → liste du code : `hamacpatrimoine.com`, `www`, `localhost` (pas `vercel.app`) | `supabase secrets list` (noms seulement) |
| A9 | Widget Turnstile de production | ✅ refusé sur `127.0.0.1` (erreur 110200) · ⚠️ **accepté sur `localhost`** | Page de test locale, jeton jamais utilisé |
| A10 | Préversions Vercel | ✅ protégées par connexion Vercel (302 vers la page de connexion) ; ✅ garde du site testée sur une build de préversion identique : message affiché, aucune requête émise | `curl` ; navigateur (build locale `VERCEL_ENV=preview`, URL factice) |
| A11 | Idempotence (notifications et alertes) | ✅ 83/83 + 48/48 en recette isolée, dont F25/F26 (alertes) | `scripts/recette-formulaires/` |
| A12 | Recette réelle des 4 formulaires | ⏳ prête, en attente de votre clé Resend dédiée | `recette-reelle.mjs` validé à blanc : 4/4, 8 notifications « sent » ; refus si destinataire hors tristan@otomateagency.com |

## B. Manipulations à faire par Tristan (regroupées)

1. **Resend** (5 min, lecture) : se connecter, ouvrir *Domains* → `send.hamacpatrimoine.com` : statut *Verified*, enregistrements au vert, et confirmer que l'adresse de retour personnalisée est bien `bounce` (cible `rmta.net`). Puis *Emails* : filtrer sur 30 jours, noter `bounced` / `complained` (attendu : 0 vers l'agence).
2. **Recette réelle** (10 min, 8 e-mails vers tristan@otomateagency.com uniquement) : créer dans Resend une clé *Sending access* limitée à `send.hamacpatrimoine.com`, nommée « recette », puis lancer :
   ```bash
   bash scripts/recette-formulaires/up.sh
   ```
   ```bash
   RECETTE_RESEND_LIVE=1 RECETTE_RESEND_KEY=<clé recette> RECETTE_NOTIFY_TO=tristan@otomateagency.com RECETTE_ALERT_TO=tristan@otomateagency.com bash scripts/recette-formulaires/edge.sh
   ```
   ```bash
   node scripts/recette-formulaires/recette-reelle.mjs
   ```
   Vérifier les 8 e-mails (4 agence, 4 accusés), « Afficher l'original » → SPF/DKIM/DMARC `pass`. Puis `bash scripts/recette-formulaires/down.sh` et révoquer la clé « recette ». (Ou me donner le GO et la clé dans un fichier local hors Git : je lance et je vérifie.)
3. **Vercel** (facultatif, 2 min) : se connecter à Vercel dans le panneau navigateur pour que je vérifie la garde directement sur la préversion de la PR (sans soumettre).
4. **Supervision externe** (facultatif, 10 min, gratuit) : créer un compte Healthchecks.io, un contrôle « Hamac notifications » (période 10 min, grâce 20 min, alerte e-mail + SMS ou messagerie), puis stocker son URL de ping dans Vault (`select vault.create_secret('https://hc-ping.com/…', 'healthcheck_ping_url');`) et appliquer `supabase/fiabilisation/supervision-healthchecks.sql` après la migration.

## C. Jour J (après GO final, heure creuse)

- [ ] C1. PR #2 relue et fusionnée dans `main`.
- [ ] C2. Noter la version actuelle de `notify-lead` et `submit-form` (tableau de bord > Edge Functions).
- [ ] C3. Refaire le pré-contrôle Vault (A1) : 200 attendu, sinon **arrêt**.
- [ ] C4. `supabase functions deploy notify-lead` — **en premier**.
- [ ] C5. Appliquer `supabase/migrations/20261209090000_lead_notifications.sql` — **ensuite seulement**.
- [ ] C6. `supabase functions deploy submit-form`.
- [ ] C7. Déploiement Vercel de `main` (front : messages, garde des préversions) — automatique à la fusion.
- [ ] C8. Contrôles immédiats :
  ```sql
  select public.notification_health();
  select jobname, schedule, active from cron.job where jobname = 'hamac-lead-notifications';
  ```
- [ ] C9. (Si B4 fait) appliquer `supabase/fiabilisation/supervision-healthchecks.sql`, puis vérifier le premier ping dans Healthchecks.io.

`LEAD_NOTIFY_TO` et `ALERT_EMAIL_TO` ne sont **pas** modifiés. Aucun e-mail de test n'est envoyé en production : la première vraie demande sert de contrôle (C10).

## D. Surveillance après mise en production

| Quand | Quoi | Attendu |
|---|---|---|
| Première vraie demande | `select kind, status, attempts, last_error from public.lead_notifications order by created_at desc limit 4;` | 2 lignes `sent`, 1 tentative ; l'agence confirme la réception |
| J+1 | `select public.notification_health();` | `pending_over_30min = 0`, `dead_agency = 0`, `alerts_unsent = 0` |
| J+1 | Tableau de bord : échecs de transmission | 0 |
| J+1 | Journaux `notify-lead` (tableau de bord Supabase) | aucun `réservation impossible`, `hors fenêtre d'idempotence` ni `ALERTE en échec` |
| J+7 | Mêmes contrôles + Resend > Emails | aucun `bounced` vers l'agence |
| En continu | Healthchecks.io (si activé) | pings réguliers, aucun `/fail` |

**Signaux d'alerte et réponse :**

- E-mail « [Hamac] Demande … non transmise à l'agence » : ouvrir la demande indiquée dans Supabase et la transmettre à la main ; consulter `last_error`.
- `pending_over_30min > 0` : vérifier les journaux de `notify-lead` et l'état de Resend.
- Problème grave : retour arrière en deux temps (`rollback-1-drain.sql`, vidange, `rollback-2-finalize.sql`), § 7 de `docs/fiabilisation-formulaires.md`.

## E. Après la mise en production (hors de ce lot)

- Mission distincte : migration des clés Supabase historiques (échéance début 2027), y compris `hamac-catalog-sync`.
- Retirer `localhost` de la liste du widget Turnstile (Cloudflare) et fixer `TURNSTILE_HOSTNAMES=hamacpatrimoine.com,www.hamacpatrimoine.com` en production, pour qu'un poste de développement ne puisse plus créer de vraie demande.
- DMARC : passer progressivement de `p=none` à `quarantine` après analyse des rapports.
