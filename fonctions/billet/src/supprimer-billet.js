'use strict'
// Cas d'usage « supprimer le fichier d'un billet annulé ».
// Une URL signée déjà distribuée reste valable jusqu'à son expiration : seule la
// suppression de l'objet la rend inutilisable. Mêmes ports que la génération :
//   depot.billetAGenerer(id)   → { id, statut, chemin, fichier_supprime } | null
//   depot.fichierSupprime(id)  → true si le billet est bien annulé
//   stockage.supprimer(chemin)
// Idempotent : supprimer un objet déjà absent réussit en S3, et le marquage est conditionnel.
const { ErreurDefinitive } = require('./generer-billet')

async function supprimerFichierBillet (billetId, { depot, stockage }) {
  const billet = await depot.billetAGenerer(billetId)
  if (!billet) throw new ErreurDefinitive(`billet ${billetId} inconnu`)

  // Jamais le fichier d'un billet valide, même sur un message signé.
  if (billet.statut !== 'annule') return { resultat: 'ignore', statut: billet.statut }
  if (billet.fichier_supprime) return { resultat: 'deja_supprime' }

  await stockage.supprimer(billet.chemin)
  await depot.fichierSupprime(billetId)
  return { resultat: 'supprime', chemin: billet.chemin }
}

module.exports = { supprimerFichierBillet }
