#!/usr/bin/env bash
# Chiffre au repos les secrets Kubernetes du cluster k3d (AES-CBC, clé gérée par k3s).
# Par défaut, k3s les stocke en base64, c'est-à-dire en clair, dans sa base (state.db).
#
# k3s lit /etc/rancher/k3s/config.yaml.d/*.yaml au démarrage : on y active
# « secrets-encryption », on redémarre le nœud, puis on réécrit tous les secrets existants
# (méthode documentée par Kubernetes : une réécriture les stocke chiffrés).
# ⚠ Le redémarrage du cluster le coupe environ 1 min (et les port-forward en cours).
# Idempotent : ne fait rien si le chiffrement est déjà actif.
set -euo pipefail

CLUSTER="${CLUSTER_K3D:-openfaas}"
NOEUD="k3d-${CLUSTER}-server-0"

statut () { docker exec "$NOEUD" k3s secrets-encrypt status 2>/dev/null | grep -E '^Encryption Status' || true; }

if statut | grep -q Enabled; then
  echo "✔ Secrets Kubernetes déjà chiffrés au repos ($NOEUD)"
  exit 0
fi

echo "▶ Activation du chiffrement des secrets sur $NOEUD (redémarrage du nœud)"
docker exec -i "$NOEUD" sh -c 'mkdir -p /etc/rancher/k3s/config.yaml.d && cat > /etc/rancher/k3s/config.yaml.d/chiffrement-secrets.yaml' <<'EOF'
secrets-encryption: true
EOF
# « k3d cluster stop/start » plutôt que « docker restart » : k3d reconfigure alors son load balancer
# (le nœud peut changer d'IP) et réinjecte host.k3d.internal dans le DNS du cluster.
k3d cluster stop "$CLUSTER" >/dev/null
k3d cluster start "$CLUSTER" >/dev/null

echo "▶ Attente de l'API Kubernetes"
for _ in $(seq 1 60); do
  kubectl get --raw /readyz >/dev/null 2>&1 && break
  sleep 2
done
kubectl wait --for=condition=Ready "node/$NOEUD" --timeout=120s >/dev/null
statut

echo "▶ Réécriture des secrets existants (stockés chiffrés à partir de maintenant)"
kubectl get secrets -A -o json | kubectl replace -f - >/dev/null
echo "   $(kubectl get secrets -A --no-headers | wc -l | tr -d ' ') secrets réécrits"

kubectl -n openfaas rollout status deploy/gateway --timeout=180s >/dev/null
echo "✔ Secrets chiffrés. Relance le port-forward : kubectl port-forward -n openfaas svc/gateway 8080:8080"
