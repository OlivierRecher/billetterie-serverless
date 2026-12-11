# Dernier test de charge (2026-12-11T11:01:04.335Z)

Événement de **100 places**. **300 demandes simultanées** (100 par canal, dont 20 rejouées par canal), soit 240 demandes distinctes pour 100 places.
Durée : 895 ms. Détail brut : `2026-12-11T11-00-58.json`. Commande : `npm run charge`.

| Canal | Demandes | dont rejouées | Places obtenues | Réponses « nouvelle place » | Rejeux reconnus | Refus « complet » | Autres erreurs | p50 | p95 |
|---|---|---|---|---|---|---|---|---|---|
| site | 100 | 20 | **45** | 45 | 17 | 38 | 0 | 502 ms | 620 ms |
| revendeur-a | 100 | 20 | **25** | 25 | 6 | 69 | 0 | 676 ms | 861 ms |
| revendeur-b | 100 | 20 | **30** | 30 | 7 | 63 | 0 | 641 ms | 868 ms |
| **Total** | 300 | 60 | **100** | | | | | | |

Billets : 120 confirmations envoyées (dont rejouées), **100 billets créés**, 100 prêts, 100 fichiers PNG, dernier billet prêt après 3.2 s.

## Contrôles

- ✅ Exactement 100 places vendues (en base)
- ✅ Compteur de l'événement cohérent
- ✅ Aucun doublon (canal, clé) en base
- ✅ Aucun participant avec deux places
- ✅ Chaque rejeu a reçu la même réservation que l'original
- ✅ 100 réservations distinctes annoncées aux clients
- ✅ Aucune erreur technique (5xx, autre que « complet »)
- ✅ Toutes les confirmations acceptées (rejeux compris)
- ✅ 100 billets, un par place, malgré les confirmations rejouées
- ✅ 100 billets prêts et 100 fichiers PNG
