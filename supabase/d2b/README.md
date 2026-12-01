# Lot D2-B : exclure les tests et le spam des statistiques

## Ce qui change

- Nouvelle table `public.submission_flags` : une ligne = une demande exclue des statistiques (`test` ou `spam`). Elle est lisible seulement par le service, sans accès public.
- Nouvelle règle `public.dashboard_excluded()` : exclut aussi d'office les adresses `@otomateagency.com`, `@otomate.bar`, `@example.com` et `@example.test`.
- `dashboard_metrics_read` ignore les demandes exclues. Sa signature et le document renvoyé ne changent pas : **aucune modification côté dashboard OTOMATE ni côté site**.
- Aucune demande n'est modifiée ni supprimée. Supprimer une qualification réintègre la demande.

## Fichiers

| Fichier | Rôle |
|---|---|
| `supabase/migrations/20261201120000_dashboard_exclusions.sql` | Table, règle, nouvelle lecture |
| `supabase/d2b/qualification-historique.sql` | 43 qualifications (39 spams, 4 tests hors domaines OTOMATE), rejouable |
| `supabase/d2b/rollback.sql` | Retour à la lecture d'origine, retrait de la table et de la règle |
| `supabase/d2b/test-local.sh` | Test complet dans un Postgres jetable sans réseau |

## Déploiement (après validation)

L'historique des migrations est aligné depuis la réparation du 26/11 : `supabase migration list --linked` montre local = distant jusqu'à `20261126090000`. La migration passe donc par `db push`, qui l'applique **et** l'enregistre dans l'historique distant. On n'aggrave pas le désalignement. L'essai à blanc du 01/12 n'annonce que cette migration.

```bash
bash supabase/d2b/test-local.sh
supabase db push --linked --dry-run      # doit lister uniquement 20261201120000_dashboard_exclusions.sql
supabase db push --linked
supabase db query --linked -f supabase/d2b/qualification-historique.sql
```

La qualification est une opération sur les données, pas une migration : elle n'entre pas dans l'historique, et ce fichier sert de trace.

Vérification : `select public.dashboard_metrics_read('2026-11-01','2026-11-30')->'received';` doit renvoyer `9` (54 avant).

Aucune fonction Edge n'est redéployée.

Retour arrière :

```bash
supabase db query --linked -f supabase/d2b/rollback.sql
```

## Exclure une demande plus tard

Un test fait avec une adresse OTOMATE est exclu automatiquement. Pour tout autre cas (spam, test depuis une autre adresse) :

```sql
insert into public.submission_flags (source_table, row_id, flag, reason)
values ('leads', '<uuid de la demande>', 'spam', 'spam : <motif>');
-- source_table : leads | estimation_submissions | offmarket_submissions
```

Pour annuler : `delete from public.submission_flags where source_table = '…' and row_id = '…';`

## En attente de décision Hamac

Ces demandes restent comptées tant qu'elles ne sont pas qualifiées :
- 4 envois internes `@hamacpatrimoine.com` des 28 et 29/10 : b51f4455, bec692b3, 9f45cc67, 8860520d ;
- 3 demandes à confirmer : 957622c8 (05/06), f311e022 (05/06), b937ad85 (27/05).
