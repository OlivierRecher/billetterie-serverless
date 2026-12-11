'use strict'
// Tests du métier SANS cloud : les ports sont remplacés par des doublures en mémoire.
// Ils tournent aussi pendant « faas-cli build » (RUN npm test du template node24).
const test = require('node:test')
const assert = require('node:assert/strict')
const { genererBillet, ErreurDefinitive } = require('../src/generer-billet')
const { signer, verifierSignature } = require('../src/signature')

function doublures (billetInitial) {
  const billets = new Map(billetInitial ? [[billetInitial.id, { ...billetInitial }]] : [])
  const fichiers = new Map()
  const appels = { depots: 0, suppressions: 0 }
  return {
    billets,
    fichiers,
    appels,
    depot: {
      billetAGenerer: async (id) => (billets.has(id) ? { ...billets.get(id) } : null),
      billetGenere: async (id, chemin) => {
        const b = billets.get(id)
        if (!b) return null
        if (b.statut === 'en_generation') Object.assign(b, { statut: 'pret', chemin })
        return b.statut
      }
    },
    stockage: {
      deposer: async (chemin, octets) => { appels.depots++; fichiers.set(chemin, octets) },
      supprimer: async (chemin) => { appels.suppressions++; fichiers.delete(chemin) }
    },
    dessinerQrCode: async (texte) => Buffer.from(`png:${texte}`)
  }
}

const billet = { id: 'b1', code: 'abc123', statut: 'en_generation', chemin: 'u1/b1.png' }

test('génère le QR code, le dépose et passe le billet à « pret »', async () => {
  const d = doublures(billet)
  const r = await genererBillet('b1', d)
  assert.equal(r.resultat, 'genere')
  assert.equal(d.billets.get('b1').statut, 'pret')
  assert.equal(d.fichiers.get('u1/b1.png').toString(), 'png:BILLETTERIE:abc123')
})

test('un déclenchement reçu deux fois ne crée ni deuxième billet, ni deuxième dépôt', async () => {
  const d = doublures(billet)
  await genererBillet('b1', d)
  const second = await genererBillet('b1', d)
  assert.equal(second.resultat, 'deja_pret')
  assert.equal(d.appels.depots, 1)
  assert.equal(d.fichiers.size, 1)
})

test('deux exécutions simultanées aboutissent au même fichier, au même chemin', async () => {
  const d = doublures(billet)
  await Promise.all([genererBillet('b1', d), genererBillet('b1', d)])
  assert.equal(d.fichiers.size, 1)
  assert.equal(d.billets.get('b1').statut, 'pret')
})

test('un billet annulé n\'est pas généré', async () => {
  const d = doublures({ ...billet, statut: 'annule' })
  const r = await genererBillet('b1', d)
  assert.equal(r.resultat, 'annule')
  assert.equal(d.appels.depots, 0)
})

test('annulé pendant la génération : le fichier déposé est supprimé', async () => {
  const d = doublures(billet)
  d.depot.billetGenere = async () => 'annule'
  const r = await genererBillet('b1', d)
  assert.equal(r.resultat, 'annule')
  assert.equal(d.fichiers.size, 0)
})

test('billet inconnu : erreur définitive (inutile de réessayer)', async () => {
  await assert.rejects(genererBillet('inconnu', doublures()), ErreurDefinitive)
})

test('stockage indisponible : erreur transitoire, le billet reste « en_generation »', async () => {
  const d = doublures(billet)
  d.stockage.deposer = async () => { throw new Error('S3 indisponible') }
  await assert.rejects(genererBillet('b1', d), (err) => !(err instanceof ErreurDefinitive))
  assert.equal(d.billets.get('b1').statut, 'en_generation')
})

const SECRET = 'secret-de-test'
const corps = Buffer.from('{"type": "billet.a_generer", "billet_id": "b1"}')
const maintenant = 1_800_000_000_000
const horodatage = String(maintenant / 1000)

test('signature valide acceptée', () => {
  const signature = signer(SECRET, horodatage, corps)
  assert.deepEqual(verifierSignature({ secret: SECRET, corps, horodatage, signature, maintenantMs: maintenant }), { ok: true })
})

test('corps modifié, mauvais secret, en-têtes absents : refusés', () => {
  const signature = signer(SECRET, horodatage, corps)
  const corpsModifie = Buffer.from(corps.toString().replace('b1', 'b2'))
  assert.equal(verifierSignature({ secret: SECRET, corps: corpsModifie, horodatage, signature, maintenantMs: maintenant }).raison, 'signature_invalide')
  assert.equal(verifierSignature({ secret: 'autre', corps, horodatage, signature, maintenantMs: maintenant }).raison, 'signature_invalide')
  assert.equal(verifierSignature({ secret: SECRET, corps, maintenantMs: maintenant }).raison, 'signature_absente')
})

test('message trop ancien refusé (rejeu par un tiers)', () => {
  const ancien = String(maintenant / 1000 - 3600)
  const signature = signer(SECRET, ancien, corps)
  assert.equal(verifierSignature({ secret: SECRET, corps, horodatage: ancien, signature, maintenantMs: maintenant }).raison, 'horodatage_hors_delai')
})
