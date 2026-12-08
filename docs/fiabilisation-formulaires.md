# Fiabilisation des formulaires — décembre 2026

Branche `fix/fiabilisation-formulaires` (PR #2). Fait suite à la recette du 8 décembre 2026 (`docs/recette-formulaires-2026-12-08.md`, anomalies A1 à A7), puis à l'audit de la PR (commit `0998be4`, 9 points, traités au § 9).
**Rien n'est déployé en production.** Aucun e-mail réel n'a été envoyé. Aucun secret ni aucune donnée de production n'a été modifié. La migration des clés Supabase n'est pas faite dans ce lot.

## 1. Ce qui change

### A1 — Plus aucune perte silencieuse de notification

Avant : le trigger SQL appelait `notify-lead` une seule fois (pg_net, « fire and forget »). Si la fonction était injoignable, en erreur ou si Resend refusait, l'e-mail était perdu sans trace (le journal `delivery_failures` n'était alimenté que si la fonction s'exécutait).

Après :

| Élément | Rôle |
|---|---|
| Table `public.lead_notifications` | Une ligne par demande et par destinataire (`agency` = agence, `prospect` = accusé de réception). Contrainte unique : impossible d'avoir deux suivis pour la même demande. |
| Statuts | `pending` → `sending` → `sent` ; sinon `failed` (nouvel essai programmé), `dead` (échec définitif), `skipped` (accusé sans objet : prospect sans e-mail valide ou demande supprimée). |
| Trigger | Inscrit la notification **dans la même transaction que la demande**, puis réveille `notify-lead` avec les seuls identifiants `{table, id}` (aucune donnée personnelle dans la file pg_net). Une erreur de réveil ne bloque jamais l'enregistrement de la demande. |
| Réservation exclusive + jeton | `notification_claim` (`FOR UPDATE SKIP LOCKED`) pose un **jeton de réservation unique** (`claim_token`). `notification_complete` n'écrit que si le jeton fourni est celui de la réservation en cours : une exécution périmée reçoit `stale` et ne modifie rien (fencing). |
| Nouveaux essais | 1 min, 5 min, 15 min, 1 h, 3 h ; 6 tentatives au plus (environ 4 h 20), puis `dead`. Une erreur 4xx définitive (hors 408, 409, 429) passe directement en `dead`. |
| Anti-doublon côté Resend | `Idempotency-Key: hamac-notif-<table>-<demande>-<agency|prospect>`, **identique en mode normal et en mode compatibilité**. Resend conserve la clé 24 h (voir § 1.3). |
| Balayage pg_cron (toutes les 2 min) | Recrée les suivis manquants, libère les envois bloqués depuis plus de 10 min, signale une seule fois dans `delivery_failures` toute notification **agence ou accusé** non envoyée après 30 min ou en échec définitif (en SQL pur : indépendant de `notify-lead` et de Resend), relance `notify-lead` s'il reste des envois ou des alertes dus. |
| Demande introuvable | Agence : `dead` (`record_missing`) + alerte + signalement, jamais `skipped`. Accusé : `skipped`. |
| Alerte | Notification agence en échec définitif : un e-mail **sans donnée personnelle** à `ALERT_EMAIL_TO`. **Reprise persistante** : si l'alerte échoue, elle est retentée (5 min, 10 min, 20 min… plafonné à 6 h, 12 essais, environ 2 jours) ; la réservation sert de bail et la clé `hamac-alert-<id>` évite les doublons. |
| Supervision | `select public.notification_health();` (compteurs, dont `alerts_unsent`, et plus ancienne en attente). |

Agence et prospect sont suivis séparément : un échec de l'accusé n'empêche pas la notification agence, et inversement. **Le signalement SQL concerne les deux** (`agency_notify` et `prospect_confirm`) ; **l'alerte e-mail ne concerne que l'agence**.

#### 1.1 Mode compatibilité (déploiement et retour arrière)

Le circuit est désigné par **le format de l'appel**, pas par une réponse de l'API :

- `{table, id}` (nouveau trigger) ou `{mode: "sweep"}` (pg_cron) : circuit suivi. Si la réservation échoue, **y compris un 404 dû à un cache de schéma PostgREST périmé**, la fonction répond 503 et n'envoie rien ; le suivi reste en file et le balayage reprend (test F17).
- `{table, record}` **sans `id`** : seul l'ancien trigger envoie ce format, donc la migration n'est pas (ou plus) appliquée. Envoi direct, comme l'ancienne fonction, en relisant la demande en base. Même clé d'idempotence : si un suivi existait malgré tout pour cette demande, Resend ne renverrait pas l'e-mail dans les 24 h (test F4).

#### 1.2 Authentification de `notify-lead`, indépendante de `verify_jwt`

Les Edge Functions n'ont pas accès au secret JWT historique (seulement `SUPABASE_JWKS` pour les nouveaux jetons). La fonction accepte donc :

1. une clé `sb_secret_…` strictement égale à l'une de `SUPABASE_SECRET_KEYS` ;
2. un JWT strictement égal à `SUPABASE_SERVICE_ROLE_KEY` ;
3. un autre JWT annonçant le rôle `service_role` (cas réel : le secret Vault `service_role`, émis le 28 avril 2026, différent de la clé des fonctions) **seulement après que la plateforme a vérifié sa signature** : requête à PostgREST avec ce jeton, qui refuse en 401 tout jeton falsifié, expiré ou signé avec un autre secret. Résultat mis en cache 10 min.

Tout le reste est refusé (clé publishable, anon, JWT falsifié, `alg: none`, expiré, non-JWT). Testé avec `verify_jwt` désactivé (F13).

#### 1.3 Idempotence Resend : ce qui est garanti, ce qui ne l'est pas

Resend (documentation officielle) : clé conservée **24 h** ; même clé et même contenu → même réponse sans renvoi ; même clé et contenu différent → 409 `invalid_idempotent_request` ; requête concurrente → 409 `concurrent_idempotent_requests` (réessayable).

- **Garanti et testé** : réponse perdue après acceptation (F5), résultat non enregistré en base (F18), 23 appels simultanés (F4), transition entre les deux circuits (F4) → un seul e-mail.
- **Non garanti** : si un essai a été accepté par Resend sans que le résultat soit connu, et que le nouvel essai a lieu **plus de 24 h après**, Resend a oublié la clé et l'e-mail part une seconde fois (F19, démontré). Le calendrier (6 essais en environ 4 h 20) rend ce cas impossible en fonctionnement normal ; il suppose une panne de notre côté (base ou `notify-lead`) de près de 20 h juste après un envoi ambigu. Choix assumé : **un doublon plutôt qu'une perte**. La fonction journalise `hors fenêtre d'idempotence` dans ce cas.
- 409 `invalid_idempotent_request` (contenu différent sous la même clé, par exemple destinataires modifiés entre deux essais) : un envoi antérieur a eu lieu, mais on ne peut pas prouver lequel → `dead` (`idempotency_conflict`) + alerte invitant à vérifier dans Resend, sans nouvel essai aveugle.

### A2 — Messages d'erreur justes

- Base indisponible ou quota illisible : `submit-form` répond désormais `503 unavailable` (« Notre service est momentanément indisponible… ») au lieu du message de quota (429). Le 429 est réservé à un vrai dépassement.
- Coupure réseau : « Votre demande n'a pas pu être envoyée : la connexion semble interrompue. Vérifiez votre réseau puis réessayez, ou appelez-nous au 04 78 85 08 27. »
- Noms à initiale : « J. Dupont » est accepté. Le point n'est admis que directement après une lettre et suivi d'un espace ou de la fin (`J.Dupont`, `..`, `.Dupont`, `J.-P` restent refusés). Les contraintes en base acceptaient déjà le point ; aucune autre ouverture.
- Nouveau code analytique `unavailable` (`src/analytics/events.ts`, `tracking/README.md`).

### Préversions Vercel (point 8 de l'audit)

Constat :

- Les préversions sont construites avec les variables de production : elles visent la base de production (Vercel permet des valeurs différentes par environnement, mais il n'existe pas de base de test Supabase ; la fonction « branching » de Supabase est payante).
- Côté serveur, deux protections existent déjà : `submit-form` vérifie le `hostname` renvoyé par Turnstile (`TURNSTILE_HOSTNAMES`, par défaut `hamacpatrimoine.com`, `www.hamacpatrimoine.com`, `localhost`) et le widget Turnstile n'est autorisé que sur les domaines de sa liste (tableau de bord Cloudflare). Une préversion `*.vercel.app` est donc normalement refusée, **sous réserve** que le secret de production `TURNSTILE_HOSTNAMES` ne l'ajoute pas et que la liste du widget ne contienne pas `vercel.app` (non lisible d'ici : à vérifier).
- `localhost` est accepté : un poste de développement relié à la production peut créer de vraies demandes.

Ajouté dans cette PR (sans réglage ni coût) : une **garde dans le site** (`src/services/previewGuard.ts`). Quand Vercel construit une préversion (`VERCEL_ENV=preview`) qui vise la base de production, l'envoi est bloqué avec un message clair, avant tout appel réseau. Dérogation explicite possible (`VITE_ALLOW_PREVIEW_SUBMIT=true`), réservée à une préversion reliée à une base de test. Testée (`npm run test:preview-guard`, 6 cas).

Recommandations (décisions à prendre, rien n'est changé) :

1. Retirer `localhost` de `TURNSTILE_HOSTNAMES` en production (secret Supabase), pour qu'un poste de développement ne puisse plus créer de vraie demande. La recette isolée n'en dépend pas.
2. Vérifier dans Cloudflare que la liste des domaines du widget ne contient que `hamacpatrimoine.com`.
3. Activer la protection des préversions dans Vercel (Deployment Protection) si l'offre du compte le permet.

### A5 — Délai de réponse off-market : décision à prendre (non modifié)

| Endroit | Texte actuel |
|---|---|
| Écran de confirmation off-market (`src/pages/OffMarketPage.tsx:384`) | « Nous vous contacterons sous 48h. » |
| Accusé de réception e-mail (`notify-lead`) | « sous 24 heures ouvrées » |
| Reste du site (contact, estimation) | « sous 24 h » |

**Rien n'est modifié** : c'est un engagement commercial. L'agence choisit le délai réel, puis on harmonise.

## 2. Clé Supabase historique : audit et plan de migration (non exécuté dans ce lot)

Constat (lecture seule) :

- Le trigger et le job `hamac-catalog-sync` s'authentifient avec le secret Vault `service_role` : une **ancienne clé JWT** (émise le 28 avril 2026), différente de celle injectée dans les fonctions. `catalog-sync` contrôle l'appelant sur le seul rôle du JWT (hors périmètre, déjà en production, à traiter avec la migration).
- Supabase annonce le retrait des clés `anon` / `service_role` historiques **début 2027**. Remplacement : clés `sb_publishable_…` et `sb_secret_…` (en-tête `apikey` uniquement). Recommandation officielle pour pg_cron/pg_net : clé secrète dans Vault, envoyée en `apikey`. `verify_jwt` n'identifie pas l'appelant : Supabase recommande `verify_jwt = false` et l'autorisation dans le code.

Ce que la branche prépare (sans rien changer en prod) : lecture de `SUPABASE_SECRET_KEYS` en priorité ; trigger utilisant le secret Vault `notify_secret_key` s'il existe ; autorisation dans le code (§ 1.2). **Aucun changement de comportement tant que `notify_secret_key` n'est pas créé.**

Plan proposé, dans un lot dédié et après validation :

1. Tableau de bord Supabase (API Keys) : créer une clé secrète dédiée `notify-pg` (gratuit).
2. `select vault.create_secret('<sb_secret_…>', 'notify_secret_key');` (jamais dans Git).
3. Vérifier qu'une demande de recette part bien en `apikey` (testé en isolé, F12).
4. Même traitement pour `hamac-catalog-sync`.
5. Passer `notify-lead` en `verify_jwt = false`, retirer le chemin JWT historique, puis désactiver les clés historiques.

Point d'attention : la clé décryptée transite par la table interne `net.http_request_queue` le temps de l'appel (comportement normal de pg_net, déjà le cas aujourd'hui).

## 3. Résultats de la recette isolée

Pile locale Docker (schéma copié de la prod, fonctions réelles, Resend et Turnstile simulés fidèlement, hôtes de prod bloqués, clé Vault distincte de celle des fonctions comme en prod), voir `scripts/recette-formulaires/README.md`.

| Suite | Résultat |
|---|---|
| `api-tests.mjs` — 4 formulaires, validation, Turnstile, quota, doublons, notifications, sécurité | **83 / 83 OK** |
| `fiabilite-tests.mjs` — pannes, reprise, concurrence, fencing, idempotence (notifications et alertes), authentification, retour arrière | **48 / 48 OK** |
| `test:preview-guard` (6 cas), test unitaire `delivery-journal`, `tsc`, `typecheck:server`, `test:catalog`, `deno check` des fonctions | OK |
| Navigateur (site local relié à la pile isolée, avant audit) | OK : message réseau, message « indisponible », envoi « J. Dupont », pages estimation et off-market en mobile |

| Id | Scénario | Résultat constaté |
|---|---|---|
| F1 | Envoi nominal | 1 e-mail agence + 1 accusé, `sent`, clé `hamac-notif-<table>-<demande>-<type>` |
| F2 | **Soumission pendant que `notify-lead` est injoignable**, puis retour du service | Demande enregistrée, suivis `pending`, envoyés au balayage suivant, aucune perte |
| F3 | Échec prolongé | Une seule ligne par e-mail dans `delivery_failures` (agence ET accusé) après 30 min |
| F4 | 20 appels + 3 balayages simultanés ; puis ancien format pour la même demande | 1 e-mail par destinataire ; l'ancien format est rejoué par Resend (même clé), aucun 2e e-mail |
| F5 | Réponse Resend perdue après envoi | Nouvel essai rejoué par Resend, 1 seul e-mail |
| F6 | Erreur passagère (500 au 1er essai) | `failed` puis `sent` |
| F7 | Envoi bloqué en `sending` | Libéré après 10 min, puis envoyé |
| F8 | Échec permanent agence | `dead` après 6 essais, une seule alerte sans donnée personnelle, un seul signalement |
| F9 | Refus définitif Resend (422) | `dead` immédiatement |
| F10 | Suivi manquant | Recréé par le balayage (après la date de mise en service) |
| F11 | Secret Vault absent | Demande enregistrée, notification envoyée après rétablissement (clé Vault distincte, vérifiée par la plateforme) |
| F12 | Nouvelle clé `sb_secret` | Envoyée en `apikey`, acceptée |
| F13 | Authentification | publishable/anon 403, clé inconnue 401, sans clé 401 ; **`verify_jwt` désactivé** : JWT falsifié, `alg: none`, expiré, anon, non-JWT → 403 ; clé Vault distincte et autre JWT authentique → 200 ; idem table de suivi absente (avant migration) |
| F14 | Droits | Table et fonctions de suivi inaccessibles à anon ; tâche cron présente |
| F15 | Base indisponible | `submit-form` 503 `unavailable`, pas 429 |
| F16 | **Fencing** | Jeton périmé ou absent → `stale`, aucune écriture ; seul le jeton courant enregistre ; rejeu après clôture refusé |
| F17 | **Cache PostgREST périmé** (fonction de réservation introuvable, 404) | 503, aucun e-mail, suivi conservé ; envoyé une fois après rétablissement |
| F18 | **Resend a accepté, résultat non enregistré** | Ligne bloquée en `sending`, libérée, renvoyée avec la même clé → rejouée par Resend, 1 seul e-mail |
| F19 | **Nouvel essai après expiration de la clé Resend** (24 h simulées) | 2 e-mails : limite documentée au § 1.3 (doublon, jamais perte) |
| F20 | **Demande introuvable** | Agence `dead` + alerte « introuvable » + signalement ; accusé `skipped` |
| F21 | **Alerte en échec** | Non marquée envoyée, pas de nouvel essai avant le délai ; reprise automatique, une seule alerte malgré 5 balayages simultanés |
| F22 | **Retour arrière avec notifications ouvertes** (pending, failed, sending) | Étape 2 refusée ; pendant la vidange, les demandes suivies partent une fois, les nouvelles passent en mode compatibilité sans suivi recréé ; étape 2 acceptée une fois vide |
| F23 | **Mode compatibilité puis réapplication** (3 demandes reçues entre-temps) | Envoyées une fois chacune ; un balayage égaré n'envoie rien ; après réapplication, aucune n'est reprise, la nouvelle demande est suivie |
| F24 | **Retour arrière forcé** | Notifications restantes `dead` (`rollback_abandoned`) et signalées ; réapplication ensuite opérationnelle |
| F25 | **Alerte acceptée par Resend, réponse perdue** | Non marquée, reprise avec la même clé → rejouée par Resend, 1 seule alerte réelle |
| F26 | **Alerte reprise après expiration de la clé** (24 h simulées) | 2 alertes : même limite que § 1.3 (doublon, jamais perte). En pratique, la reprise suit l'échec de 5 min : il faudrait que l'enregistrement de l'alerte échoue pendant 24 h. Changer `ALERT_EMAIL_TO` pendant qu'une alerte est en reprise provoque un 409 jusqu'à expiration de la clé (alerte retardée, pas perdue). |

## 4. Resend : contrôles en lecture seule

Domaine d'envoi : `send.hamacpatrimoine.com` (expéditeurs `notifications@` et `contact@`). Constaté par DNS public le 8 décembre 2026 :

- DKIM Resend publié (`resend._domainkey.send.hamacpatrimoine.com`) : OK.
- DMARC `hamacpatrimoine.com` : `p=none`, alignement relâché : le DKIM suffit à passer DMARC.
- Adresse de retour : `send.send.hamacpatrimoine.com` (nom par défaut de Resend) n'existe pas, mais une adresse de retour personnalisée existe : `bounce.send.hamacpatrimoine.com` → CNAME `send.forge.rmta.net` (MX `feedback.forge.rmta.net`, SPF). Vérification du 8 décembre 2026 (DNS public). Reste à confirmer dans Resend > Domains que c'est bien la configuration attendue.
- Historique en production (lecture seule) : 0 ligne dans `delivery_failures` sur 30 jours, pour 53 demandes.

À consulter dans le tableau de bord Resend (rien à modifier) : **Domains** (statut « Verified », DKIM/SPF/MX au vert) ; **Emails** sur 30 jours (`delivered` / `bounced` / `complained`) ; **API Keys** (clé en accès « Sending » sur ce seul domaine). Une clé en accès complet serait nécessaire pour le faire par l'API : non demandée.

### Supervision indépendante de Resend

- **En place** : le signalement SQL dans `delivery_failures` ne dépend ni de `notify-lead` ni de Resend, et remonte dans le tableau de bord existant (`dashboard_delivery_read`). `notification_health()` donne l'état en une requête.
- **Prêt, non activé** : `supabase/fiabilisation/supervision-healthchecks.sql`. Toutes les 10 min, pg_cron envoie un ping à Healthchecks.io (offre gratuite) : URL normale si tout va bien, `/fail` si une notification attend depuis plus de 30 min ou si une alerte agence n'a pas pu partir. Healthchecks.io prévient Tristan par ses propres canaux en cas de `/fail` ou d'absence de ping (base, pg_cron, pg_net ou Resend en panne). Testé en isolé (non configuré, ok, fail). Activation : un compte gratuit et une URL de ping dans Vault (`checklist-mise-en-production.md`, B4).

## 5. Procédure d'envoi réel de test (uniquement vers Tristan)

À faire seulement avec accord explicite. Sans effet sur la production : pile locale, base locale, destinataires de prod non touchés.

1. Créer dans Resend une clé **dédiée** « recette », accès Sending, domaine `send.hamacpatrimoine.com`.
2. `bash scripts/recette-formulaires/up.sh`.
3. Envoi réel, destinataires verrouillés :
   ```bash
   RECETTE_RESEND_LIVE=1 RECETTE_RESEND_KEY=<clé recette> \
   RECETTE_NOTIFY_TO=tristan+recette-agence@otomateagency.com \
   bash scripts/recette-formulaires/edge.sh
   ```
   Le script refuse un `RECETTE_NOTIFY_TO` hors `tristan(+…)@otomateagency.com`, et le harness bloque tout destinataire hors de cette forme.
4. Une demande par formulaire avec l'e-mail prospect `tristan+recette-prospect@otomateagency.com` et le préfixe `[RECETTE HAMAC]`.
5. Vérifier la réception, l'expéditeur, SPF/DKIM/DMARC (« Afficher l'original ») et Resend > Emails.
6. `bash scripts/recette-formulaires/down.sh`, puis révoquer la clé recette.

## 6. Déploiement (après validation uniquement)

Prérequis : PR relue et fusionnée, accès Supabase CLI au projet `lxkhozdshbpdjnanbnzi`, heure creuse (environ 2 demandes par jour).

1. **Sauvegarde** : noter la version actuelle de `notify-lead` et `submit-form` (tableau de bord > Edge Functions).
2. **Pré-contrôle obligatoire** (lecture seule, la clé ne sort pas de la base) : la plateforme accepte-t-elle le secret Vault `service_role` pour l'API ? La nouvelle `notify-lead` en dépend (§ 1.2).
   ```sql
   select net.http_get(
     url := 'https://lxkhozdshbpdjnanbnzi.supabase.co/rest/v1/leads?select=id&limit=0',
     headers := (select jsonb_build_object('apikey', decrypted_secret, 'Authorization', 'Bearer ' || decrypted_secret)
                   from vault.decrypted_secrets where name = 'service_role')
   ) as request_id;
   -- quelques secondes plus tard, avec l'identifiant obtenu :
   select status_code from net._http_response where id = <request_id>;
   ```
   **200 attendu. Toute autre réponse : arrêter, ne pas déployer.** Fait le 8 décembre 2026 : 200, réponse vide.
3. **Secret d'alerte** : aucune action. `ALERT_EMAIL_TO` existe déjà en production et vaut tristan@otomateagency.com (empreinte vérifiée le 8 décembre 2026 ; il sert déjà aux alertes du catalogue). **`LEAD_NOTIFY_TO` n'est pas modifié.**
4. **D'abord** `supabase functions deploy notify-lead`. Tant que la migration n'est pas appliquée, l'ancien trigger l'appelle avec `{table, record}` : mode compatibilité, envoi direct (F23).
5. **Ensuite** appliquer `supabase/migrations/20261209090000_lead_notifications.sql`.
   **Ne jamais inverser 4 et 5** : un balayage reçu par l'ancienne fonction serait lu comme une demande vide (e-mail vide à l'agence).
6. `supabase functions deploy submit-form` (indépendant).
7. Le front (messages A2, garde des préversions) part avec le déploiement Vercel de `main`.
8. **Contrôles** :
   ```sql
   select public.notification_health();
   select jobname, schedule, active from cron.job where jobname = 'hamac-lead-notifications';
   select status, count(*) from public.lead_notifications group by 1;
   ```
   Puis surveiller la prochaine vraie demande : ses deux lignes doivent passer en `sent`.

## 7. Retour arrière (en deux temps, aucune notification orpheline)

1. **`supabase/fiabilisation/rollback-1-drain.sql`** : remet le trigger d'origine à l'identique (les nouvelles demandes repartent par l'ancien circuit, traitées par la nouvelle `notify-lead` en mode compatibilité) et coupe la recréation de suivis. pg_cron et les fonctions restent actifs pour **vider** les notifications déjà suivies (`pending`, `failed`, `sending`).
2. Attendre que ce compte soit à 0 (en général quelques minutes, au plus environ 4 h 30) :
   ```sql
   select status, count(*) from public.lead_notifications where status in ('pending','sending','failed') group by 1;
   ```
3. **`supabase/fiabilisation/rollback-2-finalize.sql`** : retire la tâche cron et les fonctions. **Refuse de s'exécuter** s'il reste une notification ouverte. En cas de force majeure (`select set_config('hamac.rollback_force','on',false);` dans la même session), les restantes passent en `dead` (`rollback_abandoned`) et sont toutes signalées dans `delivery_failures` : à transmettre à la main. Les tables de suivi sont conservées.
4. Seulement ensuite, si voulu : redéployer l'ancienne `notify-lead` (`git checkout <commit avant fusion> -- supabase/functions/notify-lead supabase/functions/_shared` puis `supabase functions deploy notify-lead`). Jamais avant l'étape 3.
5. `submit-form` : indépendant, même procédure si besoin.

Réapplication ultérieure : la migration repart de « maintenant » (`started_at`) ; les demandes reçues en mode compatibilité, déjà envoyées, ne sont jamais reprises (F23).

## 8. Risques résiduels

| Risque | Niveau | Commentaire |
|---|---|---|
| Retrait des clés historiques début 2027 | **Élevé si rien n'est fait** | Plan § 2, lot dédié ; `hamac-catalog-sync` concerné aussi. |
| Pré-contrôle § 6.2 oublié | Moyen | Si la plateforme refusait le secret Vault, `notify-lead` refuserait le trigger. En mode suivi, rien ne serait perdu (file + signalement) ; en mode compatibilité (entre les étapes 4 et 5), oui. Le pré-contrôle est donc obligatoire. |
| Ordre de déploiement ou de retour arrière inversé | Moyen | E-mail vide à l'agence. Ordre explicite aux § 6 et 7, rappelé en tête des scripts. |
| Doublon après 24 h | Faible | § 1.3 : seulement après un envoi ambigu suivi d'une panne de près de 20 h de notre côté. Doublon préféré à une perte. |
| Resend totalement hors service | Moyen | L'alerte échoue aussi, mais elle est retentée environ 2 jours et le signalement SQL reste visible au tableau de bord. Supervision externe proposée (§ 4). |
| Préversions Vercel | Faible | Protégées par connexion Vercel, garde côté site testée, liste Turnstile serveur sans `vercel.app`. |
| `localhost` accepté par le widget Turnstile et par `submit-form` | Faible | Constaté le 8 décembre 2026 (pré-existant) : un poste de développement relié à la production peut créer de vraies demandes. Correctif simple après la mise en production (checklist, E). |
| Une notification signalée puis finalement envoyée reste comptée dans `delivery_failures` | Faible | Trace de l'incident, voulu. |
| Limite de débit Resend lors d'un gros rattrapage | Faible | Balayage séquentiel ; 429 réessayé. |
| `delivery-journal` peut produire (`prospect_confirm`, `unconfigured`), refusé par la contrainte CHECK | Faible | Pré-existant, hors périmètre. |
| Délai off-market incohérent (A5) | Faible | Décision commerciale attendue. |
| Pas de déduplication serveur des soumissions (A6) ni de quota sans IP (A7) | Info | Inchangé, comme convenu. |

## 9. Audit de la PR #2 (commit `0998be4`) : suite donnée

| # | Point | Traitement | Preuve |
|---|---|---|---|
| 1 | Fencing des réservations | Jeton `claim_token` par réservation, vérifié par `notification_complete` ; libération = jeton effacé | F16 |
| 2 | Mode compatibilité et cache PostgREST | Circuit décidé par le format d'appel, jamais par un 404 ; 404 → 503 sans envoi ; clé d'idempotence identique dans les deux modes | F4, F17, F23 |
| 3 | Alertes non retentées | Reprise persistante (bail, délai croissant, 12 essais), anti-doublon ; supervision indépendante : signalement SQL en place, battement externe proposé | F21, § 4 |
| 4 | Retour arrière | Deux temps : vidange puis finalisation qui refuse tant qu'il reste des notifications ouvertes (forçage = signalement de chacune) ; réapplication sans reprise des demandes du mode compatibilité | F22, F23, F24 |
| 5 | Idempotence 24 h | Simulation fidèle (24 h, 409) ; résultat non enregistré testé ; limite au-delà de 24 h démontrée et documentée | F18, F19, § 1.3 |
| 6 | Authentification | Valeur exacte des clés, ou signature vérifiée par la plateforme ; plus de confiance dans le seul rôle décodé | F13 |
| 7 | Demande introuvable | Agence `dead` + alerte + signalement | F20 |
| 8 | Préversions Vercel | Étude § 1, garde côté site, recommandations serveur | `test:preview-guard` |
| 9 | Documentation du balayage | Corrigée : le signalement SQL concerne agence et accusé, l'alerte l'agence seule | § 1 |
