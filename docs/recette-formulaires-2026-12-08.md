# Recette globale des formulaires Hamac — 08/12/2026

Aucune donnée personnelle dans ce document. Aucun commit, aucun déploiement, aucune modification de la production.

## 0. Synthèse

- Les 4 formulaires (contact, fiche bien, estimation, off-market) fonctionnent de bout en bout dans un **environnement isolé** construit avec le schéma et le code **identiques à la production** : 74 contrôles automatiques sur 74, et un parcours complet dans le navigateur (desktop et mobile) pour chacun.
- En production, toutes les vérifications **sans effet de bord** sont conformes : code déployé identique au dépôt, triggers en place, aucune écriture possible avec la clé publique, secret Vault accepté par la passerelle, aucun échec d'envoi journalisé depuis le 19/11.
- **Aucune soumission n'a été faite en production. Aucun e-mail n'est parti pendant la recette, ni vers Victor et Romain, ni vers personne** (voir § 6).
- Principal risque restant : une notification peut se perdre **sans laisser de trace** si l'appel trigger → notify-lead échoue au niveau du transport (§ 5, anomalie A1).

## 1. Pourquoi aucune recette de bout en bout en production

En production, toute insertion valide déclenche `notify_*_on_insert` → `notify-lead`, qui écrit **toujours** à `LEAD_NOTIFY_TO`. Il n'existe aucune dérivation « test » (ni par adresse, ni par en-tête). Une seule soumission réelle aurait donc envoyé un e-mail aux agents. La procédure R1–R4 du document D2-A (§ 6), qui prévoyait des envois réels en prévenant les agents, **n'est plus applicable** sous la contrainte « aucun e-mail de test à Victor et Romain ».

Note historique : les demandes de test des 01/12 et 04/12 (adresses otomateagency.com) ont été faites en production avant cette mission ; elles ont, par construction, notifié `LEAD_NOTIFY_TO`.

## 2. Dispositif de recette isolé

Rangé dans `scripts/recette-formulaires/` (rejouable : `up.sh`, `api-tests.mjs`, `down.sh`, voir le README du dossier).

| Élément | Recette isolée |
|---|---|
| Base | `supabase/postgres:17.12` jetable, schéma `public` + `private` de production (dump sans données), réseau docker **internal** (aucun accès Internet) |
| API | PostgREST v14.18 + passerelle locale qui imite Kong (`verify_jwt` sur notify-lead, `cf-connecting-ip` imposé) |
| Fonctions | `submit-form` et `notify-lead` : **copies conformes** de la production (comparées octet par octet avec `supabase functions download`) |
| Trigger | fonction de production, seule l'URL est remplacée (`http://edge:9000/...`) |
| Turnstile | clé publique de test Cloudflare `1x00000000000000000000AA` dans le navigateur ; siteverify simulé côté serveur (succès, échec, panne, mauvais domaine, mauvaise action) |
| E-mails | **4 couches** : `LEAD_NOTIFY_TO=tristan+recette-agence@otomateagency.com` ; clé Resend factice ; appels `api.resend.com` interceptés dans le runtime et journalisés ; `api.resend.com`, le domaine Supabase de prod et hamacpatrimoine.com résolus vers 192.0.2.1 (adresse non routable) |
| Expéditeurs | `[RECETTE HAMAC] <…@send.hamacpatrimoine.com>` |
| Site | `vite --mode recette` ; seul `apimo-proxy` (catalogue, lecture) est relayé vers la prod pour afficher les fiches |

Isolation **démontrée avant toute soumission** : variables du runtime, `/etc/hosts`, réseau interne (`pg_net` vers api.resend.com : « Could not resolve hostname »), puis une sonde notify-lead dont les deux e-mails ont été interceptés et adressés uniquement à `tristan+recette-…`.

## 3. Résultats par formulaire

Légende : **P** = vérifié en production sans effet de bord ; **I** = testé en environnement isolé ; **S** = simulation (envoi Resend intercepté, contenu vérifié, pas de livraison réelle).

| Contrôle | Contact | Fiche bien | Estimation | Off-market |
|---|---|---|---|---|
| Affichage desktop | OK (P, I) | OK (P, I) | OK (P) | OK (P) |
| Affichage mobile 375 px | OK (P, I) | OK (P, I) | OK (P, I) | OK (P, I) |
| Widget Turnstile chargé | OK (P) | OK (P) | OK (P) | OK (P) |
| Champs obligatoires (navigateur) | OK (I) | OK (I) | OK (I, bouton bloqué par étape) | OK (I) |
| Champs obligatoires (serveur) | OK (I) | OK (I) | OK (I) | OK (I) |
| Validation des données | OK (I) | OK (I) | OK (I) | OK (I) |
| Soumission valide | OK (I) | OK (I) | OK (I) | OK (I) |
| Messages d'erreur | OK (I) | OK (I) | OK (I) | OK (I) |
| Confirmation de réussite | OK (I) | OK (I) | OK (I) | OK (I) — texte « 48h », voir A5 |
| Enregistrement en base | OK (I) | OK (I) | OK (I) | OK (I) |
| Exactitude des données | OK (I) | OK (I) | OK (I) | OK (I) |
| Référence du bien | — | OK (I) : base, sujet agence, sujet accusé | — | — |
| Accusé de réception prospect | OK (S) | OK (S) | OK (S) | OK (S) |
| Notification interne → Tristan seul | OK (S) | OK (S) | OK (S) | OK (S) |
| Livraison réelle d'un e-mail | Non testé | Non testé | Non testé | Non testé |
| Double soumission | OK (I) : triple clic → 1 ligne | OK (I, code identique) | OK (I, garde `isSubmitting`) | OK (I, garde `isSubmitting`) |
| Erreur réseau | OK (I) : message affiché, saisie conservée — libellé générique, voir A3 | Non testé (même service) | Non testé (même service) | Non testé (même service) |

Aucun autre formulaire n'existe dans le code (`<form>` : ces 4 pages + la barre de recherche, qui n'envoie rien) ni sur le domaine.

## 4. Sécurité et fiabilité

| Contrôle | Résultat | Où |
|---|---|---|
| Turnstile : jeton absent, invalide, siteverify injoignable, mauvais domaine, mauvaise action, jeton > 2048 car. | 403 sans insertion, tous les cas | I |
| Clés Turnstile appariées | OK : une demande réelle du 01/12 a passé Turnstile (ligne `form_throttle` + insertion) | P |
| Corps non JSON, formulaire inconnu, GET | 400 / 400 / 405 | I et P |
| CORS | origine Hamac autorisée, origine étrangère sans en-tête | I et P |
| Quota par IP 5 / 10 min | 6e envoi → 429, rien d'enregistré | I |
| Plafond global 60 / h | 61e créneau refusé | I (SQL) |
| Insertion / lecture directe avec la clé publique | refusées (42501) sur les 5 tables | I et P (lecture seule) |
| RPC `claim_form_slot`, `delivery_failure_record`, `dashboard_metrics_read` en anon | refusées | I et P |
| RLS | activée sur les 6 tables, aucune policy anon ; aucun privilège anon/authenticated | P |
| Secrets dans le bundle | aucun (seules la clé anon et la clé Turnstile publique) | P |
| Secret Vault du trigger | JWT `service_role` du bon projet, expire en 2036, **accepté par la passerelle** (GET notify-lead → 405 et non 401) | P |
| Échec Resend sur l'accusé (500 ou injoignable) | demande enregistrée, succès affiché, journal `prospect_confirm` | I |
| Échec Resend sur la notification agence | demande enregistrée, journal `agency_notify/send_failed` | I |
| `LEAD_NOTIFY_TO` vide | journal `agency_notify/unconfigured` | I |
| Secret Vault périmé ou absent, notify-lead injoignable | demande enregistrée, **aucun e-mail, aucun journal** | I → A1 |
| PostgREST / base indisponible | 429 « trop de demandes » au visiteur | I → A2 |

## 5. Anomalies et recommandations

| # | Criticité | Constat | Correction recommandée |
|---|---|---|---|
| A1 | **Moyenne** | Perte silencieuse possible : si l'appel `pg_net` vers notify-lead échoue (secret Vault périmé, absent, fonction injoignable ou en erreur avant journalisation), la demande est enregistrée mais personne n'est prévenu et rien n'apparaît dans `delivery_failures`. Les réponses `pg_net` ne sont gardées que 6 h. Facteur aggravant : le secret Vault est une ancienne clé JWT, différente de celle des fonctions ; si les clés JWT historiques sont un jour désactivées, **toutes** les notifications s'arrêtent sans alerte. | notify-lead écrit un marqueur de succès par demande ; une tâche planifiée (toutes les 15 min) signale à `ALERT_EMAIL_TO` toute demande de plus de 10 min sans marqueur. Le tableau de bord affiche ce compteur. |
| A2 | Moyenne | Base indisponible : `claimSlot` échoue en fermé et le visiteur lit « Trop de demandes envoyées depuis votre connexion », message faux, sans trace d'incident. | Distinguer quota atteint et panne : renvoyer 503 `unavailable` et afficher le message serveur avec le téléphone ; journaliser en erreur. |
| A3 | Faible | Erreur réseau : le message est « Une erreur est survenue… » au lieu de « Connexion impossible… » (l'erreur `FunctionsFetchError` de supabase-js n'est pas reconnue). La saisie est conservée. | Reconnaître `FunctionsFetchError` dans `submissions.ts`. |
| A4 | Faible | Un nom avec un point (« J. Dupont ») est refusé par le serveur ; sur la page contact, l'erreur n'arrive qu'après l'aller-retour Turnstile. | Accepter le point dans `NAME_RE` et la contrainte SQL, ou contrôler dans le navigateur. |
| A5 | Faible | Off-market : l'écran annonce un rappel « sous 48h », l'accusé « sous 24 heures ouvrées », le reste du site « 24 h ». | Harmoniser le texte. |
| A6 | Info | Aucune déduplication côté serveur ; le navigateur l'empêche correctement. Aucun doublon réel sur 30 jours. | Rien à faire. |
| A7 | Info | Sans en-tête IP, le quota par IP est ignoré. En production, Cloudflare fournit `cf-connecting-ip`. | Non vérifiable sans soumission réelle ; laisser en l'état. |

Aucune correction n'a été appliquée ni déployée.

## 6. Preuve d'absence d'envoi à Victor et Romain

- Aucune requête de soumission vers la production : le relais du site en recette n'a transmis à la prod que 10 requêtes `apimo-proxy` (catalogue), 0 autre (journal du relais).
- Compteurs de production identiques au début et à la fin : leads 70, estimations 10, off-market 19, `form_throttle` 4, `delivery_failures` 0, dernière demande toujours celle du 04/12.
- Seuls appels de production : lecture SQL (comptages agrégés, schéma), téléchargement du code des fonctions, `OPTIONS`/`GET`/POST `{"form":"nope"}` sur submit-form (refusés avant toute écriture), `GET` sur notify-lead (405 avant toute logique d'envoi), lectures REST refusées.
- Environnement isolé : tous les envois interceptés étaient adressés à `tristan+recette-…@otomateagency.com` ; 0 requête bloquée vers un domaine interdit ; la clé Resend utilisée était factice.

## 7. Audit historique de production (30 jours, lecture seule)

| Formulaire | Demandes 30 j | dont tests (domaines OTOMATE) | dont qualifiées spam | Dernière |
|---|---|---|---|---|
| Contact | 32 | 7 | 23 | 04/12 |
| Fiche bien | 6 | 1 | 0 | 04/12 |
| Estimation | 1 | 1 | 0 | 12/11 |
| Off-market | 14 | 1 | 11 | 16/11 |

- 48 demandes avant la mise en place de Turnstile (16/11), 5 après (dont 3 tests OTOMATE). Le spam a disparu ; le volume réel reste à recouper avec GA4.
- Aucune demande du 16/11 17:24 au 01/12.
- `delivery_failures` : 0 depuis l'ouverture du journal (19/11). `form_throttle` (7 jours) : 4 créneaux pour 4 insertions, donc aucune insertion perdue après Turnstile.
- Doublons : 3 envois répétés en 24 h, tous des tests du 12/11 ; aucun doublon réel.
- **Non vérifiable** : journaux des Edge Functions et tableau Resend (pas d'accès API depuis cette session), réponses `pg_net` antérieures à 6 h.

## 8. Ce qui reste à faire

1. Livraison réelle d'un e-mail (Non testé) : possible sans risque avec une clé Resend **de recette**, fournie par Tristan, dans l'environnement isolé (`RECETTE_NOTIFY_TO` garde Tristan seul destinataire).
2. Corrections A1 et A2 : à préparer sur une branche, tester avec `scripts/recette-formulaires/`, déployer après validation.
3. Contrôle du tableau Resend (Emails, domaine `send.hamacpatrimoine.com`) par Tristan.
