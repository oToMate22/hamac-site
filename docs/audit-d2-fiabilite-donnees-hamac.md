# Lot D2 : fiabilité des données Hamac (diagnostic)

Diagnostic réalisé le 2026-12-01, **en lecture seule**. Aucune ligne n'a été modifiée ou supprimée, rien n'a été commité ni déployé. Aucun envoi de formulaire n'a été fait.

Sources : code du dépôt `hamac-site`, code réellement déployé (téléchargé et comparé), base Supabase `lxkhozdshbpdjnanbnzi` (requêtes `SELECT` uniquement), exécution de `dashboard_metrics_read` (fonction `stable`), site public `hamacpatrimoine.com`. Le document de l'audit D1 du 27/11 n'a pas été retrouvé sur le disque : ce rapport repart des données.

---

## 1. Synthèse

| # | Constat | Gravité |
|---|---|---|
| A1 | **Aucune demande depuis le 16/11 17:24.** Aucune soumission n'a franchi Turnstile depuis : la table de quota n'a reçu aucune ligne. La cause n'est pas encore prouvée (voir §2). | Critique |
| A2 | **Les KPI de novembre sont faussés à 83 %.** Le dashboard affiche 54 demandes. On compte 9 demandes réelles, 38 spams et 7 tests. | Critique |
| A3 | Sur tout l'historique (95 lignes) : **13 demandes réelles** au plus, 39 tests, 39 spams, 4 internes à confirmer. | Élevée |
| A4 | Les refus Turnstile et les échecs côté navigateur ne laissent **aucune trace exploitable**. Une demande perdue est invisible pour l'agence et pour le dashboard. | Élevée |
| A5 | L'ancien `type_contact = 'fiche_bien'` (7 lignes, toutes des tests de mai) est compté comme « contact » et non comme « bien ». | Faible |
| A6 | Catalogue dynamique et sécurisation d'apimo-proxy : **aucune régression constatée** côté dashboard (§6). | — |

---

## 2. A1 : aucune demande depuis le 16 novembre

### Faits constatés

- Dernières lignes : `leads` le 16/11 17:24 (Paris), `offmarket` le 16/11 10:10, `estimation` le 12/11.
- `form_throttle` ne contient **qu'une ligne** (16/11 17:24), celle de la dernière demande réelle (une succession, arrivée par submit-form).
  `claim_form_slot()` purge les lignes de plus de 7 jours et ajoute une ligne à chaque soumission acceptée. Cette ligne existe encore 14 jours plus tard : **aucune requête n'a atteint l'étape du quota depuis**, donc aucune n'a passé validation + Turnstile.
- Code déployé : `submit-form` v10, `notify-lead` v23 et `dashboard-metrics` v8 sont **identiques octet pour octet** au dépôt.
- Secrets présents : `TURNSTILE_SECRET_KEY`, `FORM_IP_SALT`, `RESEND_API_KEY`, `LEAD_NOTIFY_TO/FROM`, `DASHBOARD_*`.
- CORS : le préflight depuis `https://hamacpatrimoine.com` répond 204 avec la bonne origine.
- Front en production : la clé Turnstile publique et l'URL Supabase sont bien embarquées dans le bundle. Il n'y a pas de CSP bloquante.
- Widget Turnstile : il s'affiche sur `hamacpatrimoine.com` sans erreur de domaine. Dans le navigateur embarqué de l'outil, il reste bloqué sur « Vérifiez que vous êtes humain », ce qui est attendu pour un navigateur automatisé. Ce test **n'est pas concluant** pour les vrais visiteurs.
- Triggers `notify_*_on_insert` actifs sur les 3 tables. Secret Vault `service_role` présent. Plus aucune policy d'écriture publique.

### Lecture

1. **La chute de volume est d'abord la disparition du spam.** Du 29/10 au 16/11, 39 lignes étaient des robots qui écrivaient **directement dans l'API REST**. On le voit à trois signes : nom aléatoire de 36 à 47 caractères, message d'un seul mot aléatoire, et absence du préfixe `[Projet: …]` que le vrai formulaire ajoute. La fermeture des INSERT directs (16–17/11) les a arrêtés. C'était voulu, et ça marche.
2. **Mais les demandes réelles ont aussi disparu.** Entre le 30/10 et le 16/11, il y a eu 10 demandes réelles en 18 jours (≈ 3,9 par semaine). Sur ce rythme, 14 jours sans aucune demande ont environ 0,03 % de chances d'arriver par hasard. Un blocage est donc très probable, mais il n'est pas prouvé.
3. Le serveur étant conforme, la suspicion porte sur l'**obtention du jeton Turnstile dans le navigateur** :
   - `appearance: 'interaction-only'` + `execution: 'execute'` : si Cloudflare exige une interaction (Safari iOS, réseaux d'entreprise, bloqueurs, Private Relay), la case apparaît au moment de l'envoi et le visiteur a 20 s pour la cocher.
   - Si aucun jeton n'est obtenu, `submitForm()` lève l'erreur **avant tout appel serveur** (`if (!turnstileToken) throw …`). Le serveur ne voit rien et rien n'est journalisé.
   - Le message affiché (« Rechargez la page et réessayez ») fait perdre la saisie.

### Ce qui manque pour conclure (lectures à faire, sans écriture)

| Source | Ce qu'on cherche | Qui |
|---|---|---|
| Supabase → Edge Functions → submit-form → Logs / Invocations depuis le 16/11 | Nombre de POST et répartition 200 / 400 / 403 (`turnstile refusé: <raison>`) / 429. Zéro POST = le blocage est dans le navigateur. | Tristan (je n'ai pas extrait le jeton CLI du trousseau pour interroger l'API de logs) |
| Cloudflare → Turnstile → widget Hamac → Analytics | Défis émis, résolus, échoués, interactifs, par navigateur | Tristan |
| Resend → Logs, 16/11 vers 17:24 | Mail agence et accusé prospect de la dernière demande | Tristan |
| GA4, événement d'échec de formulaire (code `turnstile`) | Confirmation côté visiteurs | **Hors périmètre D2** (lot D3) |

---

## 3. A2–A3 : demandes de test et spam comptés dans les KPI

### Règle de classement utilisée (diagnostic, rien n'est écrit)

- **test** : domaine `otomateagency.com`, `otomate.bar`, `example.com`, `test.fr`, `tt.fr`, `g.com`, `x.fr`, ou le mot « test »/« essai » dans le nom ou le message.
- **interne ?** : adresse `@hamacpatrimoine.com` (essais de l'agence des 28–29/10, au moment de la mise en place des notifications). **À confirmer par Hamac.**
- **spam** : domaine `probox.my.id`, ou nom de 30 caractères ou plus en « camelCase » aléatoire, ou off-market sans type, secteur ni budget.
- **réel** : tout le reste.

### Répartition par mois

| Mois | Réel | Test | Spam | Interne ? | **Affiché par le dashboard** |
|---|---|---|---|---|---|
| 2026-04 | 0 | 1 | 0 | 0 | 1 |
| 2026-05 | 1 | 11 | 0 | 0 | 12 |
| 2026-06 | 2 | 2 | 0 | 0 | 4 |
| 2026-09 | 0 | 2 | 0 | 0 | 2 |
| 2026-10 | 1 | 16 | 1 | 4 | 22 |
| 2026-11 | **9** | 7 | 38 | 0 | **54** |

Effets sur les indicateurs :
- « Demandes reçues » de novembre : 54 au lieu de 9. Le comparatif avec octobre (22) affiche +145 % au lieu de 1 → 9.
- « Estimations » : octobre affiche 6 et novembre 1. **Aucune estimation réelle n'a été reçue sur ces deux mois.**
- « Off-market » de novembre : 15 affichées, dont 2 réelles.
- « Dernières demandes » : correctes pour l'instant (la dernière ligne est réelle). Mais un test futur y apparaîtrait en tête.

### Identifiants (8 premiers caractères de l'UUID, date)

**Tests (39)**
- leads : bcef7d9d(28/04) a88cfee1(20/05) 0d76409b(20/05) 039885b8 223b52fe 0efefa36 e45893fe b704b017 a66f8266 8a0d5e0c (26/05, série `fiche_bien`) f5c52095(05/06) 0894f027(26/09) ddfe5068 773af8df ad982739 7d1aff63 35d92008 ea0edd1f (05/10) d6268e98 d06e510f (27/10) 99c8ddfe(28/10) 4a7739c3 aba30fb6 06fdb850 954d7014 (12/11) dafdfb0d(16/11)
- estimation : 13419f76(20/05) 31f49b85(16/06) 8c3cf55e(26/09) a7d23ac6 19a61b87 (05/10) 9e93d700(27/10) 6920cb0a(28/10) e88b9fca(12/11)
- offmarket : 7bfa5516(26/05) 038b5fde 9bb89015 (05/10) 23f4a7bd(27/10) 1150763c(12/11)

**Interne à confirmer (4)** : leads b51f4455(28/10) bec692b3(29/10) · estimation 9f45cc67(28/10) 8860520d(29/10)

**Réel à confirmer (3)** : 957622c8 et f311e022 (05/06, envoyés à 4 minutes d'intervalle autour du test f5c52095) · b937ad85 (27/05, le lendemain de la série de tests `fiche_bien`)

**Réel probable (10)** : leads 314e7982(30/10) 44ada833(07/11) 5fc75568(11/11) 11e68734(12/11) bfc3a2a4(14/11) 6bb040d9(14/11) 1fa3808b(15/11) c5b4ebb9(16/11) · offmarket 1ec516c1(09/11) 78a8565d(09/11)

**Spam (39)** : leads 408edff5(29/10) c7453d5d(04/11) 43676f2b(05/11) 1f8a1be3(07/11) 0c6fa39e(11/11) 079efbbb df71b0fb (12/11) b5cf15d3 27225a8a f2e7be33 e376376e 2b029b55 2a4b57cd ca952dd8 acc33a79 ec4d947e (14/11) 2173cdbe c26b05c9 54507e32 a3be6c19 111b98fb a494b2a8 8606e824 (15/11) ee6d5d19 4394513d 045e3ee8 bdfc3eaf (16/11) · offmarket 89f3703e(07/11) a7d813e0(12/11) 63cf6551 278202c8 1620123b 5dc1b39d f30b340c (14/11) 6d020666 5cd0b68f 5819b733 (15/11) 8d0f952a fbfc7f84 (16/11)

---

## 4. Méthode durable d'exclusion (proposition, rien n'est appliqué)

Principe : **ne jamais toucher aux lignes métier**. On qualifie à côté, de façon réversible et tracée, et le dashboard filtre.

1. **Table de qualification séparée** `public.submission_flags`
   `(source_table, row_id, flag ∈ {test, spam, internal}, reason, flagged_by, flagged_at)`, clé unique `(source_table, row_id)`.
   RLS active, aucun accès public, écriture réservée au service.
   - Les tables `leads` / `estimation_submissions` / `offmarket_submissions` restent inchangées.
   - Annuler une qualification = supprimer la ligne de qualification. La demande, elle, n'est jamais touchée.
2. **Rattrapage de l'historique** : un script SQL insère les qualifications de la liste §3, **après validation ligne à ligne** par Tristan. Les 4 « internes » et les 3 « réels à confirmer » sont tranchés par Hamac.
3. **Marquage automatique des futurs tests**, sans heuristique fragile :
   - Convention : toute soumission de test utilise une adresse `…@example.test` (TLD réservé, ne reçoit jamais de mail) ou `tristan+test…@otomateagency.com`.
   - `submit-form` insère la ligne puis la qualification `test` dans la même requête. `notify-lead` n'envoie pas d'accusé prospect pour un test et préfixe le mail agence par `[TEST]`.
4. **Le spam reste filtré à l'entrée** (Turnstile + validation). Le spam historique est qualifié une fois pour toutes. Pas de règle de spam automatique dans le dashboard : elle risquerait d'écarter un vrai prospect.
5. **Dashboard** : `dashboard_metrics_read` exclut les lignes qualifiées et renvoie en plus `excluded: {test, spam, internal}`. L'écran peut ainsi afficher « 9 demandes (45 exclues) ». L'historique reste intact et vérifiable. Cela tranche l'arbitrage **D7** du HANDOFF dashboard.
6. Correction annexe : traiter `type_contact = 'fiche_bien'` comme `bien` (A5).

---

## 5. A4 : rendre visibles les demandes perdues (corrections recommandées)

1. **Côté navigateur** : quand Turnstile ne rend pas de jeton, appeler quand même `submit-form` avec un jeton vide. Le serveur répond 403 `missing_token`, et le refus devient visible dans les logs et dans le journal.
2. **Côté serveur** : compter les refus de vérification (`turnstile`, `rate_limited`) dans le journal d'échecs, sous une nouvelle étape « Vérification anti-robot ». On ne stocke que des compteurs, aucune identité. Le dashboard affiche alors les tentatives bloquées.
3. **Expérience visiteur** : en cas d'échec, conserver la saisie, afficher la case Turnstile (`appearance: 'always'` au second essai) et proposer téléphone et e-mail de l'agence.
4. **Alerte** : 7 jours sans aucune demande → mail à `ALERT_EMAIL_TO` (le canal existe déjà pour le catalogue).

---

## 6. Cohérence Supabase ↔ dashboard-metrics et non-régression

| Vérification | Résultat |
|---|---|
| `dashboard_metrics_read('2026-11-01','2026-11-30')` | reçues 54 = contact 33 + bien 5 + off-market 15 + estimation 1. **Identique aux comptes bruts des tables.** L'agrégation est exacte : seul le contenu (tests, spam) fausse les chiffres. |
| Catalogue du dashboard | 134 biens renvoyés = 134 dans `apimo_cache` (rafraîchi le 01/12 à 00:57 UTC) = 134 instantanés servis par `catalog-sync` (actif, mode `active`, pg_cron en place). |
| Rattachement demande ↔ bien | `bien_ref` = référence Apimo (`slug = reference`). Les 5 demandes « bien » de novembre sont toutes rattachées à une fiche du catalogue (somme 5 = 5). |
| apimo-proxy (v52) et catalog-sync (v7), déployés le 27/11 | `dashboard-metrics` n'a pas été redéployée depuis le 19/11 et ne lit pas apimo-proxy, mais directement `apimo_cache`. Aucune régression. |
| Journal des envois (`dashboard_delivery_read`) | Démarré le 19/11, 0 échec. **Non probant** : aucune soumission n'a eu lieu depuis. |
| `dashboard_nonce` | 3 appels signés reçus le 01/12 : le connecteur fonctionne. |

Limite connue, déjà présente avant ces changements : une demande sur un bien retiré du catalogue reste dans les totaux, mais disparaît du tableau par bien.

---

## 7. Plan de tests (préparé, non exécuté)

**T0 — Lectures (aucune écriture).** Logs submit-form depuis le 16/11, analytics du widget Turnstile, logs Resend du 16/11 (voir §2).

**T1 — Sondes serveur sans écriture.** Chaque requête s'arrête avant le quota et l'insertion :
1. `{"form":"nope"}` → 400 `invalid_form` (prouve que les secrets sont chargés).
2. `contact` avec des données valides et un faux jeton → 403 `turnstile_failed`. La raison attendue est `invalid-input-response` ; une raison `invalid-input-secret` signalerait une **mauvaise clé secrète**.

**T2 — Parcours réels en production**, après accord et après avoir prévenu Romain et Victor (4 mails agence) :

| Formulaire | Navigateurs | Identité | Attendus |
|---|---|---|---|
| contact | Chrome macOS, Safari iPhone | `Test Otomate` / adresse de test convenue | 200 + id ; ligne en base ; 1 ligne `form_throttle` ; mail agence ; accusé prospect ; apparition dans « Dernières demandes » |
| fiche bien (un bien actif) | idem | idem | idem + `bien_ref` = référence Apimo ; +1 sur la ligne du bien dans le dashboard |
| estimation | idem | idem | idem ; KPI estimations +1 |
| off-market | idem | idem | idem |

Contraintes : au plus 4 envois par IP toutes les 10 minutes (quota : 5). Espacer les navigateurs. Noter l'heure exacte de chaque envoi. Les lignes créées seront qualifiées `test` (§4), jamais supprimées.

**T3 — Cas d'échec.** Avec un bloqueur ou en navigation privée Safari : vérifier le message affiché, la conservation de la saisie, et la trace côté serveur (après correction A4).

**T4 — Cohérence.** Rejouer `dashboard_metrics_read` sur la période des tests : comptes bruts = tables, puis, une fois la qualification en place, total affiché = total brut − exclus.

---

## 8. Ordre proposé

1. T0 + T1 → cause de A1 confirmée ou écartée.
2. Correctif A1/A4 si nécessaire (branche dédiée, revue, déploiement validé).
3. T2 / T3.
4. Table de qualification + rattrapage validé de l'historique + filtre dashboard (§4).
5. T4, puis passage au lot D3 (GA4).
