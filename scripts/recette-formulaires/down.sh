#!/usr/bin/env bash
# Supprime la pile de recette isolée (conteneurs, réseaux, fichiers de travail).
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
docker rm -f hamac-recette-db hamac-recette-rest hamac-recette-edge >/dev/null 2>&1
docker network rm hamac-recette-int hamac-recette-ext >/dev/null 2>&1
pkill -f "recette-formulaires/front-proxy.mjs" 2>/dev/null
rm -rf "$DIR/.work"
echo "Pile de recette supprimée."
