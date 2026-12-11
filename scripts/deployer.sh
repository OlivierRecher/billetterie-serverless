#!/usr/bin/env bash
# Construit les fonctions et les déploie sur OpenFaaS (k3d), sans compte cloud.
#
# OpenFaaS CE n'accepte que des images « publiques » : il vérifie, sans identifiants,
# qu'il peut lire l'image dans son registre. On utilise donc un registre LOCAL
# (conteneur billetterie-registre, port 5050), joint par les pods via l'IP de l'hôte.
#
# Le tag est l'empreinte du code : une modification = une nouvelle image = un nouveau déploiement.
# Prérequis : kubectl port-forward -n openfaas svc/gateway 8080:8080 (dans un autre terminal).
set -euo pipefail
cd "$(dirname "$0")/../fonctions"

CLUSTER="${CLUSTER_K3D:-openfaas}"
GATEWAY="${OPENFAAS_URL:-http://127.0.0.1:8080}"
PORT_REGISTRE=5050

if ! docker inspect billetterie-registre >/dev/null 2>&1; then
  echo "▶ Création du registre local (port $PORT_REGISTRE)"
  docker run -d --name billetterie-registre --restart unless-stopped -p "$PORT_REGISTRE:5000" registry:2 >/dev/null
fi
docker start billetterie-registre >/dev/null

# L'hôte tel que les pods le voient (host.k3d.internal). Une IP privée : le contrôle
# d'OpenFaaS l'interroge alors en HTTP, sans TLS.
IP_HOTE=$(kubectl -n kube-system get cm coredns -o jsonpath='{.data.NodeHosts}' | awk '/host.k3d.internal/ {print $1}')
[[ -n "$IP_HOTE" ]] || { echo "host.k3d.internal absent du DNS du cluster : lance « k3d cluster stop $CLUSTER && k3d cluster start $CLUSTER »." >&2; exit 1; }
export REGISTRE="${REGISTRE:-$IP_HOTE:$PORT_REGISTRE}"

# OpenFaaS CE impose imagePullPolicy: Always : le nœud k3d tire donc l'image à chaque démarrage.
# On déclare ce registre HTTP à son containerd : certs.d est relu à chaque tirage (effet immédiat),
# registries.yaml rend la configuration durable après un redémarrage du cluster.
for noeud in $(k3d node list -o json | python3 -c "import json,sys; print(' '.join(n['name'] for n in json.load(sys.stdin) if n.get('role') in ('server','agent') and '$CLUSTER' in n['name']))"); do
  docker exec -i "$noeud" sh -c "mkdir -p '/var/lib/rancher/k3s/agent/etc/containerd/certs.d/$REGISTRE' && cat > '/var/lib/rancher/k3s/agent/etc/containerd/certs.d/$REGISTRE/hosts.toml' && printf 'mirrors:\n  \"%s\":\n    endpoint:\n      - \"http://%s\"\n' '$REGISTRE' '$REGISTRE' > /etc/rancher/k3s/registries.yaml" <<EOF
server = "http://$REGISTRE"
[host."http://$REGISTRE"]
  capabilities = ["pull", "resolve"]
EOF
done

if [[ ! -d template/node24 ]]; then
  echo "▶ Récupération du template node24"
  faas-cli template store pull node24
fi

TAG=$(find billet api-revendeurs -type f -not -path '*/node_modules/*' -print0 | sort -z | xargs -0 shasum | shasum | cut -c1-12)
export TAG
echo "▶ Images : $REGISTRE/billetterie/*:$TAG"

echo "▶ Build (les tests unitaires tournent pendant le build : RUN npm test)"
faas-cli build -f stack.yaml --quiet

for fonction in billet api-revendeurs; do
  image="$REGISTRE/billetterie/$fonction:$TAG"
  docker tag "$image" "localhost:$PORT_REGISTRE/billetterie/$fonction:$TAG"
  docker push -q "localhost:$PORT_REGISTRE/billetterie/$fonction:$TAG" >/dev/null
  echo "   $fonction : poussée dans le registre local"
done

echo "▶ Connexion à la gateway $GATEWAY"
curl -sf "$GATEWAY/healthz" >/dev/null || {
  echo "Gateway injoignable : lance « kubectl port-forward -n openfaas svc/gateway 8080:8080 »." >&2; exit 1; }
kubectl -n openfaas get secret basic-auth -o jsonpath='{.data.basic-auth-password}' | base64 -d \
  | faas-cli login --gateway "$GATEWAY" --username admin --password-stdin >/dev/null

echo "▶ Déploiement"
faas-cli deploy -f stack.yaml --gateway "$GATEWAY"
kubectl -n openfaas-fn rollout status deploy/billet --timeout=120s
kubectl -n openfaas-fn rollout status deploy/api-revendeurs --timeout=120s
echo "✔ Fonctions déployées ($TAG)"
