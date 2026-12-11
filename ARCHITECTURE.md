# Livrable d'architecte : billetterie serverless

Une page. Les décisions détaillées (contexte, alternatives écartées) sont dans [docs/ADR.md](docs/ADR.md).

## 1. Composants et flux

```mermaid
flowchart LR
  subgraph Clients
    W["Navigateur<br/>web/ · clé publique"]
    RA["Revendeur A (script)"]
    RB["Revendeur B (script)"]
  end
  subgraph SB["Supabase (BaaS)"]
    AUTH["Auth<br/>JWT"]
    REST["PostgREST"]
    PG[("PostgreSQL<br/>RLS · interne.reserver_place<br/>pg_cron · pg_net + Vault")]
    ST["Storage<br/>bucket privé « billets »"]
    RT["Realtime"]
  end
  subgraph OF["OpenFaaS sur k3d (FaaS)"]
    GW["gateway"]
    API["api-revendeurs"]
    Q["NATS + queue-worker"]
    BIL["billet"]
  end
  W -- "inscription, connexion" --> AUTH
  W -- "rpc reserver / confirmer / annuler, select (JWT)" --> REST --> PG
  W -- "URL signée 10 min" --> ST
  PG -- "WAL" --> RT -- "places restantes, statut des billets" --> W
  RA -- "X-Api-Key + Idempotency-Key" --> GW
  RB -- "X-Api-Key + Idempotency-Key" --> GW
  GW --> API -- "pg, rôle fn_revendeurs" --> PG
  PG -- "webhook signé HMAC (pg_net)" --> GW -- "/async-function/billet" --> Q --> BIL
  BIL -- "QR code PNG (S3, jeton du compte de service)" --> ST
  BIL -- "statut « pret » (pg, rôle fn_billet)" --> PG
```

- **Une seule autorité de stock** : les 3 canaux convergent vers `interne.reserver_place` (SQL). Le site y arrive par PostgREST avec le JWT du participant, les revendeurs par la fonction `api-revendeurs`.
- **Cloisonnement par la base** : RLS sur chaque table, droits par colonne (`places_prises`, `organisateur_id`, `role` sont inaccessibles en écriture), fonctions internes hors de l'API, bucket privé lisible par le seul titulaire d'un billet prêt.
- **Billet asynchrone** : la confirmation insère un billet `en_generation` → trigger → `pg_net` (après commit) → gateway `/async-function` → NATS → fonction `billet`. La table `billets` sert d'outbox : `pg_cron` relance avec backoff ce qui n'est pas `pret` (la file OpenFaaS CE ne réessaie pas).
- **Moindre privilège** : le front n'a que la clé publique ; les revendeurs n'ont aucune clé Supabase. Chaque fonction a son rôle Postgres, sans aucun droit sur les tables, qui n'exécute que 2 (`fn_billet`) ou 5 (`fn_revendeurs`) fonctions métier. Limite connue : Supabase ouvre à tous les rôles la file de `pg_net` (voir [ADR-008](docs/ADR.md)). La fonction `billet` écrit dans le stockage avec un **compte de service** que les règles de `storage.objects` limitent au bucket `billets`. Aucune fonction n'utilise la clé `service_role`, ni les clés S3 du projet.
- **Secrets** : Vault Supabase côté base, secrets OpenFaaS montés en fichiers et chiffrés au repos côté cluster. Rien dans le code, le dépôt, le front ni les journaux, ce que vérifie `npm run test:securite`. Renouvellement : `npm run renouveler-secrets -- tout`.

## 2. Zéro survente, et ce que ça coûte

- `SELECT … FOR UPDATE` sur la ligne de l'événement, **puis** recherche de la clé d'idempotence, libération des blocages expirés, et incrément conditionnel `places_prises < capacite`. Une contrainte `CHECK (places_prises BETWEEN 0 AND capacite)` sert de dernier rempart.
- **Coût en débit** : les demandes d'un **même** événement passent une par une. Mesuré ([DEBIT.md](charge/resultats/DEBIT.md)) : ~2 800 réservations/s sur un seul événement quelle que soit la concurrence (p95 21 ms), contre ~7 400/s répartis sur 20 événements. Pour 5 000 réservations **par mois**, la marge est de plusieurs ordres de grandeur. Au-delà (grosse billetterie en ouverture de ventes), on découperait le stock en N sous-compteurs ou on mettrait une file par événement.
- **Preuve** ([DERNIER.md](charge/resultats/DERNIER.md)) : 300 demandes simultanées sur 3 canaux, dont 60 rejouées, 100 places → **exactement 100 vendues** (45/25/30 selon le canal au dernier lancement), 0 doublon, chaque rejeu reçoit la même réservation ; puis 120 confirmations (dont 20 rejouées) → **100 billets**, 100 PNG.

## 3. Si un revendeur ne reçoit pas la réponse

Il renvoie **la même demande avec le même `Idempotency-Key`** : la base retrouve la réservation (unicité `(canal, clé)`, vérifiée sous le verrou) et répond `200 Idempotent-Replayed` avec la même réservation, sans prendre de place. 10 envois simultanés de la même clé donnent 1 réservation. S'il ne renvoie jamais, la place est bloquée 10 min puis **remise en vente** (libération à la demande dans `reserver_place`, et balayage `pg_cron` toutes les 30 s pour l'affichage). Il peut aussi réconcilier par `GET /ventes`. Une clé réutilisée pour un autre événement : `422`.

## 4. Coût en production (50 événements et 5 000 réservations par mois)

| Poste | Hypothèse | €/mois |
|---|---|---|
| Supabase Pro | 25 $/mois, inclut 100 000 MAU, 8 Go de base, 100 Go de fichiers, 250 Go d'egress, crédit compute Micro. Usage estimé : < 2 000 MAU, < 100 Mo de base, 5 000 PNG × 2 Ko = 10 Mo, < 1 Go d'egress | ≈ 23 |
| OpenFaaS | k3s + OpenFaaS sur 1 VM 2 à 4 Go (Scaleway DEV1-S ≈ 6,6 €, au-dessus pour 4 Go) | ≈ 7 à 15 |
| Calcul des fonctions | ≈ 20 000 appels/mois (5 000 billets + ≈ 15 000 appels revendeurs) × 0,2 s × 256 Mo = 1 000 Go-s, soit ≈ 0,02 $ au tarif Lambda | ≈ 0 |
| **Total** | | **≈ 30 à 40 €**, soit ≈ 0,7 € par événement ou 0,007 € par réservation |

- Le coût est **fixe à 99 %** : les fonctions ne coûtent rien à ce volume. Multiplier le trafic par 10 ne change presque rien. Ce qui exploserait d'abord : les messages Realtime (chaque réservation est diffusée à tous les écrans ouverts) et l'egress.
- Le plan Free (0 €) ne convient pas : le projet est mis en pause après une semaine sans activité, et il n'a pas de sauvegardes. Les Edge Functions Supabase (incluses dans Pro) éviteraient la VM, au prix d'encore plus de lock-in.
- La licence OpenFaaS CE limite l'usage commercial en production (à vérifier pour une association). Alternatives : OpenFaaS Standard (payant), faasd, ou Knative.
- Tarifs publics de décembre 2026, à revérifier : [supabase.com/pricing](https://supabase.com/pricing), [scaleway.com/fr/tarifs/virtual-instances](https://www.scaleway.com/fr/tarifs/virtual-instances/).

## 5. Lock-in : ce qui est propre à chaque fournisseur, et comment sortir

| Brique | Propre à… | Pour partir, réécrire… | Effort |
|---|---|---|---|
| Schéma, RLS, fonctions SQL de stock, pg_cron | PostgreSQL standard (`auth.uid()` n'est qu'une lecture du claim `sub`) | Une fonction `auth.uid()` de 3 lignes, si l'on garde PostgREST | Faible |
| Supabase Auth (`auth.users`, JWT) | Supabase | Migrer les comptes (les hachages bcrypt s'exportent) vers Keycloak ou un autre IdP OIDC, puis adapter l'inscription et le trigger `creer_profil` | Moyen |
| supabase-js côté front (PostgREST, Auth, Storage, Realtime) | Supabase | L'écran : appels REST, upload et URL signées S3, abonnement temps réel | Moyen |
| Realtime (`postgres_changes`) | Supabase | Serveur WebSocket + `LISTEN/NOTIFY`, ou rafraîchissement périodique | Moyen |
| Vault + pg_net (webhook) | Supabase | Une table outbox lue par un petit worker (la table `billets` en fait déjà office) | Faible |
| Storage | Faible : le bucket est écrit en **protocole S3** ; seul l'adaptateur `jeton-supabase.js` (jeton de session du compte de service) est propre à Supabase | Changer `S3_ENDPOINT`, remplacer cet adaptateur par des clés limitées par une politique IAM (MinIO, Scaleway, OVHcloud), et faire produire les URL signées par S3 (presign) | Faible |
| Fonctions OpenFaaS | Signature `(event, context)`, `stack.yaml`, `/async-function` | Uniquement les `handler.js` (≈ 60 lignes chacun) : le métier (`src/`) n'importe ni OpenFaaS ni Supabase | Faible |

- **Mesure qui réduit le risque, déjà appliquée** : architecture hexagonale et protocoles standards. Le métier tient dans des fonctions SQL et dans des modules Node testés sans cloud. Les fonctions parlent à Postgres par `pg` et au stockage par S3, jamais par le SDK Supabase. Sortir de Supabase, c'est donc surtout réécrire l'**auth** et le **front**, pas le stock ni les billets.
- **Autre mesure** : Supabase est open source et auto-hébergeable. On peut d'abord changer d'hébergeur sans rien réécrire, puis remplacer brique par brique (strangler pattern). Un `pg_dump` régulier garde données et règles dans un format ouvert.
