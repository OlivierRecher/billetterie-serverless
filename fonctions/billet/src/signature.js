'use strict'
// Vérification du déclenchement envoyé par la base (pg_net) :
//   X-Billetterie-Horodatage : secondes Unix au moment de l'envoi
//   X-Billetterie-Signature  : sha256=<HMAC-SHA256(secret, "<horodatage>.<corps brut>")>
// Comparaison en temps constant, et refus des messages trop anciens (rejeu par un tiers).
const crypto = require('crypto')

function signer (secret, horodatage, corps) {
  const hmac = crypto.createHmac('sha256', secret)
  hmac.update(`${horodatage}.`)
  hmac.update(corps)
  return `sha256=${hmac.digest('hex')}`
}

function verifierSignature ({ secret, corps, horodatage, signature, toleranceS = 300, maintenantMs = Date.now() }) {
  if (!secret) return { ok: false, raison: 'secret_non_configure' }
  if (!horodatage || !signature) return { ok: false, raison: 'signature_absente' }

  const secondes = Number(horodatage)
  if (!Number.isInteger(secondes)) return { ok: false, raison: 'horodatage_invalide' }
  if (Math.abs(maintenantMs / 1000 - secondes) > toleranceS) return { ok: false, raison: 'horodatage_hors_delai' }

  const attendue = Buffer.from(signer(secret, horodatage, corps))
  const recue = Buffer.from(String(signature))
  if (attendue.length !== recue.length || !crypto.timingSafeEqual(attendue, recue)) {
    return { ok: false, raison: 'signature_invalide' }
  }
  return { ok: true }
}

module.exports = { signer, verifierSignature }
