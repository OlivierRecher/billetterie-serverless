#!/usr/bin/env bash
# Pose tous les secrets, sans jamais les écrire dans le dépôt ni dans un journal :
#   1. base (scripts/installer-base.mjs) : génère ou renouvelle .secrets/billetterie.env (ignoré par Git),
#      puis rôles des fonctions (empreinte SCRAM), Vault, empreintes des clés d'API, compte de service ;
#   2. OpenFaaS : secrets Kubernetes montés en fichiers dans les fonctions (valeurs passées par stdin) ;
#   3. front : web/config.js (URL + clé PUBLIQUE uniquement, ignoré par Git).
#
# Usage : scripts/installer.sh [--renouveler mots-de-passe,webhook,cles-api,compte-billets|tout]
# Idempotent : relançable à volonté (par exemple après « supabase db reset »).
set -euo pipefail
cd "$(dirname "$0")/.."

RENOUVELER=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --renouveler) RENOUVELER="${2:?préciser quoi renouveler}"; shift 2 ;;
    *) echo "usage : $0 [--renouveler mots-de-passe,webhook,cles-api,compte-billets|tout]" >&2; exit 1 ;;
  esac
done

NAMESPACE_FN=openfaas-fn
# Postgres, Auth et Storage vus DEPUIS les pods k3d.
HOTE_DEPUIS_K3D="${HOTE_DEPUIS_K3D:-host.k3d.internal}"
# Identifiant du projet pour l'authentification S3 par jeton de session (« stub » en local,
# la référence du projet chez Supabase hébergé).
PROJET_STORAGE="${PROJET_STORAGE:-stub}"

echo "▶ Lecture de « supabase status »"
eval "$(supabase status -o env 2>/dev/null | grep -E '^[A-Z0-9_]+=')" || {
  echo "Supabase ne tourne pas : lance « supabase start »." >&2; exit 1; }

echo "▶ Base : secrets, rôles (empreinte SCRAM), Vault, clés d'API, compte de service"
node scripts/installer-base.mjs ${RENOUVELER:+--renouveler "$RENOUVELER"}
# shellcheck disable=SC1091
source .secrets/billetterie.env

echo "▶ OpenFaaS : secrets du namespace $NAMESPACE_FN"
secret_k8s () {  # nom, valeur (passée par stdin, jamais en argument)
  printf '%s' "$2" | kubectl -n "$NAMESPACE_FN" create secret generic "$1" \
    --from-file="$1"=/dev/stdin --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  echo "   secret $1"
}
secret_k8s billetterie-webhook "$SECRET_WEBHOOK"
secret_k8s billetterie-db-billet "postgresql://fn_billet:${MDP_FN_BILLET}@${HOTE_DEPUIS_K3D}:54322/postgres"
secret_k8s billetterie-db-revendeurs "postgresql://fn_revendeurs:${MDP_FN_REVENDEURS}@${HOTE_DEPUIS_K3D}:54322/postgres"
# Compte de service (limité au bucket « billets ») au lieu des clés S3 du projet, qui ouvrent tout le stockage.
secret_k8s billetterie-stockage "{\"region\":\"${S3_PROTOCOL_REGION}\",\"accessKeyId\":\"${PROJET_STORAGE}\",\"secretAccessKey\":\"${ANON_KEY}\",\"cleApi\":\"${PUBLISHABLE_KEY:-$ANON_KEY}\",\"email\":\"generateur-billets@service.billetterie.local\",\"motDePasse\":\"${MDP_COMPTE_BILLETS}\"}"
# Ancien secret (clés S3 du projet) : plus utilisé, on le retire du cluster.
kubectl -n "$NAMESPACE_FN" delete secret billetterie-s3 --ignore-not-found >/dev/null

if [[ -n "$RENOUVELER" ]]; then
  # Les fonctions lisent leurs secrets au démarrage : on les redémarre pour qu'elles prennent les nouveaux.
  for fonction in billet api-revendeurs; do
    if kubectl -n "$NAMESPACE_FN" get deploy "$fonction" >/dev/null 2>&1; then
      kubectl -n "$NAMESPACE_FN" rollout restart deploy "$fonction" >/dev/null
      kubectl -n "$NAMESPACE_FN" rollout status deploy "$fonction" --timeout=120s >/dev/null
      echo "   fonction $fonction redémarrée avec les nouveaux secrets"
    fi
  done
fi

echo "▶ Front : web/config.js (URL et clé publique, rien d'autre)"
cat > web/config.js <<EOF
// Généré par scripts/installer.sh, ignoré par Git. La clé « publishable » est publique par
// conception : c'est la RLS, pas cette clé, qui protège les données.
export const SUPABASE_URL = '${API_URL}'
export const SUPABASE_CLE_PUBLIQUE = '${PUBLISHABLE_KEY:-$ANON_KEY}'
EOF

echo "✔ Installation terminée. Clés d'API des revendeurs : .secrets/billetterie.env"
