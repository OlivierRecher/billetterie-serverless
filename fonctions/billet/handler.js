'use strict'
// Adaptateur ENTRANT OpenFaaS : il traduit la requête HTTP en appel du cas d'usage,
// et rien de plus. Le métier (src/generer-billet.js) ne connaît ni OpenFaaS, ni Postgres, ni S3.
const fs = require('fs')
const { verifierSignature } = require('./src/signature')
const { genererBillet, ErreurDefinitive } = require('./src/generer-billet')
const { supprimerFichierBillet } = require('./src/supprimer-billet')
const { dessinerQrCode } = require('./src/qr')
const { creerDepotPostgres } = require('./src/depot-postgres')
const { creerStockageS3 } = require('./src/stockage-s3')
const { creerFournisseurJetonSupabase } = require('./src/jeton-supabase')

const lireSecret = (nom) => fs.readFileSync(`/var/openfaas/secrets/${nom}`, 'utf8').trim()

// Initialisation HORS du handler : une fois par instance, réutilisée entre les appels.
const SECRET_WEBHOOK = lireSecret('billetterie-webhook')
const TOLERANCE_S = Number(process.env.SIGNATURE_TOLERANCE_S || 300)
// Compte de service de stockage : n'ouvre que le bucket « billets » (règles de storage.objects).
const stockage = JSON.parse(lireSecret('billetterie-stockage'))

const ports = {
  depot: creerDepotPostgres({
    connectionString: lireSecret('billetterie-db-billet'),
    max: Number(process.env.DB_POOL_MAX || 3)
  }),
  stockage: creerStockageS3({
    endpoint: process.env.S3_ENDPOINT,
    bucket: process.env.S3_BUCKET,
    region: stockage.region,
    identifiants: creerFournisseurJetonSupabase({
      urlAuth: process.env.AUTH_URL,
      cleApi: stockage.cleApi,
      email: stockage.email,
      motDePasse: stockage.motDePasse,
      accessKeyId: stockage.accessKeyId,
      secretAccessKey: stockage.secretAccessKey
    })
  }),
  dessinerQrCode
}

// Deux messages possibles, tous deux envoyés et signés par la base.
const CAS_D_USAGE = {
  'billet.a_generer': genererBillet,
  'billet.a_supprimer': supprimerFichierBillet
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const repondre = (context, statut, corps) =>
  context.status(statut).headers({ 'Content-Type': 'application/json' }).succeed(corps)

module.exports = async (event, context) => {
  // RAW_BODY=true (stack.yaml) : on reçoit les octets exacts, ceux qui ont été signés.
  const corps = Buffer.isBuffer(event.body) ? event.body : Buffer.from(typeof event.body === 'string' ? event.body : '')

  // 1. Qui appelle ? Une fonction joignable par la gateway est publique : on exige la signature de la base.
  const verdict = verifierSignature({
    secret: SECRET_WEBHOOK,
    corps,
    horodatage: event.headers['x-billetterie-horodatage'],
    signature: event.headers['x-billetterie-signature'],
    toleranceS: TOLERANCE_S
  })
  if (!verdict.ok) {
    console.warn(JSON.stringify({ refus: verdict.raison }))
    return repondre(context, 401, { erreur: verdict.raison })
  }

  // 2. Un événement est une entrée non fiable : on valide chaque champ.
  let message
  try {
    message = JSON.parse(corps.toString('utf8'))
  } catch {
    return repondre(context, 400, { erreur: 'corps JSON invalide' })
  }
  const casDUsage = CAS_D_USAGE[message.type]
  if (!casDUsage || !UUID.test(String(message.billet_id))) {
    return repondre(context, 400, { erreur: 'message inattendu' })
  }

  // 3. Le cas d'usage, idempotent.
  try {
    const resultat = await casDUsage(message.billet_id, ports)
    console.log(JSON.stringify({ billet: message.billet_id, ...resultat }))
    return repondre(context, 200, resultat)
  } catch (err) {
    const statut = err instanceof ErreurDefinitive ? 422 : 503
    console.error(JSON.stringify({ billet: message.billet_id, statut, erreur: err.message }))
    return repondre(context, statut, { erreur: err.message })
  }
}
