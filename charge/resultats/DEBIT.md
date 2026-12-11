# Coût du verrou par événement (2026-12-11T10:00:36.163Z)

Appel direct de `interne.reserver_place` (sans HTTP), 5 s par scénario, Postgres local (Supabase CLI, Docker Desktop). Commande : `npm run debit`.

| Scénario | Connexions | Événements | Réservations/s | p50 | p95 |
|---|---|---|---|---|---|
| A_seul | 1 | 1 | **2362** | 0.4 ms | 0.6 ms |
| B_meme_evenement | 20 | 1 | **2803** | 4.8 ms | 21.5 ms |
| C_evenements_differents | 20 | 20 | **7359** | 2.1 ms | 5 ms |
