// Simulateur d'un revendeur partenaire. Il ne connaît que l'URL de l'API et SA clé d'API :
// aucune clé Supabase, aucun accès à la base.
//
//   npm run revendeur -- a evenements
//   npm run revendeur -- a reserver <evenement_id> [--perdre-reponse]
//   npm run revendeur -- a confirmer <reservation_id>
//   npm run revendeur -- a annuler <reservation_id>
//   npm run revendeur -- b ventes [evenement_id]
//   npm run revendeur -- a vendre <evenement_id> <nombre>     (réserve puis confirme, en série)
//
// Politique de renvoi : en cas de panne réseau, de délai dépassé ou de 503, le revendeur
// renvoie la MÊME demande (même Idempotency-Key), jusqu'à 4 fois avec un délai croissant.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const API_REVENDEURS = process.env.API_REVENDEURS || 'http://127.0.0.1:8080/function/api-revendeurs'
const [lettre, commande, ...args] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const perdreReponse = process.argv.includes('--perdre-reponse')

// La clé d'API du revendeur : variable CLE_API, sinon le fichier généré par l'installeur.
function cleApi () {
  if (process.env.CLE_API) return process.env.CLE_API
  const fichier = new URL('../.secrets/billetterie.env', import.meta.url)
  const ligne = readFileSync(fichier, 'utf8').split('\n').find((l) => l.startsWith(`CLE_API_REVENDEUR_${String(lettre).toUpperCase()}=`))
  return ligne?.slice(ligne.indexOf('=') + 1)
}
const CLE_API = cleApi()
if (!CLE_API || !commande) {
  console.error('usage : npm run revendeur -- <a|b> <evenements|reserver|confirmer|annuler|ventes|vendre> [args]')
  process.exit(1)
}
const nom = `revendeur-${lettre}`

async function appeler (methode, chemin, { corps, cleIdempotence } = {}) {
  const res = await fetch(`${API_REVENDEURS}${chemin}`, {
    method: methode,
    headers: {
      'X-Api-Key': CLE_API,
      ...(corps ? { 'Content-Type': 'application/json' } : {}),
      ...(cleIdempotence ? { 'Idempotency-Key': cleIdempotence } : {})
    },
    body: corps ? JSON.stringify(corps) : undefined,
    signal: AbortSignal.timeout(5000)
  })
  return { statut: res.status, rejouee: res.headers.get('idempotent-replayed') === 'true', corps: await res.json() }
}

async function avecRenvois (description, envoi) {
  for (let essai = 1; ; essai++) {
    try {
      const r = await envoi()
      if (r.statut !== 503 || essai === 4) return r
      console.log(`  ${description} : 503, nouvel envoi de la même demande (essai ${essai + 1})`)
    } catch (err) {
      if (essai === 4) throw err
      console.log(`  ${description} : pas de réponse (${err.name}), nouvel envoi de la même demande (essai ${essai + 1})`)
    }
    await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** essai))
  }
}

const afficher = (r) => console.log(`[${nom}] HTTP ${r.statut}${r.rejouee ? ' (Idempotent-Replayed)' : ''}\n${JSON.stringify(r.corps, null, 2)}`)

async function reserver (evenementId) {
  const cle = `${nom}-${randomUUID()}`
  console.log(`[${nom}] réservation, Idempotency-Key = ${cle}`)
  if (perdreReponse) {
    await appeler('POST', '/reservations', { corps: { evenement_id: evenementId }, cleIdempotence: cle })
    console.log(`[${nom}] … la réponse s'est perdue : le revendeur ne sait pas si la place est prise. Il renvoie la même demande.`)
  }
  return avecRenvois('réservation', () => appeler('POST', '/reservations', { corps: { evenement_id: evenementId }, cleIdempotence: cle }))
}

switch (commande) {
  case 'evenements':
    afficher(await appeler('GET', '/evenements'))
    break
  case 'reserver':
    afficher(await reserver(args[0]))
    break
  case 'confirmer':
    afficher(await avecRenvois('confirmation', () => appeler('POST', `/reservations/${args[0]}/confirmation`)))
    break
  case 'annuler':
    afficher(await avecRenvois('annulation', () => appeler('DELETE', `/reservations/${args[0]}`)))
    break
  case 'ventes':
    afficher(await appeler('GET', `/ventes${args[0] ? `?evenement_id=${args[0]}` : ''}`))
    break
  case 'vendre': {
    const bilan = {}
    for (let i = 0; i < Number(args[1] || 1); i++) {
      const r = await reserver(args[0])
      const issue = r.statut === 201 ? (await appeler('POST', `/reservations/${r.corps.id}/confirmation`)).statut === 200 ? 'vendue' : 'non confirmée' : r.corps.erreur
      bilan[issue] = (bilan[issue] || 0) + 1
    }
    console.log(`[${nom}] bilan :`, bilan)
    break
  }
  default:
    console.error(`commande inconnue : ${commande}`)
    process.exit(1)
}
