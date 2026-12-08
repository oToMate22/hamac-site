# D2-A : diagnostic et recette des formulaires Hamac

> **Mise à jour du 08/12/2026** : la recette réelle du § 6 (envois en production) n'est plus applicable, car chaque envoi notifie les agents. Recette remplacée par l'environnement isolé : voir `docs/recette-formulaires-2026-12-08.md` et `scripts/recette-formulaires/`.

Document établi le 2026-12-01. Il ne contient aucune donnée personnelle. Ni commit ni déploiement.

## 1. Résultats T1 (exécutés le 01/12)

Avant l'exécution, j'ai vérifié dans le code déployé (identique au dépôt) qu'aucune des deux sondes ne pouvait écrire :
- sonde 1 : sortie ligne 87 ;
- sonde 2 : sortie ligne 107 ;
- le quota (première écriture possible) n'arrive qu'à la ligne 113, et l'insertion à la ligne 129 ;
- les e-mails ne partent que par le trigger d'insertion.

Seul effet externe : un appel en lecture à l'API `siteverify` de Cloudflare.

| Sonde | Requête | Réponse | Conclusion |
|---|---|---|---|
| 1 | `{"form":"nope"}` | `400 invalid_form` | Fonction en ligne, secrets chargés. Sans eux, on aurait reçu 500 `unavailable`. |
| 2 | contact valide + faux jeton | `403 turnstile_failed`, raison `invalid-input-response` | La clé secrète Turnstile est **reconnue par Cloudflare**. Avec une clé invalide, on aurait eu `invalid-input-secret`. Le faux jeton est refusé comme prévu. |

Compteurs avant et après, identiques : leads 66, estimations 10, off-market 19, form_throttle 1, delivery_failures 0.
La sonde 2 envoyait `Authorization` vide et a été traitée : `verify_jwt` est donc bien désactivé sur submit-form.

## 2. Configuration front ↔ Cloudflare ↔ submit-form

| Élément | Constat | Statut |
|---|---|---|
| Clé publique dans le bundle de production | `0x4AAAAAAGDQSxERC-S8iNRv`, identique à `.env.local` | OK |
| Domaine autorisé sur le widget | Le widget s'affiche sur hamacpatrimoine.com sans erreur 110200 | OK |
| Clé secrète côté Supabase | Valide pour Cloudflare (sonde 2) | OK |
| **Appariement clé publique ↔ clé secrète** | **Non vérifiable sans un vrai jeton.** Si la clé secrète appartient à un autre widget, les vrais jetons seraient refusés avec la même raison `invalid-input-response`. | **À vérifier (T0-C)** |
| Action | Le front envoie `contact` / `bien` / `estimation` / `offmarket` ; le serveur compare au nom du formulaire | Cohérent |
| Hostnames acceptés par le serveur | Défaut `hamacpatrimoine.com, www.hamacpatrimoine.com, localhost` (pas de surcharge `TURNSTILE_HOSTNAMES`) | Cohérent |
| CORS | Origine renvoyée ; en-têtes envoyés par supabase-js 2.106 (`authorization`, `apikey`, `x-client-info`, `content-type`) tous autorisés | OK |
| Quota `claim_form_slot` | Présente, `security definer`, exécutable par le service, refusée à anon, logique identique au dépôt | OK |
| Droits d'insertion du service sur les 3 tables | OK ; triggers de notification actifs ; secret Vault présent | OK |
| Règles de saisie navigateur ↔ serveur | Champs obligatoires alignés. Écart mineur : un nom avec un point (« J. Dupont ») est refusé par le serveur, avec un message affiché | Mineur |

## 3. Changements du 16 au 19 novembre

| Date | Commit | Effet sur les formulaires |
|---|---|---|
| 16/11 12:30 | 6246bd1 submit-form + Turnstile | Nouveau parcours. **Une vraie demande passe le 16/11 à 17:24.** |
| 16/11 23:42 | aab2cc1 sauvegarde | Carte, catalogue, accueil. Aucun fichier de formulaire. |
| 17/11 00:04 | 851e2dc fermeture des INSERT directs | Arrête le spam REST. N'affecte pas submit-form (clé de service). |
| 17/11 01:28 → 12:44 | correctifs mobile, socle analytics | Aucun fichier de formulaire. |
| 18/11 | 2fd42b6, 20666cf dashboard-metrics | Aucun fichier de formulaire. |
| 19/11 03:14 | 6286810 gtag | Pages de formulaire : ajout du suivi seulement (`track`, `trackFormFailure`). `submitForm` exige désormais un `id` en retour, ce que le serveur renvoie. **Aucun changement de Turnstile.** |
| 19/11 22:26 | redéploiement submit-form v10, notify-lead v23, dashboard-metrics v8 (commit 7981e0e) | submit-form : journal des échecs d'insertion seulement, **après** Turnstile et quota. |

Aucun changement ne touche `src/lib/turnstile.ts`, `turnstile.ts` côté serveur ni la clé publique depuis le 16/11. Le seul élément qui a pu changer hors Git est **la configuration Cloudflare du widget et la valeur du secret** : d'où T0-C.

## 4. Hypothèses restantes

Les lignes de `form_throttle` prouvent qu'aucune requête n'a dépassé l'étape Turnstile depuis le 16/11 à 17:24. L'échec, s'il existe, se situe donc à l'un de ces points :

| # | Hypothèse | Signe distinctif | Test qui tranche |
|---|---|---|---|
| H1 | Le navigateur n'obtient pas de jeton (interaction exigée, délai de 20 s dépassé, bloqueur). La requête **n'est jamais envoyée**. | Aucun POST submit-form dans les logs ; message « vérification anti-robot » | T0-A + recette |
| H2 | Clés publique et secrète de deux widgets différents, ou widget modifié | POST reçus, tous en 403 `invalid-input-response` | T0-A + T0-C |
| H3 | Le widget a été changé dans Cloudflare (mode, domaine, suppression) | Analytics Cloudflare vides ou en erreur | T0-B |
| H4 | Pas de vrai visiteur ayant soumis (baisse de trafic) | Aucun POST, analytics Cloudflare sans défi lancé | T0-A + T0-B, et GA4 en D3 |

Écartées : secrets absents, clé secrète invalide, CORS, `verify_jwt`, fonction de quota cassée, droits d'insertion, triggers, code déployé différent du dépôt.

## 5. Guide T0 (lecture seule, à faire par Tristan)

### T0-A : Supabase, journaux de submit-form

1. Dashboard Supabase → projet **hamac-investissements** → **Edge Functions** → **submit-form**.
2. Onglet **Invocations** : choisir la plus longue période disponible (souvent 24 h en offre gratuite, 7 jours en Pro). Noter le nombre de POST et la répartition 200 / 400 / 403 / 429. Ignorer les deux requêtes du 01/12 (un 400 suivi d'un 403, à quelques secondes d'intervalle) : ce sont mes sondes.
3. Onglet **Logs** : rechercher `turnstile refusé`. Chaque ligne donne `raison` et `form=`.
4. Pour aller plus loin : **Logs → Logs Explorer**, coller :
   ```sql
   select timestamp, event_message
   from function_logs
   where event_message like '%[submit-form]%'
   order by timestamp desc
   limit 200
   ```
5. À me rapporter :
   - nombre de POST par code de retour ;
   - les raisons Turnstile ;
   - l'ancienneté maximale visible.

Lecture des résultats :
- aucun POST hors sondes → H1 ou H4 ;
- des 403 `invalid-input-response` → H2 ;
- des 403 `hostname_mismatch` ou `action_mismatch` → configuration ;
- des 400 → règles de saisie.

### T0-B : Cloudflare, widget Turnstile

1. Tableau de bord Cloudflare → **Turnstile** → widget dont la clé publique est `0x4AAAAAAGDQSxERC-S8iNRv`.
2. Vérifier :
   - le widget existe toujours ;
   - les **Hostnames** contiennent `hamacpatrimoine.com` (et `www.` si utilisé) ;
   - le **mode** (Managed, Non-interactive ou Invisible) ;
   - la date de dernière modification si elle est affichée.
3. Onglet **Analytics**, depuis le 16/11 :
   - défis émis, résolus et non résolus ;
   - part des défis interactifs ;
   - répartition par navigateur et par pays si disponible.
   Beaucoup de défis non résolus confirmerait H1. Aucun défi émis orienterait vers H4.

### T0-C : appariement des clés, sans jamais afficher le secret

Dans Cloudflare, ouvrir le widget, copier la **Secret Key**, puis dans un terminal :

```bash
read -s TS && printf %s "$TS" | shasum -a 256 && unset TS
```

Coller le secret (rien ne s'affiche), valider, puis comparer avec l'empreinte enregistrée dans Supabase :

colonne DIGEST de `TURNSTILE_SECRET_KEY` dans `supabase secrets list --project-ref lxkhozdshbpdjnanbnzi`

- Empreintes identiques : clés appariées, H2 écartée.
- Empreintes différentes : H2 confirmée. Correction = remplacer `TURNSTILE_SECRET_KEY` par le secret du bon widget, **après validation**. Aucun redéploiement n'est nécessaire ; les secrets sont lus à chaque requête.

### T0-D : Resend, dernière demande réelle

1. Tableau de bord Resend → **Emails**, filtrer sur le 16/11 entre 17:20 et 17:30 (heure de Paris).
2. On attend deux envois : la notification agence (vers les destinataires `LEAD_NOTIFY_TO`) et l'accusé prospect. Noter le statut de chacun (Delivered, Bounced…).
3. **Domains** : vérifier que `send.hamacpatrimoine.com` est toujours « Verified ».
4. Me confirmer aussi l'identité des destinataires `LEAD_NOTIFY_TO`, pour la validation de la recette. La valeur n'est lisible que dans les secrets.

## 6. Recette réelle des quatre formulaires (préparée, non exécutée)

### Prérequis à valider

- [ ] Destinataires de la notification agence confirmés (T0-D) et **prévenus** : 4 à 8 e-mails « RECETTE » arrivent, à ne pas traiter.
- [ ] Adresse de réception des accusés prospect choisie. Proposition : `tristan+recette-<formulaire>@otomateagency.com`. Le `+` est accepté par la validation.
- [ ] T0-C fait. Si les clés ne sont pas appariées, corriger d'abord, sinon la recette échouera de façon prévisible.

### Données de test

Pas de chiffre ni de point dans les noms : le serveur les refuse.

| Champ | Valeur |
|---|---|
| Prénom / first_name | `Recette` |
| Nom / last_name | `Otomate Test` |
| E-mail | `tristan+recette-<formulaire>@otomateagency.com` |
| Téléphone | `06 00 00 00 00` |
| Message | `RECETTE D2-A - demande de test, ne pas traiter` |

### Déroulé

Navigateurs :
- **Chrome macOS**, en navigation normale, sur le Wi-Fi ;
- **Safari iPhone**, en **4G** : autre adresse IP, pour respecter le quota de 5 envois par IP toutes les 10 minutes.

Avant chaque envoi : ouvrir les outils de développement (Chrome : onglets Réseau et Console), filtrer sur `submit-form`.

| # | Page | Données spécifiques |
|---|---|---|
| R1 | https://hamacpatrimoine.com/fr/contact | Projet : « Vendre » |
| R2 | https://hamacpatrimoine.com/fr/acheter/85972208 (bien actif, Oullins-Pierre-Bénite) | formulaire de la fiche |
| R3 | https://hamacpatrimoine.com/fr/estimation | type « Appartement », commune « Oullins » |
| R4 | https://hamacpatrimoine.com/fr/off-market | type, secteur et budget renseignés |

Espacer les envois d'au moins une minute. Pour chacun, noter :
1. l'heure exacte ;
2. si la case Turnstile est apparue ;
3. le message affiché ;
4. dans l'onglet Réseau, l'existence d'une requête `submit-form`, son **code** et le **corps de la réponse** (`{"ok":true,"id":…}` ou `{"error":…,"reason":…}`) ;
5. la réception du mail agence et de l'accusé prospect.

### Résultats attendus et lecture

| Observation | Signification |
|---|---|
| 200 `{"ok":true,"id":"…"}`, mail agence et accusé reçus | Formulaire fonctionnel sur ce navigateur |
| Message anti-robot **sans** requête submit-form | H1 : le jeton n'a pas été obtenu dans le navigateur |
| 403 `turnstile_failed` + raison | H2 ou configuration, selon la raison |
| 400 `invalid_payload` | Règle de saisie (le champ est indiqué dans la réponse) |
| 429 | Quota par IP atteint : attendre 10 minutes |
| 200 mais pas de mail | notify-lead / Resend : je lis alors `delivery_failures` |

### Contrôles que je fais après chaque envoi (lecture seule)

- une nouvelle ligne dans la bonne table et une ligne dans `form_throttle` ;
- `delivery_failures` toujours vide ;
- l'envoi apparaît dans « Dernières demandes » via `dashboard_metrics_read`.

Les lignes de recette **restent en base**. Elles seront qualifiées `test` au lot D2-B, jamais supprimées.

## 7. Prochaine action

T0-A et T0-C (10 minutes en tout) suffisent pour savoir si une requête atteint le serveur et si les clés sont appariées. Ensuite, recette R1 à R4 sur Chrome puis sur iPhone.

Si H1 est confirmée, le correctif à préparer (sans contourner Turnstile) :
- envoyer la requête même sans jeton, pour tracer le refus ;
- afficher la case Turnstile au second essai ;
- conserver la saisie ;
- proposer téléphone et e-mail.

Il sera livré sur une branche, testé, puis déployé après validation.
