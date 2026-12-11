'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { creerApi, empreinte } = require('../src/api')

const EVT = '11111111-1111-4111-8111-111111111111'
const RES = '22222222-2222-4222-8222-222222222222'

function erreurBase (code, message) {
  return Object.assign(new Error(message), { code })
}

function stockFactice () {
  const appels = []
  const vues = new Set()
  return {
    appels,
    evenements: async () => [],
    reserver: async (cle, evenement, idempotence) => {
      appels.push({ cle, evenement, idempotence })
      const rejouee = vues.has(idempotence)
      vues.add(idempotence)
      return { id: RES, statut: 'en_attente', rejouee }
    },
    confirmer: async () => { throw erreurBase('PT410', 'reservation_expiree') },
    annuler: async () => ({ id: RES, statut: 'annulee', rejouee: false }),
    ventes: async () => { throw new Error('connexion refusée') }
  }
}

const requete = (surcharge) => ({
  methode: 'POST',
  chemin: '/reservations',
  entetes: { 'x-api-key': 'rv_cle', 'idempotency-key': 'demande-0001' },
  requete: {},
  corps: { evenement_id: EVT },
  ...surcharge
})

test('sans clé d\'API : 401, la base n\'est pas appelée', async () => {
  const stock = stockFactice()
  const r = await creerApi({ stock })(requete({ entetes: { 'idempotency-key': 'demande-0001' } }))
  assert.equal(r.statut, 401)
  assert.equal(stock.appels.length, 0)
})

test('la base ne reçoit que l\'empreinte SHA-256 de la clé, jamais la clé', async () => {
  const stock = stockFactice()
  await creerApi({ stock })(requete())
  assert.equal(stock.appels[0].cle, empreinte('rv_cle'))
  assert.notEqual(stock.appels[0].cle, 'rv_cle')
})

test('Idempotency-Key obligatoire pour réserver', async () => {
  const r = await creerApi({ stock: stockFactice() })(requete({ entetes: { 'x-api-key': 'rv_cle' } }))
  assert.equal(r.statut, 400)
  assert.equal(r.corps.erreur, 'idempotency_key_obligatoire')
})

test('première demande : 201 ; même demande renvoyée : 200 + Idempotent-Replayed', async () => {
  const api = creerApi({ stock: stockFactice() })
  const premiere = await api(requete())
  const renvoi = await api(requete())
  assert.equal(premiere.statut, 201)
  assert.equal(renvoi.statut, 200)
  assert.equal(renvoi.entetes['Idempotent-Replayed'], 'true')
  assert.equal(renvoi.corps.id, premiere.corps.id)
})

test('refus métier de la base (SQLSTATE PT410) → HTTP 410', async () => {
  const r = await creerApi({ stock: stockFactice() })(requete({ chemin: `/reservations/${RES}/confirmation`, corps: undefined }))
  assert.equal(r.statut, 410)
  assert.equal(r.corps.erreur, 'reservation_expiree')
})

test('panne technique → 503, sans détail interne', async () => {
  const r = await creerApi({ stock: stockFactice() })(requete({ methode: 'GET', chemin: '/ventes' }))
  assert.equal(r.statut, 503)
  assert.doesNotMatch(JSON.stringify(r.corps), /connexion refusée/)
})

test('entrées invalides refusées avant la base', async () => {
  const api = creerApi({ stock: stockFactice() })
  assert.equal((await api(requete({ corps: { evenement_id: 'pas-un-uuid' } }))).statut, 400)
  assert.equal((await api(requete({ corps: '{json cassé' }))).statut, 400)
  assert.equal((await api(requete({ methode: 'DELETE', chemin: '/reservations/../../etc' }))).statut, 404)
  assert.equal((await api(requete({ methode: 'GET', chemin: '/inconnue' }))).statut, 404)
})

test('le corps peut arriver brut (Buffer) ou déjà décodé', async () => {
  const api = creerApi({ stock: stockFactice() })
  const r = await api(requete({ corps: Buffer.from(JSON.stringify({ evenement_id: EVT })) }))
  assert.equal(r.statut, 201)
})
