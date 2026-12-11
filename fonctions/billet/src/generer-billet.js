'use strict'
// Cas d'usage « générer le billet d'une réservation confirmée ».
// Il ne dépend que de trois PORTS, fournis par l'appelant :
//   depot.billetAGenerer(id)            → { id, code, statut, chemin, evenement } | null
//   depot.billetGenere(id, chemin)      → statut final : 'pret' | 'annule' | null
//   depot.fichierSupprime(id)           → marque le fichier d'un billet annulé comme effacé
//   stockage.deposer(chemin, octets, type) / stockage.supprimer(chemin)
//   dessinerQrCode(texte)               → octets PNG
//
// Idempotence : une file livre « au moins une fois ». Recevoir deux fois le même
// déclenchement ne doit créer ni deux billets, ni deux fichiers :
//   - un billet par réservation (contrainte unique en base) ;
//   - un chemin déterministe : un doublon réécrit le même objet, à l'identique ;
//   - le passage à « pret » est conditionnel (seulement depuis « en_generation »).

class ErreurDefinitive extends Error {}

// Contenu du QR code : ce que le contrôleur scanne à l'entrée.
const contenuQrCode = (billet) => `BILLETTERIE:${billet.code}`

async function genererBillet (billetId, { depot, stockage, dessinerQrCode }) {
  const billet = await depot.billetAGenerer(billetId)
  if (!billet) throw new ErreurDefinitive(`billet ${billetId} inconnu`)

  if (billet.statut === 'pret') return { resultat: 'deja_pret', chemin: billet.chemin }
  if (billet.statut === 'annule') return { resultat: 'annule' }

  const png = await dessinerQrCode(contenuQrCode(billet))
  await stockage.deposer(billet.chemin, png, 'image/png')

  const statut = await depot.billetGenere(billetId, billet.chemin)
  if (statut === 'annule') {
    // Annulé pendant la génération : on ne laisse pas traîner un billet valide.
    await stockage.supprimer(billet.chemin)
    await depot.fichierSupprime(billetId)
    return { resultat: 'annule' }
  }
  if (statut !== 'pret') throw new ErreurDefinitive(`billet ${billetId} disparu pendant la génération`)

  return { resultat: 'genere', chemin: billet.chemin, octets: png.length }
}

module.exports = { genererBillet, contenuQrCode, ErreurDefinitive }
