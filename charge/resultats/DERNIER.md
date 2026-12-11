# Dernier test de charge (2026-12-11T13:36:36.337Z)

Événement de **100 places**. **300 demandes simultanées** (100 par canal, dont 20 rejouées par canal), soit 240 demandes distinctes pour 100 places.
Durée : 698 ms. Détail brut : `2026-12-11T13-36-32.json`. Commande : `npm run charge`.

| Canal | Demandes | dont rejouées | Places obtenues | Réponses « nouvelle place » | Rejeux reconnus | Refus « complet » | Autres erreurs | p50 | p95 |
|---|---|---|---|---|---|---|---|---|---|
| site | 100 | 20 | **41** | 41 | 12 | 47 | 0 | 297 ms | 386 ms |
| revendeur-a | 100 | 20 | **28** | 28 | 7 | 65 | 0 | 422 ms | 651 ms |
| revendeur-b | 100 | 20 | **31** | 31 | 9 | 60 | 0 | 416 ms | 678 ms |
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
