#!/usr/bin/env bash
# (Re)crée uniquement le runtime Edge de la pile de recette (après up.sh).
# Variables : RECETTE_NOTIFY_TO, RECETTE_RESEND_LIVE, RECETTE_RESEND_KEY (voir up.sh),
#   RECETTE_IDEM_TTL_MS (durée de conservation des clés d'idempotence simulées, 24 h par défaut),
#   RECETTE_NOTIFY_VERIFY_JWT=0 (simule notify-lead déployée avec verify_jwt = false).
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
W="$DIR/.work"
EDGE=public.ecr.aws/supabase/edge-runtime:v1.78.1
# shellcheck disable=SC1091
source "$W/keys.env"
docker rm -f hamac-recette-edge >/dev/null 2>&1 || true
RESEND_HOST=(--add-host api.resend.com:192.0.2.1)
RESEND_KEY=re_recette_fausse_cle_invalide
if [ "${RECETTE_RESEND_LIVE:-0}" = "1" ]; then
  # Mode réel : exige une clé de recette fournie par Tristan et un destinataire Tristan.
  : "${RECETTE_RESEND_KEY:?RECETTE_RESEND_KEY requis en mode réel}"
  case "${RECETTE_NOTIFY_TO:-}" in tristan*@otomateagency.com) ;; *) echo "RECETTE_NOTIFY_TO doit être une adresse tristan@otomateagency.com"; exit 1;; esac
  RESEND_HOST=(); RESEND_KEY="$RECETTE_RESEND_KEY"
fi
docker create --name hamac-recette-edge --network hamac-recette-int --network-alias edge -p 127.0.0.1:54399:9000 \
  "${RESEND_HOST[@]}" --add-host lxkhozdshbpdjnanbnzi.supabase.co:192.0.2.1 --add-host hamacpatrimoine.com:192.0.2.1 \
  -v "$W/functions":/home/deno/functions:ro -v "$DIR/main":/home/deno/main:ro \
  -e RECETTE_JWT_SECRET="$JWT_SECRET" -e SUPABASE_URL=http://127.0.0.1:9000 -e SUPABASE_SERVICE_ROLE_KEY="$SERVICE_KEY" \
  -e TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA -e FORM_IP_SALT=recette-sel-local \
  -e RESEND_API_KEY="$RESEND_KEY" -e RECETTE_RESEND_LIVE="${RECETTE_RESEND_LIVE:-0}" \
  -e RECETTE_SERVICE_JWT="$SERVICE_KEY" -e "SUPABASE_SECRET_KEYS={\"default\":\"$SB_SECRET\"}" -e "SUPABASE_PUBLISHABLE_KEYS={\"default\":\"$SB_PUBLISHABLE\"}" \
  -e "ALERT_EMAIL_TO=${RECETTE_ALERT_TO:-tristan+recette-alerte@otomateagency.com}" \
  -e "RECETTE_IDEM_TTL_MS=${RECETTE_IDEM_TTL_MS:-86400000}" -e "RECETTE_NOTIFY_VERIFY_JWT=${RECETTE_NOTIFY_VERIFY_JWT:-1}" \
  -e "LEAD_NOTIFY_TO=${RECETTE_NOTIFY_TO:-tristan+recette-agence@otomateagency.com}" \
  -e "LEAD_NOTIFY_FROM=[RECETTE HAMAC] <notifications@send.hamacpatrimoine.com>" \
  -e "PROSPECT_FROM=[RECETTE HAMAC] <contact@send.hamacpatrimoine.com>" \
  "$EDGE" start --main-service /home/deno/main -p 9000 >/dev/null
docker network connect hamac-recette-ext hamac-recette-edge
docker start hamac-recette-edge >/dev/null
sleep 4
# Préchauffage : le premier appel à un worker froid peut échouer côté pg_net (artefact local)
for fn in notify-lead submit-form; do curl -s -o /dev/null -X POST "http://127.0.0.1:54399/functions/v1/$fn" -H "authorization: Bearer $ANON_KEY" -d '{}'; done
# Attente active : notify-lead doit répondre (400 = authentifié, corps vide refusé).
for _ in $(seq 1 30); do
  code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:54399/functions/v1/notify-lead" \
    -H "authorization: Bearer $SERVICE_KEY" -H "apikey: $SERVICE_KEY" -H 'content-type: application/json' -d '{}' || true)
  [ "$code" = "400" ] && break
  sleep 1
done
[ "$code" = "400" ] || { echo "notify-lead ne répond pas (code $code)"; exit 1; }
sleep 1

