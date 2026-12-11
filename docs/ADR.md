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
- **Annulation.** Annuler passe le billet à `annule`. Si son fichier existe, la base envoie un message signé `billet.a_supprimer`, et la fonction efface le PNG : les URL signées déjà distribuées cessent de fonctionner. La même outbox relance la suppression tant qu'elle n'est pas faite (`fichier_supprime_le`). La fonction refuse d'effacer le fichier d'un billet qui n'est pas annulé. La validité d'un billet se lit en base (`statut = 'pret'`) : le QR code n'en est qu'une copie.

**Idempotence, en trois couches.** `UNIQUE (reservation_id)` : un seul billet par réservation. Chemin déterministe : un doublon réécrit le même fichier, octet pour octet. Transition conditionnelle : un doublon répond `deja_pret`. Testé : 5 déclenchements en plus donnent 1 billet et 1 fichier ; une panne simulée de la gateway se termine par un billet prêt après relance.

**Conséquences.** Si le port-forward de la gateway tombe en local, les billets attendent puis se génèrent dès son retour. Aucun billet ne se perd.

---

## ADR-005 : les revendeurs passent par une fonction, avec un rôle Postgres dédié

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Contexte.** Les revendeurs passent par une API qui les identifie, jamais directement par la base, et chacun ne voit que ses ventes.

**Décision.** La fonction OpenFaaS `api-revendeurs` authentifie par `X-Api-Key`. Elle n'envoie à la base que **l'empreinte SHA-256** de la clé (les empreintes sont dans `interne.cles_api`, les clés sont générées par l'installeur). Elle se connecte avec le rôle `fn_revendeurs`, qui n'a **aucun droit sur les tables** : il ne peut qu'exécuter les 5 fonctions du schéma `revendeurs`. Chacune retrouve le canal à partir de l'empreinte et filtre elle-même. **C'est la base, et non la fonction, qui décide qui voit quoi.** La fonction `billet` suit le même principe avec le rôle `fn_billet` (3 fonctions), et écrit les fichiers en protocole S3 avec un compte de service limité au bucket `billets` (voir ADR-008).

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

---

## ADR-009 : hébergement de production, coût et licence OpenFaaS

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Contexte.** Il faut chiffrer la production pour 50 événements et 5 000 réservations par mois. Or la licence d'OpenFaaS CE n'autorise l'usage commercial que **60 jours par organisation**, et OpenFaaS Standard coûte **1 250 $/mois par cluster** (engagement de 12 mois). Une association qui vend des billets a une activité commerciale : rester sur CE en production n'est pas défendable.

**Décision.**
- **Développement** (ce dépôt) : OpenFaaS CE sur k3d, comme le demande le TP.
- **Production** : Supabase Pro pour le BaaS. Les **mêmes images de conteneur** que les fonctions OpenFaaS tournent sur **Scaleway Serverless Containers** : paiement à l'usage, hébergement en France, aucune licence.
- **Ce qui change** : l'URL de la fonction `billet`, rangée dans le Vault (pg_net l'appelle directement, sans file : l'outbox `billets` assure déjà les nouveaux essais) ; et la lecture des secrets dans les deux `handler.js` (variables secrètes Scaleway au lieu de fichiers `/var/openfaas/secrets`). Le métier (`src/`) ne change pas.

**Coût mensuel.** Hypothèses : 5 000 réservations ; ≈ 20 000 appels de fonctions (5 000 billets, ≈ 15 000 appels des revendeurs) de 0,2 s sur 256 Mo ; ≈ 2 500 e-mails d'authentification (inscriptions, réinitialisations).

| Poste | Calcul | €/mois |
|---|---|---|
| Supabase Pro | 25 $. Usage très sous les quotas : < 2 000 MAU sur 100 000, < 100 Mo de base sur 8 Go, 10 Mo de PNG, < 1 Go d'egress sur 250 Go | ≈ 23 |
| Fonctions (Serverless Containers) | ≈ 1 000 Go-s, sous la franchise de 400 000 Go-s et 200 000 vCPU-s par mois. Garder une instance de l'API revendeurs toujours chaude (256 Mo, 0,14 vCPU, hypothèse) coûterait ≈ 2 € | 0 à 2 |
| E-mails d'authentification | Le SMTP intégré à Supabase n'est pas fait pour la production. Scaleway TEM : 300 offerts, puis 0,25 € les 1 000 | ≈ 1 |
| Domaine, front statique, TLS | Domaine ≈ 12 €/an. Front de quelques Ko sur du stockage objet avec certificat gratuit | ≈ 1 |
| **Facture** | | **≈ 25 à 27 €**, soit ≈ 0,5 € par événement et ≈ 0,005 € par réservation |
| Temps humain | ≈ 2 h/mois : mises à jour des dépendances, surveillance, support | Le vrai coût : ≈ 100 € si l'heure est valorisée à 50 € |

**Alternatives écartées.**
- *OpenFaaS CE en production* : hors licence au-delà de 60 jours.
- *OpenFaaS Standard* : 1 250 $/mois, soit environ 50 fois le reste de la facture.
- *k3s ou Knative sur une VM* : 7 à 15 €/mois, plus plusieurs heures d'exploitation par mois (mises à jour, certificats, sauvegardes).
- *Supabase Edge Functions* : incluses dans Pro, mais tournent sous Deno. Il faudrait réécrire les adaptateurs, et le lock-in augmenterait.

**Conséquences.**
- La facture est fixe à plus de 90 % : multiplier le trafic par 10 ne la change presque pas.
- Ce qui grossirait d'abord : les messages Realtime (chaque réservation est diffusée à tous les écrans ouverts) et l'egress. Le plafond de dépense de Supabase Pro reste activé.
- Le poste dominant est le temps humain : c'est ce qui justifie des services managés plutôt qu'un cluster à opérer.
- Tarifs publics de décembre 2026, à revérifier :
  - [supabase.com/pricing](https://supabase.com/pricing)
  - [openfaas.com/pricing](https://openfaas.com/pricing/)
  - [scaleway.com/fr/tarifs/serverless](https://www.scaleway.com/fr/tarifs/serverless/)
  - [scaleway.com/fr/transactional-email-tem](https://www.scaleway.com/fr/transactional-email-tem/)

---

## ADR-010 : réversibilité, dépendances et sortie de Supabase

- **Participants** : Olivier Recher, Claude
- **Date** : 11 décembre 2026
- **Statut** : acceptée

**Contexte.** Le cours rappelle que quitter un BaaS impose une réécriture massive, bien plus lourde que quitter un FaaS.

**Décision.** Accepter le lock-in là où il fait gagner le plus de temps : l'authentification, le temps réel et le SDK du front. Le contenir partout ailleurs :
- tout le métier (stock, droits, outbox) est en SQL standard ;
- les fonctions sont hexagonales et ne parlent que `pg` et S3 ;
- une seule pièce est propre à Supabase dans les fonctions : l'adaptateur `jeton-supabase.js`.

| Brique | Propre à… | Pour partir, réécrire… | Effort |
|---|---|---|---|
| Schéma, RLS, fonctions SQL de stock, pg_cron | PostgreSQL standard (`auth.uid()` ne fait que lire le claim `sub`) | Une fonction `auth.uid()` de 3 lignes, si l'on garde PostgREST | Faible |
| Auth (`auth.users`, JWT) | Supabase | Migrer les comptes (les hachages bcrypt s'exportent) vers Keycloak ou un autre IdP OIDC, puis adapter l'inscription et le trigger `creer_profil` | Moyen |
| supabase-js dans le front | Supabase | Les appels de l'écran : REST, URL signées S3, abonnement temps réel | Moyen |
| Realtime (`postgres_changes`) | Supabase | Un serveur WebSocket avec `LISTEN/NOTIFY`, ou un rafraîchissement périodique | Moyen |
| Vault + pg_net (webhook) | Supabase | Un petit worker qui lit l'outbox `billets` | Faible |
| Storage | Protocole S3, sauf `jeton-supabase.js` | `S3_ENDPOINT`, et des clés limitées par une politique IAM (MinIO, Scaleway, OVHcloud) | Faible |
| Fonctions OpenFaaS | Signature `(event, context)`, `stack.yaml`, `/async-function` | Les deux `handler.js` (≈ 60 lignes chacun) | Faible |

**Plan de sortie.**
1. Exporter régulièrement : un `pg_dump` garde données et règles dans un format ouvert.
2. Changer d'hébergeur sans réécrire : Supabase est open source et auto-hébergeable.
3. Remplacer ensuite brique par brique (strangler pattern), en commençant par le stockage et le webhook (effort faible), puis l'auth et le front.
