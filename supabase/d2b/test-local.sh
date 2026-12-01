#!/usr/bin/env bash
# Test local du lot D2-B, sans réseau et sans toucher à la production.
# Postgres 16 jetable (--network none), données synthétiques, assertions SQL.
# Usage : bash supabase/d2b/test-local.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NAME="hamac-d2b-test-$$"
PSQL=(docker exec -i "$NAME" psql -v ON_ERROR_STOP=1 -q -U postgres -d postgres)

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --rm --name "$NAME" --network none -e POSTGRES_PASSWORD=local postgres:16 >/dev/null
for _ in $(seq 1 30); do
  docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break
  sleep 1
done
sleep 1

echo "1. Schéma équivalent à la production"
"${PSQL[@]}" <<'SQL'
create role anon nologin; create role authenticated nologin; create role service_role nologin;
create table public.leads (id uuid primary key default gen_random_uuid(), created_at timestamptz default now(),
  nom text not null, email text not null, telephone text, message text, type_contact text, bien_ref text);
create table public.estimation_submissions (id uuid primary key default gen_random_uuid(), created_at timestamptz default now(),
  property_type text not null, city text not null, surface_habitable int, nombre_pieces int, nombre_chambres int,
  surface_terrain int, nom text not null, prenom text not null, email text not null, telephone text not null, message text);
create table public.offmarket_submissions (id uuid primary key default gen_random_uuid(), created_at timestamptz default now(),
  first_name text not null, last_name text not null, email text not null, phone text not null,
  property_type text, sector text, budget text);
create table public.apimo_cache (key text primary key, payload jsonb, fetched_at timestamptz);
SQL
"${PSQL[@]}" < "$ROOT/supabase/migrations/20261118190000_dashboard_metrics.sql"

echo "2. Données synthétiques (novembre 2026)"
"${PSQL[@]}" <<'SQL'
insert into public.apimo_cache values ('properties', '{"properties":[
  {"reference":"85000001","city":{"name":"Oullins"},"area":{"value":80},"price":{"value":300000}},
  {"reference":"85000002","city":{"name":"Écully"},"area":{"value":120},"price":{"value":650000}}]}', now());
insert into public.leads (id, created_at, nom, email, telephone, message, type_contact, bien_ref) values
  ('00000000-0000-4000-8000-000000000001', '2026-11-10 10:00+01', 'Réel Contact', 'reel@gmail.com', '0600000001', 'Bonjour', 'contact', null),
  ('00000000-0000-4000-8000-000000000002', '2026-11-11 10:00+01', 'Réel Bien', 'reel2@hotmail.fr', '0600000002', 'Visite', 'bien', '85000001'),
  ('00000000-0000-4000-8000-000000000003', '2026-11-12 10:00+01', 'Test Otomate', 'tristan@otomateagency.com', '0600000003', 'TEST', 'contact', null),
  ('00000000-0000-4000-8000-000000000004', '2026-11-13 10:00+01', 'Test Exemple', 'qa@example.com', '0600000004', 'TEST', 'bien', '85000002'),
  ('00000000-0000-4000-8000-000000000005', '2026-11-14 10:00+01', 'Xyzabc Qwerty', 'bot@gmail.com', '0600000005', 'aBcDeFgHiJkLmN', 'contact', null),
  ('00000000-0000-4000-8000-000000000006', '2026-11-15 10:00+01', 'Test Ancien', 'a@tt.fr', '0600000006', 'test', 'bien', '85000001');
insert into public.estimation_submissions (id, created_at, property_type, city, nom, prenom, email, telephone) values
  ('00000000-0000-4000-8000-000000000011', '2026-11-16 10:00+01', 'Maison', 'Oullins', 'Réel', 'Estim', 'estim@gmail.com', '0600000011'),
  ('00000000-0000-4000-8000-000000000012', '2026-11-17 10:00+01', 'Maison', 'Lyon', 'Test', 'Estim', 'x@otomate.bar', '0600000012');
insert into public.offmarket_submissions (id, created_at, first_name, last_name, email, phone) values
  ('00000000-0000-4000-8000-000000000021', '2026-11-18 10:00+01', 'Spam', 'Robot', 'spam@yahoo.com', '0600000021'),
  ('00000000-0000-4000-8000-000000000022', '2026-11-19 10:00+01', 'Réel', 'Offmarket', 'off@wanadoo.fr', '0600000022');
create table public._before as
  select public.dashboard_metrics_read('2026-11-01', '2026-11-30') j,
         md5(pg_get_functiondef('public.dashboard_metrics_read(date,date)'::regprocedure)) def;
SQL

check() { "${PSQL[@]}" -c "do \$\$ begin if not ($1) then raise exception 'ÉCHEC : %', \$t\$$2\$t\$; end if; end \$\$;"; echo "   ok  $2"; }
M="public.dashboard_metrics_read('2026-11-01','2026-11-30')"

check "(select (j->'received'->>'value')::int from public._before) = 10" "avant migration : 10 demandes comptées"

echo "3. Migration D2-B (appliquée deux fois : idempotente)"
"${PSQL[@]}" < "$ROOT/supabase/migrations/20261201120000_dashboard_exclusions.sql"
"${PSQL[@]}" < "$ROOT/supabase/migrations/20261201120000_dashboard_exclusions.sql"
check "($M->'received'->>'value')::int = 7" "règle de domaine seule : 7 (3 tests OTOMATE/example exclus)"
check "($M->'estimations'->>'value')::int = 1" "estimations : 1"
check "jsonb_typeof($M->'catalog') = 'array' and jsonb_array_length($M->'catalog') = 2" "catalogue intact : 2 biens"
check "(select (e->>'leads')::int from jsonb_array_elements($M->'catalog') e where e->>'ref' = '85000002') = 0" "le test sur le bien 85000002 n'est plus compté"
check "not exists (select 1 from jsonb_array_elements($M->'latest') e where e->>'when' like '2026-11-12%' or e->>'when' like '2026-11-13%')" "les tests ne sont plus dans les dernières demandes"
check "(select array_agg(k order by k) from jsonb_object_keys($M) k) = (select array_agg(k order by k) from public._before, jsonb_object_keys(j) k)" "même structure de document qu'avant"

echo "4. Qualifications manuelles (spam + test hors domaines)"
"${PSQL[@]}" <<'SQL'
insert into public.submission_flags (source_table, row_id, flag, reason) values
  ('leads', '00000000-0000-4000-8000-000000000005', 'spam', 'test local'),
  ('leads', '00000000-0000-4000-8000-000000000006', 'test', 'test local'),
  ('offmarket_submissions', '00000000-0000-4000-8000-000000000021', 'spam', 'test local');
SQL
check "($M->'received'->>'value')::int = 4" "après qualification : 4 demandes réelles"
check "(select sum(x::int) from jsonb_array_elements_text($M->'byDay'->'contact') x) = 1" "contact : 1"
check "(select sum(x::int) from jsonb_array_elements_text($M->'byDay'->'bien') x) = 1" "bien : 1"
check "(select sum(x::int) from jsonb_array_elements_text($M->'byDay'->'offmarket') x) = 1" "off-market : 1"
check "(select (e->>'leads')::int from jsonb_array_elements($M->'catalog') e where e->>'ref' = '85000001') = 1" "bien 85000001 : 1 demande réelle"
check "(select count(*) from public.leads) = 6 and (select count(*) from public.offmarket_submissions) = 2" "aucune demande supprimée"
"${PSQL[@]}" -c "delete from public.submission_flags where row_id = '00000000-0000-4000-8000-000000000006';"
check "($M->'received'->>'value')::int = 5" "supprimer une qualification réintègre la demande"

echo "5. Droits"
check "not has_table_privilege('anon', 'public.submission_flags', 'select')" "anon ne lit pas les qualifications"
check "not has_function_privilege('anon', 'public.dashboard_excluded(text,uuid,text)', 'execute')" "anon n'exécute pas la règle"
check "not has_function_privilege('anon', 'public.dashboard_metrics_read(date,date)', 'execute')" "anon n'exécute pas la lecture"
check "has_function_privilege('service_role', 'public.dashboard_metrics_read(date,date)', 'execute')" "service_role exécute la lecture"

echo "6. Script de qualification de l'historique (syntaxe et idempotence)"
"${PSQL[@]}" < "$ROOT/supabase/d2b/qualification-historique.sql" >/dev/null
"${PSQL[@]}" < "$ROOT/supabase/d2b/qualification-historique.sql" >/dev/null
check "(select count(*) from public.submission_flags where reason <> 'test local') = 43" "43 qualifications insérées, rejouable sans doublon"

echo "7. Retour arrière"
"${PSQL[@]}" < "$ROOT/supabase/d2b/rollback.sql"
check "md5(pg_get_functiondef('public.dashboard_metrics_read(date,date)'::regprocedure)) = (select def from public._before)" "fonction identique à l'origine"
check "to_regclass('public.submission_flags') is null and to_regprocedure('public.dashboard_excluded(text,uuid,text)') is null" "table et règle retirées"
check "$M = (select j from public._before)" "résultat identique à l'avant-migration"

echo "Tous les tests D2-B sont passés."
