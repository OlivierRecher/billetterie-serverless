# Billetterie d'événements, en serverless

Une association publie des concerts, conférences et ateliers. Les participants réservent une place et reçoivent un billet avec QR code. Le même stock est vendu en même temps par le site et par deux revendeurs partenaires, **sans jamais vendre une place deux fois**.

- **BaaS** : Supabase (Auth, PostgreSQL + RLS, Storage, Realtime, pg_cron, pg_net, Vault).
- **FaaS** : OpenFaaS sur k3d, avec deux fonctions. `billet` génère le QR code, en asynchrone. `api-revendeurs` est l'API des partenaires.
- **Tout en local**, sans compte cloud.

📐 **Livrable d'architecte** : [ARCHITECTURE.md](ARCHITECTURE.md) · décisions détaillées : [docs/ADR.md](docs/ADR.md) · preuve de charge : [charge/resultats/DERNIER.md](charge/resultats/DERNIER.md)

## Fonctionnalités

| Qui | Quoi | Où c'est garanti |
|---|---|---|
| Tous | Inscription avec choix du rôle (définitif), connexion, déconnexion | Supabase Auth + trigger `interne.creer_profil` |
| Tous | Événements à venir et places restantes **en direct** | Realtime sur `evenements` |
| Organisateur | Créer et modifier **ses** événements (titre, date, lieu, capacité) | RLS + droits par colonne |
| Organisateur | Réservations de **ses** événements, décompte **par canal** | RLS + vue `ventes_par_canal` (security_invoker) |
| Participant | Réserver (une place par événement), confirmer sous 10 min, annuler | `public.reserver` → `interne.reserver_place` |
| Participant | Mes billets : statut (en génération, prêt) et QR code | Fonction `billet`, bucket privé, URL signée |
| Revendeur | Réserver, confirmer, annuler, lister **ses** ventes, par API | Fonction `api-revendeurs` + rôle Postgres `fn_revendeurs` |

## Prérequis

- Docker Desktop (8 Go de RAM conseillés), [Supabase CLI](https://supabase.com/docs/guides/local-development), Node.js 22 ou plus.
- Un cluster k3d nommé `openfaas` avec OpenFaaS CE (namespaces `openfaas` et `openfaas-fn`), `kubectl` et `faas-cli`.
- Ports libres : 54321 à 54324 (Supabase), 8080 (gateway), 5050 (registre d'images local), 5173 (front).

## Lancer

```bash
npm install                                               # outils de test et scripts (supabase-js, pg)
supabase start                                            # base + migrations (supabase/migrations)
npm run chiffrer-secrets-k8s                              # une fois : secrets du cluster chiffrés au repos (redémarre k3d)
kubectl port-forward -n openfaas svc/gateway 8080:8080    # APRÈS l'étape précédente, dans un terminal dédié, à laisser ouvert
npm run installer                                         # secrets : base, Vault, OpenFaaS, web/config.js
npm run deployer                                          # build + tests unitaires + registre local + deploy
npm run demo                                              # facultatif : comptes et données de démonstration
npm run front                                             # http://127.0.0.1:5173
```

Comptes de démo : `orga@demo.local`, `alice@demo.local`, `bob@demo.local`, mot de passe `billetterie-tp-2026`.

> L'ordre compte : `chiffrer-secrets-k8s` redémarre le cluster k3d, ce qui coupe tout port-forward déjà ouvert. Il ne fait plus rien lors des lancements suivants.
>
> Si un autre projet Supabase local tourne déjà, arrête-le d'abord (`supabase stop` dans son dossier), car les ports sont les mêmes.

**Recréer la base de zéro** : `supabase db reset && npm run installer`. Les migrations recréent les tables, les règles, le bucket et les tâches pg_cron. L'installeur repose les secrets, qui ne sont pas dans Git.

**Côté revendeur** (le simulateur n'a que l'URL de l'API et sa clé) :

```bash
npm run revendeur -- a evenements
npm run revendeur -- a reserver <evenement_id> --perdre-reponse   # réponse perdue → renvoi → même réservation
npm run revendeur -- a confirmer <reservation_id>
npm run revendeur -- b ventes                                     # B ne voit que ses ventes
npm run revendeur -- b vendre <evenement_id> 20                   # 20 ventes à la suite
```

## Vérifier le cloisonnement des données

Le cloisonnement est fait **par la base**. Le front ne cache que des boutons : chaque requête part avec le JWT de l'utilisateur, et PostgreSQL filtre ou refuse.

**1. Automatiquement (40 vérifications)** : `npm run test:cloisonnement`. Le script crée deux organisateurs et deux participants, puis vérifie notamment :
- l'inscription sans rôle ou avec un rôle inventé est refusée ; un participant ne peut pas changer de rôle, ni dans `profils`, ni en réécrivant ses `user_metadata` ;
- un participant ne crée pas d'événement ; un organisateur ne modifie pas l'événement d'un autre, ne fixe ni `organisateur_id` ni `places_prises` ;
- Bob ne voit ni la réservation, ni le billet, ni le profil d'Alice ; l'organisateur B ne voit rien des événements de A ;
- personne n'insère ni ne modifie une réservation sans passer par les fonctions ; les fonctions internes ne sont pas exposées par l'API ;
- un visiteur non connecté ne voit rien ;
- le revendeur B ne voit pas les ventes de A et ne peut pas les confirmer ; une clé d'API absente ou fausse reçoit `401`.

**2. Dans le front** : ouvrir deux navigateurs (ou une fenêtre privée), un avec `alice@demo.local` et un avec `bob@demo.local`. Chacun ne voit que ses billets. `orga@demo.local` voit les réservations de ses événements par canal, avec l'e-mail des participants.

**3. À la main dans le SQL Editor du Studio** (http://127.0.0.1:54323), en se faisant passer pour un utilisateur :

```sql
begin;
select set_config('request.jwt.claims', json_build_object('sub', id, 'role', 'authenticated')::text, true)
from auth.users where email = 'bob@demo.local';
set local role authenticated;           -- à partir d'ici, la RLS s'applique comme pour Bob
select * from reservations;             -- uniquement celles de Bob
select * from billets;                  -- uniquement les siens
update profils set role = 'organisateur';  -- ERROR: permission denied
rollback;
```

**4. Le QR code d'un autre** : `createSignedUrl` sur le chemin du billet d'Alice, appelé avec la session de Bob, est refusé (testé dans `npm run test:billets`).

## Tests

| Commande | Ce qui est vérifié | Résultat |
|---|---|---|
| `npm run test:unitaires` | Métier des fonctions, **sans cloud** (doublures des ports) ; ils tournent aussi pendant le build | 26/26 |
| `npm run test:cloisonnement` | Rôles, RLS, droits par colonne, stockage, revendeurs | 40/40 |
| `npm run test:stock` | Jauge, une place par participant, rejeu revendeur (y compris 10 envois simultanés), remise en vente (à la demande et par pg_cron), annulation, suppression d'un compte, invariant global | 26/26 |
| `npm run test:billets` | Temps réel, génération asynchrone, accès au QR, doublons de déclenchement, signature HMAC, QR supprimé à l'annulation, relance après panne de la gateway | 23/23 |
| `npm run test:securite` | Secrets absents du dépôt, du front, des journaux et des variables d'environnement ; chiffrement au repos ; droits des rôles `fn_*` et du compte de service de stockage | 26/26 |
| `npm run charge` | **300 demandes simultanées sur 3 canaux, dont 60 rejouées, 100 places** | [DERNIER.md](charge/resultats/DERNIER.md) |
| `npm run debit` | Coût en débit du verrou par événement | [DEBIT.md](charge/resultats/DEBIT.md) |

Dernier test de charge : **exactement 100 places vendues** (la répartition par canal varie d'un lancement à l'autre), 0 doublon, chaque rejeu a reçu la même réservation que l'original, 0 erreur technique. Ensuite, 120 confirmations (dont 20 rejouées) ont produit **100 billets et 100 PNG**. Les résultats bruts sont versionnés dans `charge/resultats/*.json`.

## Organisation du dépôt

```
supabase/migrations/     le modèle de données : c'est lui qui porte les règles
  …090000_roles_et_profils.sql       rôle choisi à l'inscription puis figé
  …090100_evenements.sql             jauge, droits par colonne, Realtime
  …090200_reservations_et_billets.sql   tables, RLS, vue par canal
  …090300_stock_partage.sql          reserver / confirmer / annuler / remettre en vente
  …090400_generation_billets.sql     bucket privé, webhook signé (pg_net + Vault), outbox, rôle fn_billet
  …090500_api_revendeurs.sql         clés d'API (empreintes), schéma revendeurs, rôle fn_revendeurs
  …090600_planification.sql          pg_cron
  …110000_compte_service_billets.sql compte de service de stockage, limité au bucket « billets »
  …120000_suppression_et_annulation.sql   places rendues si un compte est supprimé, QR effacé à l'annulation
fonctions/               OpenFaaS : stack.yaml + une fonction par dossier
  billet/                handler.js (adaptateur) · src/ (métier + adaptateurs pg, S3, jeton, QR) · test/
  api-revendeurs/        handler.js (adaptateur) · src/ (API HTTP + adaptateur pg) · test/
web/                     front statique (supabase-js), config.js généré
revendeurs/              simulateur de revendeur partenaire
charge/                  test de charge, mesure de débit, résultats
tests/                   tests d'intégration (cloisonnement, stock, billets, sécurité)
scripts/                 installer.sh (+ installer-base.mjs), deployer.sh, chiffrer-secrets-k8s.sh, demo.mjs, front.mjs, local.mjs
docs/ADR.md              décisions d'architecture
```

## Secrets : aucun dans le front, dans Git ni dans les journaux

| Secret | Où il vit | Qui le lit |
|---|---|---|
| Clé HMAC du webhook, URL de la gateway | Vault Supabase + secret OpenFaaS `billetterie-webhook` | trigger SQL, fonction `billet` |
| Mots de passe des rôles `fn_billet`, `fn_revendeurs` | secrets OpenFaaS `billetterie-db-*` ; la base ne reçoit qu'une **empreinte SCRAM** | les fonctions |
| Compte de service de stockage (limité au bucket `billets`) | secret OpenFaaS `billetterie-stockage` | fonction `billet` |
| Clés d'API des revendeurs | `.secrets/billetterie.env` (chmod 600) ; la base n'a que leur **empreinte SHA-256** | les revendeurs |

- Tout est généré par `npm run installer` et transmis par stdin, jamais en argument de commande. Côté base, les valeurs partent en empreinte SCRAM ou en paramètre lié : aucune n'apparaît dans les journaux Postgres.
- Les secrets OpenFaaS sont montés en fichiers (`/var/openfaas/secrets`), jamais en variables d'environnement, et chiffrés au repos dans k3s (`npm run chiffrer-secrets-k8s`).
- Le front ne reçoit que l'URL de l'API et la clé *publishable*, publique par conception : c'est la RLS qui protège les données. Aucune fonction n'utilise la clé `service_role` ni les clés S3 du projet.
- **Renouveler** : `npm run renouveler-secrets -- tout` (ou `mots-de-passe`, `webhook`, `cles-api`, `compte-billets`). L'installeur ferme les sessions ouvertes avec les anciens mots de passe et redémarre les fonctions.
- **Vérifier** : `npm run test:securite`. Le détail est dans [ADR-008](docs/ADR.md).

## Dépannage

- **`Gateway injoignable`** : le `kubectl port-forward` (8080) s'est arrêté (par exemple après `chiffrer-secrets-k8s` ou un redémarrage de k3d) ; relance-le. Les billets confirmés entre-temps restent « en génération », puis pg_cron les relance automatiquement.
- **`only allows public images`** : OpenFaaS CE n'accepte que des images lisibles anonymement. `npm run deployer` passe par le registre local `billetterie-registre` (voir ADR-007).
- **Pas de mise à jour en direct juste après `supabase start`** : Realtime met quelques secondes à ouvrir son flux de réplication.
- **Billets lents à générer** : le queue-worker OpenFaaS CE traite un message à la fois et il est partagé avec les autres fonctions du cluster. Un ancien arriéré de messages passe d'abord. `kubectl -n openfaas scale deploy/queue-worker --replicas=5` parallélise.
- **`429` ou « rate limit » à la connexion** : Auth garde sa limite par défaut, 30 connexions ou inscriptions par 5 minutes et par IP. La suite de tests en fait une vingtaine : attends 5 minutes avant de la relancer. Le test de charge signe localement les jetons de ses 80 participants avec le secret JWT local, sans passer par la connexion.
- **Journal des fonctions** : `kubectl -n openfaas-fn logs deploy/billet -f`. Requêtes webhook envoyées par la base : `select * from net._http_response order by id desc`.
