# Décisions d'architecture (ADR)

Une décision par section. Chacune commence par un en-tête (participants, date, statut), puis donne le contexte, la décision, les alternatives écartées et les conséquences.

Statuts possibles : proposée, acceptée, remplacée (avec un lien vers l'ADR qui la remplace), abandonnée.

---

## ADR-001 : le stock vit dans PostgreSQL, sous un verrou par événement

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Contexte.** Trois canaux vendent le même stock en même temps. Exigence : zéro survente.

**Décision.** Une seule fonction SQL, `interne.reserver_place`, appelée par les trois canaux. Elle prend `SELECT … FOR UPDATE` sur la ligne de l'événement, puis fait un incrément conditionnel de `places_prises`. Une contrainte `CHECK (places_prises BETWEEN 0 AND capacite)` reste en dernier rempart. L'ordre de verrouillage est toujours le même (événement, puis réservations), donc aucun interblocage n'est possible.

**Alternatives écartées.**
- *Compter les réservations à chaque demande, sans verrou* : deux transactions lisent « 99 » en même temps et vendent la 100e deux fois.
- *Isolation SERIALIZABLE* : correcte, mais les conflits remontent en erreurs 40001 que chaque canal devrait réessayer.
- *Compteur Redis (DECR)* : rapide, mais une deuxième source de vérité à réconcilier avec la base, et une brique de plus.
- *File par événement* : un débit énorme, mais l'acheteur n'a pas de réponse synchrone. C'est disproportionné pour 5 000 réservations par mois.

**Conséquences.** Les demandes d'un même événement sont sérialisées : environ 2 800/s mesurées sur un événement, contre 7 400/s sur 20 ([DEBIT.md](../charge/resultats/DEBIT.md)). Les événements différents ne se bloquent pas entre eux. La règle est écrite une seule fois, testée une seule fois, et portable sur tout PostgreSQL.

---

## ADR-002 : idempotence par (canal, clé)

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Contexte.** Un revendeur qui n'a pas reçu la réponse renvoie sa demande, et un participant peut double-cliquer.

**Décision.** Toute réservation porte une clé d'idempotence, avec une contrainte `UNIQUE (canal_id, cle_idempotence)`. Les revendeurs envoient l'en-tête `Idempotency-Key`, qui est obligatoire. Le front génère un `crypto.randomUUID()` par tentative et le réutilise si le réseau échoue. Côté site, la clé est préfixée par l'identifiant du participant : un autre utilisateur ne peut pas récupérer la réservation de quelqu'un d'autre en devinant sa clé. La recherche de la clé se fait **après** le verrou de l'événement, donc deux envois simultanés de la même demande sont vus l'un après l'autre. Un rejeu reçoit `200` avec `Idempotent-Replayed: true` et la même réservation. Une clé réutilisée pour un autre événement reçoit `422`.

**Conséquences.** « Au moins une fois » côté réseau devient « exactement une fois » côté stock. Une règle métier en plus : une seule place active par participant et par événement (index unique partiel).

---

## ADR-003 : blocage de 10 minutes, libéré à la demande puis par pg_cron

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Décision.** Réserver bloque la place pour 10 minutes (`en_attente`, `expire_le`). Confirmer la rend définitive. Les blocages expirés sont libérés :
1. **à la demande** : `reserver_place` libère ceux de l'événement avant de compter. La justesse ne dépend donc d'aucun planificateur ;
2. **périodiquement** : `pg_cron` toutes les 30 s, pour que l'écran affiche la place libérée sans attendre la prochaine demande.

Confirmer après le délai renvoie `410 reservation_expiree`.

**Alternatives écartées.** Une fonction OpenFaaS planifiée (cron-connector) : une brique, un secret et un appel réseau de plus pour un simple `UPDATE`. pg_cron est une extension PostgreSQL disponible chez la plupart des hébergeurs.

---

## ADR-004 : le billet naît à la confirmation, et la table billets sert d'outbox

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Contexte.** « À chaque réservation, une fonction OpenFaaS génère un billet, de façon asynchrone. Un même déclenchement reçu deux fois ne crée pas deux billets. »

**Décision.**
- Le billet est commandé quand la réservation est **confirmée** : un QR code valide pour une place qui peut encore être remise en vente n'aurait pas de sens. La confirmation insère `billets(en_generation)` dans la même transaction.
- Un trigger appelle `pg_net`, qui envoie la requête **après le commit** (un rollback l'annule) vers `/async-function/billet`. La requête est signée HMAC-SHA256 sur `horodatage.corps`. Le secret et l'URL sont dans le **Vault** Supabase, jamais dans le code.
- La fonction vérifie la signature en temps constant et refuse les messages de plus de 5 minutes. Elle valide le message, dessine le QR, le dépose à un **chemin déterministe** (`<titulaire>/<billet>.png`), puis passe le billet à `pret` seulement s'il était `en_generation`.
- La file OpenFaaS CE ne réessaie pas. La table `billets` sert donc d'**outbox** : `pg_cron` relance les billets restés `en_generation`, avec un backoff de 20 s, 40 s, 80 s… et les passe à `echec` après 8 essais (rejeu manuel : `interne.rejouer_billet`).

**Idempotence, en trois couches.** `UNIQUE (reservation_id)` : un seul billet par réservation. Chemin déterministe : un doublon réécrit le même fichier, octet pour octet. Transition conditionnelle : un doublon répond `deja_pret`. Testé : 5 déclenchements en plus donnent 1 billet et 1 fichier ; une panne simulée de la gateway se termine par un billet prêt après relance.

**Conséquences.** Si le port-forward de la gateway tombe en local, les billets attendent puis se génèrent dès son retour. Aucun billet ne se perd.

---

## ADR-005 : les revendeurs passent par une fonction, avec un rôle Postgres dédié

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Contexte.** Les revendeurs passent par une API qui les identifie, jamais directement par la base, et chacun ne voit que ses ventes.

**Décision.** La fonction OpenFaaS `api-revendeurs` authentifie par `X-Api-Key`. Elle n'envoie à la base que **l'empreinte SHA-256** de la clé (les empreintes sont dans `interne.cles_api`, les clés sont générées par l'installeur). Elle se connecte avec le rôle `fn_revendeurs`, qui n'a **aucun droit sur les tables** : il ne peut qu'exécuter les 5 fonctions du schéma `revendeurs`. Chacune retrouve le canal à partir de l'empreinte et filtre elle-même. **C'est la base, et non la fonction, qui décide qui voit quoi.** La fonction `billet` suit le même principe avec le rôle `fn_billet` (2 fonctions), et écrit les fichiers en protocole S3 avec un compte de service limité au bucket `billets` (voir ADR-008).

**Alternatives écartées.**
- *Clé `service_role` dans les fonctions* : elle contourne toute la RLS ; une fonction compromise ouvrirait toute la base.
- *Fabriquer des JWT par revendeur* : il faudrait le secret de signature des JWT, encore plus puissant.
- *Donner une clé Supabase aux revendeurs* : interdit par l'énoncé.

**Conséquences.** Le pool de connexions est borné : 10 connexions × 5 réplicas au plus. En production, il passerait par le pooler (Supavisor) en mode transaction. Les fonctions n'importent pas le SDK Supabase, ce qui fait moins de lock-in (voir ARCHITECTURE.md §5).

---

## ADR-006 : le rôle applicatif est figé dans une table, pas dans le JWT

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Décision.** Le rôle est choisi à l'inscription (`options.data.role`, dans user_metadata). Le trigger `interne.creer_profil` le **copie** dans `public.profils` et refuse toute valeur autre que `organisateur` ou `participant`. Personne n'a de droit d'écriture sur `profils`. Les politiques lisent le rôle avec `public.mon_role()` (security definer, sans récursion de RLS).

**Pourquoi.** user_metadata est modifiable par l'utilisateur lui-même : il ne doit jamais servir à une décision d'accès, et le test le prouve (un participant qui écrit `role=organisateur` dans ses métadonnées reste participant). Écrire dans app_metadata depuis un trigger est fragile, car Auth réécrit cette colonne pendant l'inscription. Une table ordinaire est portable hors de Supabase.

---

## ADR-007 : OpenFaaS CE et registre d'images local

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Contexte.** OpenFaaS CE refuse les images qu'il ne peut pas lire anonymement (« only allows public images ») et impose `imagePullPolicy: Always`. L'énoncé impose aussi « sans compte cloud ».

**Décision.** Un registre local (`registry:2`, port 5050), que les pods joignent par l'IP privée de l'hôte. L'adresse est privée, donc le contrôle d'OpenFaaS l'interroge en HTTP. Le containerd de k3d est configuré pour ce registre HTTP (`certs.d`, et `registries.yaml` pour survivre à un redémarrage). Le tag de l'image est l'empreinte du code. Tout est automatisé dans `scripts/deployer.sh`.

---

## ADR-008 : gestion des secrets

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Contexte.** Le cours recommande de garder les secrets « dans un coffre ou un secret de la plateforme, jamais dans le code ni le dépôt », de réserver la clé `service_role` au serveur, et de donner à chaque fonction un rôle limité à ce qu'elle touche. Un audit du projet a trouvé quatre écarts :
- les mots de passe des rôles `fn_*` apparaissaient en clair dans les journaux Postgres, car la base journalise les commandes de structure (`log_statement = ddl`) ;
- les clés S3 du projet, données à la fonction `billet`, ouvraient tout le stockage ;
- les secrets Kubernetes n'étaient pas chiffrés au repos ;
- aucune procédure ne permettait de renouveler les secrets.

**Décision.**

| Secret | Coffre | Lu par |
|---|---|---|
| Clé HMAC du webhook, URL de la gateway | Vault Supabase + secret OpenFaaS | trigger SQL, fonction `billet` |
| Mots de passe des rôles `fn_billet`, `fn_revendeurs` | secrets OpenFaaS ; la base ne reçoit qu'une **empreinte SCRAM-SHA-256** | les fonctions |
| Mot de passe du compte de service de stockage | secret OpenFaaS `billetterie-stockage` | fonction `billet` |
| Clés d'API des revendeurs | remises aux partenaires ; la base n'a que leur **empreinte SHA-256** | les revendeurs |

- **Aucun secret dans un journal.** La base reçoit une empreinte SCRAM calculée par l'installeur, jamais un mot de passe (comme `\password` de psql). Les autres valeurs passent en paramètres liés, que Postgres ne journalise pas, même en cas d'erreur. Les valeurs vont à `kubectl` par stdin, jamais en argument.
- **Stockage limité.** La fonction `billet` s'authentifie en S3 avec le JWT d'un compte de service (« jeton de session »). Le compte est marqué dans `app_metadata`, que seul le serveur peut écrire, et autorisé par une liste tenue par l'installeur. Les règles de `storage.objects` ne lui ouvrent que l'écriture de PNG au format de chemin attendu dans `billets`. Il n'a ni profil ni rôle applicatif.
- **Chiffrement au repos.** Les secrets k3s sont chiffrés en AES-CBC (`scripts/chiffrer-secrets-k8s.sh`).
- **Renouvellement.** `npm run renouveler-secrets -- <mots-de-passe|webhook|cles-api|compte-billets|tout>` régénère les valeurs, ferme les sessions Postgres ouvertes avec l'ancien mot de passe et redémarre les fonctions. Les déclenchements de billets signés avec l'ancienne clé HMAC sont refusés (`401`), puis renvoyés et re-signés par pg_cron. Aucun billet ne se perd.
- **Vérification.** `npm run test:securite` cherche les valeurs réelles des secrets dans les fichiers versionnables, le front, les journaux (Postgres, fonctions, gateway, queue-worker), les variables d'environnement des pods et la base de k3s, et contrôle les droits des rôles et du compte de service.

**Incident traité.** Les mots de passe journalisés ont tous été renouvelés le 11 décembre 2026. Les anciens journaux ont été effacés en recréant les conteneurs Supabase.

**Limites connues.**
- *pg_net.* Supabase accorde à PUBLIC l'usage du schéma `net` et l'écriture dans sa file de requêtes. Les rôles `fn_*` pourraient donc faire émettre des requêtes HTTP par la base. Seul `supabase_admin` peut retirer ces droits.
- *TLS.* Les connexions des fonctions à Postgres ne l'exigent pas en local ; c'est obligatoire en production (`sslmode=verify-full`).
- *Jetons déjà émis.* Renouveler le mot de passe du compte de service ne révoque pas les JWT en cours : ils restent valables au plus 1 h.
