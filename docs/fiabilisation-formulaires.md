# Fiabilisation des formulaires — décembre 2026

Branche `fix/fiabilisation-formulaires`. Fait suite à la recette du 8 décembre 2026 (`docs/recette-formulaires-2026-12-08.md`, anomalies A1 à A7).
**Rien n'est déployé en production.** Aucun e-mail réel n'a été envoyé. Aucun secret ni aucune donnée de production n'a été modifié.

## 1. Ce qui change

### A1 — Plus aucune perte silencieuse de notification

Avant : le trigger SQL appelait `notify-lead` une seule fois (pg_net, « fire and forget »). Si la fonction était injoignable, en erreur ou si Resend refusait, l'e-mail était perdu sans trace (le journal `delivery_failures` n'était alimenté que si la fonction s'exécutait).

Après :

| Élément | Rôle |
|---|---|
| Table `public.lead_notifications` | Une ligne par demande et par destinataire (`agency` = agence, `prospect` = accusé de réception). Contrainte unique : impossible d'avoir deux suivis pour la même demande. |
| Statuts | `pending` → `sending` → `sent` ; sinon `failed` (nouvel essai programmé), `dead` (échec définitif), `skipped` (prospect sans e-mail valide). |
| Trigger | Inscrit la notification **dans la même transaction que la demande**, puis réveille `notify-lead`. Une erreur de réveil ne bloque jamais l'enregistrement de la demande. |
| Réservation atomique | `notification_claim` (`FOR UPDATE SKIP LOCKED`) : deux exécutions concurrentes ne traitent jamais la même ligne. |
| Nouveaux essais | 1 min, 5 min, 15 min, 1 h, 3 h ; 6 tentatives au plus, puis `dead`. Une erreur 4xx définitive (hors 408, 409, 429) passe directement en `dead`. |
| Anti-doublon côté Resend | En-tête `Idempotency-Key: hamac-notif-<id>` : si la réponse de Resend se perd après l'envoi, le nouvel essai ne renvoie pas l'e-mail. |
| Balayage pg_cron (toutes les 2 min) | Recrée les suivis manquants, libère les envois bloqués depuis plus de 10 min, signale une seule fois dans `delivery_failures` toute notification agence non envoyée après 30 min (en SQL pur, donc même si `notify-lead` est hors service), relance `notify-lead`. |
| Alerte | Notification agence en échec définitif : un e-mail unique, **sans donnée personnelle**, à `ALERT_EMAIL_TO` (« [Hamac] Demande <formulaire> non transmise à l'agence »). |
| Supervision | `select public.notification_health();` (compteurs par statut, plus ancienne en attente). |

Agence et prospect sont suivis séparément : un échec de l'accusé de réception n'empêche pas la notification agence, et inversement. Seul l'échec agence déclenche l'alerte et l'escalade.

### A2 — Messages d'erreur justes

- Base indisponible ou quota illisible : `submit-form` répond désormais `503 unavailable` (« Notre service est momentanément indisponible… ») au lieu du message de quota (429). Le 429 est réservé à un vrai dépassement.
- Coupure réseau : « Votre demande n'a pas pu être envoyée : la connexion semble interrompue. Vérifiez votre réseau puis réessayez, ou appelez-nous au 04 78 85 08 27. »
- Noms à initiale : « J. Dupont » est accepté. Le point n'est admis que directement après une lettre et suivi d'un espace ou de la fin (`J.Dupont`, `..`, `.Dupont`, `J.-P` restent refusés). Les contraintes en base acceptaient déjà le point ; aucune autre ouverture.
- Nouveau code analytique `unavailable` (`src/analytics/events.ts`, `tracking/README.md`).

### A5 — Délai de réponse off-market : décision à prendre (non modifié)

Le site annonce trois délais différents pour l'off-market :

| Endroit | Texte actuel |
|---|---|
| Écran de confirmation off-market (`src/pages/OffMarketPage.tsx:384`) | « Nous vous contacterons sous 48h. » |
| Accusé de réception e-mail (`notify-lead`) | « sous 24 heures ouvrées » |
| Reste du site (contact, estimation) | « sous 24 h » |

**Je n'ai rien modifié** : c'est un engagement commercial. Il faut que l'agence choisisse le délai réel (24 h, 24 h ouvrées ou 48 h), puis on harmonise les deux textes en une ligne chacun.

## 2. Clé Supabase historique : audit et plan de migration

Constat (lecture seule) :

- Le trigger et le job `hamac-catalog-sync` s'authentifient avec le secret Vault `service_role` : une **ancienne clé JWT** (émise le 28 avril 2026), différente de celle injectée dans les fonctions.
- Les fonctions utilisaient `SUPABASE_SERVICE_ROLE_KEY` (également une clé historique).
- Supabase annonce le retrait des clés `anon` / `service_role` historiques **début 2027**. Remplacement : clés `sb_publishable_…` et `sb_secret_…` (pas des JWT, à envoyer dans l'en-tête `apikey` uniquement). Recommandation officielle pour pg_cron/pg_net : clé secrète dans Vault, envoyée en `apikey`. `verify_jwt` accepte les nouvelles clés mais n'identifie pas l'appelant : Supabase recommande `verify_jwt = false` et l'autorisation dans le code.

Ce que la branche prépare déjà (sans rien changer en prod) :

- `supabase/functions/_shared/supabase-keys.ts` : les fonctions lisent d'abord `SUPABASE_SECRET_KEYS` (nouvelles clés), sinon la clé historique. En-têtes adaptés au type de clé.
- Le trigger utilise le secret Vault `notify_secret_key` s'il existe (en-tête `apikey`), sinon l'ancien `service_role` (en-tête `Authorization`). **Aucun changement de comportement tant que `notify_secret_key` n'est pas créé.**
- `notify-lead` vérifie lui-même que l'appelant est le service (clé secrète connue, ou JWT `service_role` tant que `verify_jwt = true`). Testé : anon et publishable refusés (403), mauvaise clé (401), sans clé (401).

Plan proposé, en dehors de ce lot et après validation :

1. Dans le tableau de bord Supabase (API Keys), créer une clé secrète dédiée `notify-pg` (gratuit).
2. La stocker dans Vault : `select vault.create_secret('<sb_secret_…>', 'notify_secret_key');` (la clé ne passe jamais par Git).
3. Vérifier qu'une demande de recette part bien en `apikey` (testé en isolé, F12).
4. Faire de même pour `hamac-catalog-sync`, qui dépend aussi de l'ancien secret.
5. Passer `notify-lead` en `verify_jwt = false` **en supprimant au même moment** l'acceptation du JWT historique dans `isServiceCaller`, puis désactiver les clés historiques dans le tableau de bord.

Point d'attention : la clé décryptée transite par la table interne `net.http_request_queue` le temps de l'appel (comportement normal de pg_net, déjà le cas aujourd'hui).

## 3. Résultats de la recette isolée

Pile locale Docker (base copie du schéma de prod, fonctions réelles, Resend et Turnstile simulés, hôtes de prod bloqués), voir `scripts/recette-formulaires/README.md`.

| Suite | Résultat |
|---|---|
| `api-tests.mjs` — 4 formulaires, validation, Turnstile, quota, doublons, notifications, sécurité (74 contrôles d'origine adaptés et étendus) | **83 / 83 OK** |
| `fiabilite-tests.mjs` — pannes, reprise, compatibilité de déploiement | **33 / 33 OK** |
| Test unitaire `delivery-journal`, `tsc`, `typecheck:server`, `test:catalog` | OK |
| Navigateur (site local relié à la pile isolée) | OK : message réseau, message « indisponible », envoi « J. Dupont » (agence et prospect `sent` en 1 essai), pages estimation et off-market en mobile |

Scénarios de fiabilité couverts :

| Id | Scénario | Résultat attendu et constaté |
|---|---|---|
| F1 | Envoi nominal | 1 e-mail agence + 1 accusé, statuts `sent` |
| F2 | **Soumission pendant que `notify-lead` est injoignable**, puis retour du service | Demande enregistrée, suivis `pending`, envoyés au balayage suivant, aucune perte |
| F3 | Échec prolongé | Une seule ligne dans `delivery_failures` après 30 min, pas de répétition |
| F4 | 5 appels simultanés pour la même demande + ancien format d'appel | Exactement 1 e-mail par destinataire |
| F5 | Réponse Resend perdue après envoi | Nouvel essai rejoué par Resend grâce à la clé d'idempotence, pas de second e-mail |
| F6 | Erreur passagère (500 au 1er essai) | `failed` puis `sent` |
| F7 | Envoi bloqué en `sending` | Libéré après 10 min, puis envoyé |
| F8 | Échec permanent | `dead` après 6 essais, **une seule** alerte sans donnée personnelle, une seule escalade |
| F9 | Refus définitif Resend (422) | `dead` immédiatement, sans réessais inutiles |
| F10 | Suivi manquant (demande antérieure ou trigger contourné) | Recréé par le balayage (uniquement après la date de mise en service) |
| F11 | Secret Vault absent | La demande est enregistrée, la notification attend |
| F12 | Nouvelle clé `sb_secret` | Envoyée en `apikey`, acceptée |
| F13 | Authentification de `notify-lead` | anon / publishable 403, mauvaise clé 401, sans clé 401, service 200, entrée invalide 400 |
| F14 | Droits | Table et fonctions inaccessibles à anon/authenticated ; job cron présent |
| F15 | Base indisponible | `submit-form` 503 `unavailable`, pas 429 |
| F16 | Retour arrière puis réapplication | Comportement d'origine restauré, puis nouveau circuit de nouveau opérationnel |
| F17 | Nouvelle fonction avec l'ancien trigger (pendant le déploiement, après retour arrière SQL) | Envoi direct agence + accusé, une fois chacun ; un balayage ne fabrique aucun e-mail |

## 4. Resend : contrôles en lecture seule

Domaine d'envoi : `send.hamacpatrimoine.com` (expéditeurs `notifications@` et `contact@`).

Constaté par DNS public (lecture seule, le 8 décembre 2026) :

- DKIM Resend publié (`resend._domainkey.send.hamacpatrimoine.com`) : OK.
- DMARC `hamacpatrimoine.com` : `p=none` (surveillance seulement), alignement relâché : le DKIM suffit à passer DMARC.
- **À vérifier** : aucun enregistrement SPF ni MX trouvé sur `send.send.hamacpatrimoine.com`, l'adresse de retour habituelle de Resend. Si le tableau de bord Resend affiche ces enregistrements en attente, les retours en erreur (bounces) ne sont pas correctement suivis. Le SPF du domaine racine n'inclut pas Resend, ce qui n'est pas nécessaire tant que l'adresse de retour est un sous-domaine.

À consulter dans le tableau de bord Resend (aucune action requise, rien à modifier) :

1. **Domains** → `send.hamacpatrimoine.com` : statut « Verified » et chaque enregistrement (DKIM, SPF, MX) au vert.
2. **Emails** → filtre 30 derniers jours : nombre `delivered` / `bounced` / `complained`, et absence de `bounced` vers les adresses de l'agence.
3. **API Keys** : la clé utilisée par `notify-lead` doit être en accès « Sending » sur ce seul domaine.

La clé de prod n'est pas lisible (secret Supabase) et une clé en accès complet serait nécessaire pour interroger `GET /domains` et `GET /emails` par l'API : je ne l'ai pas demandée.

## 5. Procédure d'envoi réel de test (uniquement vers Tristan)

À faire seulement avec accord explicite. Sans effet sur la production : pile locale, base locale, destinataires de prod non touchés.

1. Créer dans Resend une clé **dédiée** « recette », accès Sending, domaine `send.hamacpatrimoine.com` (gratuite dans l'offre actuelle).
2. Monter la pile : `bash scripts/recette-formulaires/up.sh`.
3. Basculer les fonctions en envoi réel, destinataires verrouillés :
   ```bash
   RECETTE_RESEND_LIVE=1 RECETTE_RESEND_KEY=<clé recette> \
   RECETTE_NOTIFY_TO=tristan+recette-agence@otomateagency.com \
   bash scripts/recette-formulaires/edge.sh
   ```
   Le script refuse un `RECETTE_NOTIFY_TO` hors `tristan(+…)@otomateagency.com`, et le harness bloque tout destinataire hors de cette forme, même si un formulaire en saisit un autre.
4. Envoyer une demande de chaque formulaire avec l'e-mail prospect `tristan+recette-prospect@otomateagency.com` et le préfixe `[RECETTE HAMAC]` dans le message.
5. Vérifier la réception (agence et accusé), l'expéditeur, les en-têtes SPF/DKIM/DMARC (« Afficher l'original ») et la ligne correspondante dans Resend > Emails.
6. `bash scripts/recette-formulaires/down.sh`, puis révoquer la clé recette dans Resend.

## 6. Déploiement (après validation uniquement)

Prérequis : PR relue et fusionnée, accès Supabase CLI au projet `lxkhozdshbpdjnanbnzi`, heure creuse (le flux est d'environ 2 demandes par jour).

1. **Sauvegarde** : noter la version actuelle de `notify-lead` et `submit-form` (tableau de bord > Edge Functions) et garder `supabase/fiabilisation/rollback.sql` sous la main.
2. **Secret d'alerte** (facultatif mais recommandé, décision à prendre sur le destinataire) : `supabase secrets set ALERT_EMAIL_TO=<adresse>`. Sans ce secret, l'échec définitif reste visible dans `delivery_failures` et dans les journaux, sans e-mail d'alerte. **`LEAD_NOTIFY_TO` n'est pas modifié.**
3. **D'abord** déployer `notify-lead` : `supabase functions deploy notify-lead`.
   Tant que la migration n'est pas appliquée, la nouvelle fonction fonctionne en mode compatibilité : l'ancien trigger l'appelle comme avant et elle envoie directement (test F17). Aucune perte, aucun doublon.
4. **Ensuite** appliquer `supabase/migrations/20261209090000_lead_notifications.sql` (SQL editor ou `supabase db push`).
   **Ne jamais inverser 3 et 4** : la tâche de balayage envoyée à l'ancienne fonction serait lue comme une demande vide et produirait un e-mail vide à l'agence.
5. Déployer `submit-form` : `supabase functions deploy submit-form` (indépendant, peut être fait à tout moment).
6. Le front (messages A2) part avec le déploiement Vercel de `main`.
7. **Contrôles** :
   ```sql
   select public.notification_health();
   select jobname, schedule, active from cron.job where jobname = 'hamac-lead-notifications';
   select status, count(*) from public.lead_notifications group by 1;
   ```
   Puis surveiller la prochaine vraie demande : ses deux lignes doivent passer en `sent`.

## 7. Retour arrière

Dans cet ordre (l'inverse du déploiement) :

1. Exécuter `supabase/fiabilisation/rollback.sql` : supprime le job cron et les fonctions SQL, remet le trigger d'origine à l'identique. Les tables de suivi sont conservées (historique) ; leur suppression est en commentaire dans le script. À ce stade le circuit fonctionne déjà comme avant : la nouvelle `notify-lead` passe en mode compatibilité (F17).
2. Si l'on veut aussi retirer le code : redéployer l'ancienne `notify-lead` (`git checkout <commit avant fusion> -- supabase/functions/notify-lead supabase/functions/_shared` puis `supabase functions deploy notify-lead`). **Jamais avant l'étape 1**, pour la même raison qu'au § 6.
3. Si besoin, redéployer l'ancienne `submit-form` de la même manière (indépendant).

Le retour arrière, le mode compatibilité puis la réapplication ont été testés en isolé (F16, F17).

## 8. Risques résiduels

| Risque | Niveau | Commentaire |
|---|---|---|
| Retrait des clés historiques début 2027 | **Élevé si rien n'est fait** | Le plan § 2 est à exécuter avant l'échéance ; `hamac-catalog-sync` est concerné aussi. |
| L'alerte passe par Resend | Moyen | Si Resend est entièrement hors service, l'alerte échoue aussi ; l'escalade SQL dans `delivery_failures` (tableau de bord) reste en place. |
| Ordre de déploiement inversé par erreur | Moyen | Un balayage reçu par l'ancienne fonction produirait un e-mail vide à l'agence. L'ordre du § 6 l'évite ; à respecter strictement. |
| Une notification escaladée puis finalement envoyée reste comptée dans `delivery_failures` | Faible | Comportement voulu (trace de l'incident) ; à garder en tête dans le tableau de bord. |
| Limite de débit Resend lors d'un gros rattrapage | Faible | Le balayage envoie séquentiellement ; un 429 est réessayé. |
| Les déploiements de prévisualisation Vercel utilisent le Supabase de prod | Faible | Pré-existant. Une soumission depuis une préversion crée une vraie demande. |
| `delivery-journal` peut produire un couple (`prospect_confirm`, `unconfigured`) refusé par la contrainte CHECK | Faible | Pré-existant, hors périmètre ; noté pour un prochain lot. |
| Délai off-market incohérent (A5) | Faible | Décision commerciale attendue. |
| Pas de déduplication serveur des soumissions (A6) ni de quota sans IP (A7) | Info | Inchangé, comme convenu dans la recette. |
