# Livrable d'architecte : billetterie serverless

Une page. Le détail, les alternatives écartées et les calculs sont dans les [ADR](docs/ADR.md).

```mermaid
flowchart LR
  W["Navigateur<br/>clé publique + JWT"] -- "Auth, rpc reserver / confirmer / annuler" --> SB
  RA["Revendeurs A et B"] -- "X-Api-Key + Idempotency-Key" --> API
  subgraph SB["Supabase"]
    PG[("PostgreSQL : RLS, reserver_place,<br/>outbox billets, pg_cron, Vault")]
    ST["Storage privé"]
    RT["Realtime"]
  end
  subgraph OF["OpenFaaS"]
    API["api-revendeurs"]
    BIL["billet"]
  end
  API -- "pg, rôle sans table" --> PG
  PG -- "pg_net, HMAC → file NATS" --> BIL
  BIL -- "QR code (S3, compte de service)" --> ST
  BIL -- "statut « pret »" --> PG
  PG -- WAL --> RT -- "places restantes, billets" --> W
  ST -- "URL signée" --> W
```

**Architecture.**
- Les 3 canaux convergent vers une seule fonction SQL de stock : le site par PostgREST (JWT), les revendeurs par `api-revendeurs`, sans aucune clé Supabase.
- Cloisonnement par la base : RLS sur chaque table, droits par colonne, bucket privé lisible par le seul titulaire.
- Billet généré en asynchrone à la confirmation. La table `billets` sert d'outbox, relancée par pg_cron, et le QR est effacé à l'annulation ([ADR-004](docs/ADR.md)).
- Secrets dans le Vault et dans des secrets OpenFaaS chiffrés, jamais dans le front, le dépôt ou les journaux ([ADR-008](docs/ADR.md)).

**Zéro survente, et ce que ça coûte en débit** ([ADR-001 à 003](docs/ADR.md)).
- `SELECT … FOR UPDATE` sur l'événement, puis contrôle d'idempotence, libération des blocages expirés et incrément conditionnel. Une contrainte `CHECK (places_prises ≤ capacite)` reste en dernier rempart.
- Coût : les demandes d'un **même** événement passent une par une. ~2 800 réservations/s mesurées sur un événement, contre ~7 400/s sur 20 ([DEBIT.md](charge/resultats/DEBIT.md)), soit des milliers de fois le besoin. Au-delà, on découperait le stock en sous-compteurs.
- Preuve : 300 demandes simultanées, dont 60 rejouées, pour 100 places donnent **exactement 100 ventes** et 0 doublon ([DERNIER.md](charge/resultats/DERNIER.md)).

**Revendeur sans réponse** ([ADR-002](docs/ADR.md)) : il renvoie la même demande avec le même `Idempotency-Key` et reçoit `200 Idempotent-Replayed` avec la même réservation, sans place en plus. S'il ne renvoie jamais, la place revient en vente après 10 min. Il réconcilie avec `GET /ventes`.

**Coût en production, pour 50 événements et 5 000 réservations par mois** ([ADR-009](docs/ADR.md)).
- **Hypothèses** : < 2 000 utilisateurs actifs, ≈ 20 000 appels de fonctions de 0,2 s sur 256 Mo, ≈ 2 500 e-mails.
- **Licence** : OpenFaaS CE n'autorise l'usage commercial que 60 jours, et Standard coûte 1 250 $/mois. OpenFaaS reste donc l'environnement de développement. En production, les **mêmes images** tournent sur Scaleway Serverless Containers.

| Supabase Pro | Fonctions (franchise mensuelle) | E-mails d'authentification | Domaine, front, TLS | **Facture** | Temps humain |
|---|---|---|---|---|---|
| ≈ 23 € | 0 à 2 € | ≈ 1 € | ≈ 1 € | **≈ 25 à 27 €/mois** (≈ 0,005 € par réservation) | ≈ 2 h/mois, le vrai coût |

La facture est fixe à plus de 90 %. Ce qui grossirait d'abord : les messages Realtime et l'egress.

**Lock-in et sortie de Supabase** ([ADR-010](docs/ADR.md)).
- **Propre à Supabase** : Auth (comptes, JWT), Realtime, Storage (URL signées), Vault et pg_net, supabase-js dans le front.
- **Propre à OpenFaaS** : la signature `(event, context)`, `stack.yaml` et `/async-function`.
- **Pour partir, réécrire** :
  - l'auth : migrer les comptes, dont les hachages bcrypt s'exportent, vers un IdP OIDC ;
  - le front : REST, et temps réel par WebSocket ;
  - le webhook : un worker sur l'outbox ;
  - un adaptateur de stockage ;
  - les deux `handler.js`.
- **Ce qui part tel quel** : le schéma, la RLS et la règle de stock (PostgreSQL standard).
- **Mesure qui réduit le risque, déjà appliquée** : architecture hexagonale sur des protocoles standards (`pg`, S3), le métier n'important ni Supabase ni OpenFaaS. S'y ajoute un `pg_dump` régulier.
