'use strict'
// API des revendeurs, indépendante d'OpenFaaS : (requête) → { statut, entetes, corps }.
//
//   GET    /evenements                         événements à venir et places restantes
//   POST   /reservations        {evenement_id} bloque une place 10 min (en-tête Idempotency-Key obligatoire)
//   POST   /reservations/:id/confirmation      confirme la vente → billet généré en asynchrone
//   DELETE /reservations/:id                   annule, la place revient dans le stock
//   GET    /ventes[?evenement_id=]             SES ventes, et seulement les siennes
//
// Authentification : en-tête X-Api-Key. La fonction n'envoie à la base que l'empreinte
// SHA-256 de la clé ; c'est la base qui en déduit le canal et filtre les données.
const crypto = require('crypto')

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CLE_IDEMPOTENCE = /^[\w.:-]{8,100}$/

const empreinte = (cle) => crypto.createHash('sha256').update(cle).digest('hex')
const reponse = (statut, corps, entetes = {}) => ({ statut, corps, entetes })
const refus = (statut, erreur, detail) => reponse(statut, detail ? { erreur, detail } : { erreur })

function lireCorps (corps) {
  if (corps && typeof corps === 'object' && !Buffer.isBuffer(corps)) return corps
  const texte = Buffer.isBuffer(corps) ? corps.toString('utf8') : String(corps || '')
  try { return JSON.parse(texte || '{}') } catch { return null }
}

function creerApi ({ stock }) {
  const routes = [
    {
      methode: 'GET',
      motif: /^\/evenements\/?$/,
      action: async ({ cle }) => reponse(200, { evenements: await stock.evenements(cle) })
    },
    {
      methode: 'POST',
      motif: /^\/reservations\/?$/,
      action: async ({ cle, entetes, corps }) => {
        const idempotence = entetes['idempotency-key']
        if (!idempotence || !CLE_IDEMPOTENCE.test(idempotence)) {
          return refus(400, 'idempotency_key_obligatoire', 'en-tête Idempotency-Key : 8 à 100 caractères [A-Za-z0-9_.:-], identique à chaque renvoi de la même demande')
        }
        const demande = lireCorps(corps)
        if (!demande || !UUID.test(String(demande.evenement_id))) {
          return refus(400, 'evenement_id_invalide')
        }
        const reservation = await stock.reserver(cle, demande.evenement_id, idempotence)
        // 201 : place prise maintenant. 200 : demande déjà traitée, même réponse qu'au premier envoi.
        return reponse(reservation.rejouee ? 200 : 201, reservation, {
          'Idempotent-Replayed': String(reservation.rejouee),
          Location: `/reservations/${reservation.id}`
        })
      }
    },
    {
      methode: 'POST',
      motif: /^\/reservations\/([^/]+)\/confirmation\/?$/,
      action: async ({ cle, params }) => {
        const reservation = await stock.confirmer(cle, params[0])
        return reponse(200, reservation, { 'Idempotent-Replayed': String(reservation.rejouee) })
      }
    },
    {
      methode: 'DELETE',
      motif: /^\/reservations\/([^/]+)\/?$/,
      action: async ({ cle, params }) => reponse(200, await stock.annuler(cle, params[0]))
    },
    {
      methode: 'GET',
      motif: /^\/ventes\/?$/,
      action: async ({ cle, requete }) => {
        const evenement = requete.evenement_id
        if (evenement !== undefined && !UUID.test(String(evenement))) return refus(400, 'evenement_id_invalide')
        return reponse(200, { ventes: await stock.ventes(cle, evenement || null) })
      }
    }
  ]

  return async function traiter ({ methode, chemin, entetes = {}, requete = {}, corps }) {
    let params = null
    const route = routes.find((r) => r.methode === methode && (params = (chemin || '/').match(r.motif)))
    if (!route) return refus(404, 'route_inconnue')

    const cleApi = entetes['x-api-key']
    if (!cleApi) return refus(401, 'cle_api_absente', 'en-tête X-Api-Key')

    const identifiants = params.slice(1)
    if (identifiants.some((id) => !UUID.test(id))) return refus(404, 'reservation_inconnue')

    try {
      return await route.action({ cle: empreinte(cleApi), params: identifiants, entetes, requete, corps })
    } catch (err) {
      // Refus métier levé par la base : SQLSTATE « PTxyz » → HTTP xyz (même convention que PostgREST).
      if (/^PT\d{3}$/.test(err.code || '')) {
        return refus(Number(err.code.slice(2)), err.message, err.detail || undefined)
      }
      console.error(JSON.stringify({ route: `${methode} ${chemin}`, erreur: err.message }))
      // Transitoire (base injoignable…) : le revendeur peut renvoyer la MÊME demande sans risque.
      return refus(503, 'indisponible', 'réessayez avec la même Idempotency-Key')
    }
  }
}

module.exports = { creerApi, empreinte }
