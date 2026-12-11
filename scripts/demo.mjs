// Données de démonstration : un organisateur, deux participants, trois événements,
// quelques ventes sur les trois canaux. Relançable (les comptes existants sont réutilisés).
// Usage : npm run demo
import { randomUUID } from 'node:crypto'
import { admin, appelRevendeur, connecter, db, lireSecrets } from '../tests/outils.mjs'

const MOT_DE_PASSE = 'billetterie-tp-2026'
const comptes = [
  ['orga@demo.local', 'organisateur'],
  ['alice@demo.local', 'participant'],
  ['bob@demo.local', 'participant']
]

for (const [email, role] of comptes) {
  const { error } = await admin.auth.admin.createUser({ email, password: MOT_DE_PASSE, email_confirm: true, user_metadata: { role } })
  if (error && !/already/i.test(error.message)) throw error
}
const [orga, alice, bob] = await Promise.all(comptes.map(([email]) => connecter(email)))

const dans = (jours, heure) => {
  const d = new Date(Date.now() + jours * 86400e3)
  d.setHours(heure, 0, 0, 0)
  return d.toISOString()
}
const { data: evenements, error } = await orga.client.from('evenements').insert([
  { titre: 'Concert de jazz', debut: dans(10, 20), lieu: 'Salle des fêtes', capacite: 50 },
  { titre: 'Conférence : le serverless en pratique', debut: dans(20, 18), lieu: 'Amphi A', capacite: 120 },
  { titre: 'Atelier sérigraphie', debut: dans(30, 14), lieu: 'Atelier', capacite: 8 }
]).select()
if (error) throw error
const [jazz, conference, atelier] = evenements

const reserver = async (participant, evenement) =>
  (await participant.client.rpc('reserver', { p_evenement: evenement.id, p_cle: randomUUID() })).data
const resAlice = await reserver(alice, jazz)
await alice.client.rpc('confirmer_reservation', { p_reservation: resAlice.id })
await reserver(alice, atelier)
await reserver(bob, jazz)

const secrets = lireSecrets()
for (const [cle, evenement, n] of [[secrets.CLE_API_REVENDEUR_A, jazz, 3], [secrets.CLE_API_REVENDEUR_B, conference, 2]]) {
  for (let i = 0; i < n; i++) {
    const vente = await appelRevendeur(cle, 'POST', '/reservations', { corps: { evenement_id: evenement.id }, cleIdempotence: randomUUID() })
    if (i === 0 && vente.corps.id) await appelRevendeur(cle, 'POST', `/reservations/${vente.corps.id}/confirmation`)
  }
}

console.log(`Démo prête : 3 événements, ventes sur les 3 canaux.
  Organisateur : orga@demo.local
  Participants : alice@demo.local (1 billet confirmé, 1 place à confirmer), bob@demo.local
  Mot de passe : ${MOT_DE_PASSE}
  Front        : npm run front → http://127.0.0.1:5173`)
await db.end()
