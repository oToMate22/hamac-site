#!/usr/bin/env bash
# Recette isolée des formulaires Hamac : monte une pile locale jetable
# (Postgres Supabase + PostgREST + Edge Runtime) avec le schéma réel de production,
# sans aucune donnée, et avec les notifications rendues inoffensives.
#
# Isolation (4 couches, vérifiées par la commande `verify` ci-dessous) :
#   1. LEAD_NOTIFY_TO = tristan+recette-agence@otomateagency.com (jamais les agents)
#   2. RESEND_API_KEY factice : même une fuite serait refusée par Resend (401)
#   3. harness/patch.ts intercepte api.resend.com et siteverify dans le runtime
#   4. /etc/hosts du runtime : resend, *.supabase.co de prod et hamacpatrimoine.com -> 192.0.2.1 ;
#      la base est sur un réseau docker "internal" (aucun accès Internet)
#
# Usage : bash scripts/recette-formulaires/up.sh   puis   node scripts/recette-formulaires/api-tests.mjs
#         bash scripts/recette-formulaires/down.sh pour tout supprimer.
# Prérequis : Docker, CLI supabase liée à lxkhozdshbpdjnanbnzi (lecture du schéma seulement).
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
W="$DIR/.work"
PG=public.ecr.aws/supabase/postgres:17.12.0.000
REST=public.ecr.aws/supabase/postgrest:v14.18
EDGE=public.ecr.aws/supabase/edge-runtime:v1.78.1
mkdir -p "$W/functions"

# Clés locales (jamais celles de la prod)
if [ ! -f "$W/keys.env" ]; then
  (cd "$W" && node -e '
const c=require("crypto");const sec=c.randomBytes(32).toString("hex");
const b=o=>Buffer.from(JSON.stringify(o)).toString("base64url");
const sign=p=>{const h=b({alg:"HS256",typ:"JWT"}),q=b(p);return h+"."+q+"."+c.createHmac("sha256",sec).update(h+"."+q).digest("base64url")};
const exp=Math.floor(Date.now()/1000)+86400*30;
const r=()=>c.randomBytes(18).toString("base64url");
require("fs").writeFileSync("keys.env",`JWT_SECRET=${sec}\nANON_KEY=${sign({iss:"recette",role:"anon",exp})}\nSERVICE_KEY=${sign({iss:"recette",role:"service_role",exp})}\nVAULT_SERVICE_KEY=${sign({iss:"recette",role:"service_role",iat:1777334400,exp})}\nSB_SECRET=sb_secret_recette_${r()}\nSB_PUBLISHABLE=sb_publishable_recette_${r()}\n`)')
fi
# shellcheck disable=SC1091
source "$W/keys.env"

# Clé anon PUBLIQUE de prod (déjà dans le bundle du site) : sert uniquement au catalogue (apimo-proxy)
curl -s https://hamacpatrimoine.com/fr/contact | grep -o '/fr/assets/index-[^"]*\.js' | head -1 \
  | xargs -I{} curl -s https://hamacpatrimoine.com{} \
  | grep -o 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*' | head -1 > "$W/prod-anon.txt"

# Schéma de prod (sans données), trigger redirigé vers le runtime local
supabase db dump --linked --schema public,private -f "$W/schema.sql" >/dev/null 2>&1
# Ancien trigger (avant migration) pointé vers le runtime local, par sécurité.
sed "s#https://lxkhozdshbpdjnanbnzi.supabase.co/functions/v1/notify-lead#http://edge:9000/functions/v1/notify-lead#" \
  "$W/schema.sql" > "$W/schema-recette.sql"

# Fonctions : copies conformes + point d'entrée qui charge le harnais en premier
rm -rf "$W/functions"; mkdir -p "$W/functions/_harness"
cp -R "$ROOT/supabase/functions/_shared" "$W/functions/"
cp "$DIR/harness/patch.ts" "$W/functions/_harness/patch.ts"
for f in submit-form notify-lead; do
  mkdir -p "$W/functions/$f"; cp "$ROOT/supabase/functions/$f/"*.ts "$W/functions/$f/"
  mv "$W/functions/$f/index.ts" "$W/functions/$f/app.ts"
  printf 'import "../_harness/patch.ts"\nimport "./app.ts"\n' > "$W/functions/$f/index.ts"
done

docker network create --internal hamac-recette-int >/dev/null 2>&1 || true
docker network create hamac-recette-ext >/dev/null 2>&1 || true
docker rm -f hamac-recette-db hamac-recette-rest hamac-recette-edge >/dev/null 2>&1 || true

docker run -d --name hamac-recette-db --network hamac-recette-int --network-alias db -e POSTGRES_PASSWORD=recette \
  "$PG" postgres -c config_file=/etc/postgresql/postgresql.conf >/dev/null
for _ in $(seq 1 60); do docker exec hamac-recette-db pg_isready -U postgres -h localhost >/dev/null 2>&1 && break; sleep 1; done; sleep 3
PSQL=(docker exec -i hamac-recette-db psql -q -U supabase_admin -d postgres)
"${PSQL[@]}" -c "create extension if not exists pg_net with schema extensions" -c "create extension if not exists pg_cron" >/dev/null
"${PSQL[@]}" < "$W/schema-recette.sql" >/dev/null 2>&1
"${PSQL[@]}" -c "select vault.create_secret('$VAULT_SERVICE_KEY','service_role')" -c "alter role authenticator with password 'recette'" \
  -c "insert into public.delivery_journal(started_on) values (current_date) on conflict do nothing" \
  -c "revoke all on public.leads, public.estimation_submissions, public.offmarket_submissions, public.form_throttle, public.delivery_failures, public.delivery_journal, public.submission_flags from public, anon, authenticated" >/dev/null

# Migrations de la branche postérieures au schéma de prod (RECETTE_SKIP_MIGRATIONS=1 pour tester la prod actuelle)
if [ "${RECETTE_SKIP_MIGRATIONS:-0}" != "1" ]; then
  for m in "$ROOT"/supabase/migrations/20261209*.sql; do
    [ -f "$m" ] || continue
    echo "migration $(basename "$m")"
    # Rôle postgres, comme `supabase db push` en production (propriétaire des objets).
    docker exec -i hamac-recette-db psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres < "$m" >/dev/null
  done
  "${PSQL[@]}" -c "update private.notification_settings set endpoint = 'http://edge:9000/functions/v1/notify-lead', started_at = now() - interval '1 day'" >/dev/null 2>&1 || true
  # RECETTE_KEY_MODE=new : le trigger appelle notify-lead avec la nouvelle clé sb_secret (Vault notify_secret_key)
  if [ "${RECETTE_KEY_MODE:-legacy}" = "new" ]; then
    "${PSQL[@]}" -c "select vault.create_secret('$SB_SECRET','notify_secret_key')" >/dev/null
  fi
fi

docker run -d --name hamac-recette-rest --network hamac-recette-int --network-alias postgrest \
  -e PGRST_DB_URI=postgres://authenticator:recette@db:5432/postgres -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon \
  -e PGRST_JWT_SECRET="$JWT_SECRET" "$REST" >/dev/null

bash "$DIR/edge.sh"

echo "== Vérification de l'isolation"
docker exec hamac-recette-edge printenv LEAD_NOTIFY_TO RESEND_API_KEY
docker exec hamac-recette-edge sh -c 'grep -E "resend|supabase.co|hamacpatrimoine" /etc/hosts'
docker exec hamac-recette-edge printenv ALERT_EMAIL_TO
docker network inspect hamac-recette-int --format 'réseau base internal={{.Internal}}'
curl -s -o /dev/null -w "submit-form local : %{http_code} (attendu 400)\n" -X POST http://127.0.0.1:54399/functions/v1/submit-form -d '{"form":"nope"}'
echo "Prêt. Site en mode recette : créer .env.recette.local (voir README) puis npx vite --mode recette --port 5175"
