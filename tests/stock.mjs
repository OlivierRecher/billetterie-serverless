// Règles du stock partagé : jauge, une place par participant, pas de double vente,
// remise en vente après 10 minutes, annulation. Usage : npm run test:stock
import { randomUUID } from 'node:crypto'
import {
  admin, appelRevendeur, attendreQue, bilan, creerEvenement, db, lireSecrets, section, utilisateur, verifier
} from './outils.mjs'

const { CLE_API_REVENDEUR_A: cleA, CLE_API_REVENDEUR_B: cleB } = lireSecrets()
const orga = await utilisateur('orga-stock', 'organisateur')
const [p1, p2, p3] = await Promise.all([1, 2, 3].map((i) => utilisateur(`participant${i}`, 'participant')))

const placesRestantes = async (id) =>
  (await db.query('select places_restantes from evenements where id = $1', [id])).rows[0].places_restantes

// Simule le temps qui passe : la réservation a été posée il y a plus de 10 minutes.
const vieillir = (reservationId) =>
  db.query('update reservations set expire_le = now() - interval \'1 second\' where id = $1', [reservationId])

section('Jauge et une place par participant (canal site)')
{
  const evt = await creerEvenement(orga, { titre: 'Petite salle', capacite: 2 })
  const cle = randomUUID()
  const { data: premiere } = await p1.client.rpc('reserver', { p_evenement: evt.id, p_cle: cle })
  verifier('P1 réserve : place bloquée, à confirmer sous 10 minutes',
    premiere?.statut === 'en_attente' && Math.abs(new Date(premiere.expire_le) - Date.now() - 600e3) < 5000)

  const { data: doubleClic } = await p1.client.rpc('reserver', { p_evenement: evt.id, p_cle: cle })
  verifier('Double clic (même clé) : même réservation, aucune place en plus',
    doubleClic?.id === premiere.id && doubleClic.rejouee === true && await placesRestantes(evt.id) === 1)

  const { error: autreCle } = await p1.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  verifier('Deuxième réservation de P1 sur le même événement : refusée (409 deja_reserve)',
    autreCle?.code === 'PT409' && autreCle.message === 'deja_reserve', autreCle?.message)

  const { error: e2 } = await p2.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  const { error: complet } = await p3.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  verifier('P2 prend la dernière place, P3 reçoit 409 complet',
    !e2 && complet?.code === 'PT409' && complet.message === 'complet', complet?.message)
}

section('Revendeur sans réponse : il renvoie la même demande')
{
  const evt = await creerEvenement(orga, { titre: 'Festival', capacite: 3 })
  const cle = `cmd-${randomUUID()}`
  const premier = await appelRevendeur(cleA, 'POST', '/reservations', { corps: { evenement_id: evt.id }, cleIdempotence: cle })
  // … la réponse se perd sur le réseau : le revendeur ne sait pas si la place est prise, il renvoie.
  const renvoi = await appelRevendeur(cleA, 'POST', '/reservations', { corps: { evenement_id: evt.id }, cleIdempotence: cle })
  verifier('Premier envoi : 201 ; renvoi : 200, Idempotent-Replayed, même réservation',
    premier.statut === 201 && renvoi.statut === 200 && renvoi.rejouee && renvoi.corps.id === premier.corps.id,
    `${premier.statut}/${renvoi.statut}`)

  const rafale = await Promise.all(Array.from({ length: 10 }, () =>
    appelRevendeur(cleA, 'POST', '/reservations', { corps: { evenement_id: evt.id }, cleIdempotence: 'rafale-' + cle })))
  const ids = new Set(rafale.map((r) => r.corps.id))
  verifier('10 envois SIMULTANÉS de la même demande : une seule réservation',
    ids.size === 1 && rafale.filter((r) => r.statut === 201).length === 1, rafale.map((r) => r.statut).join(','))
  verifier('Stock : 2 places prises sur 3', await placesRestantes(evt.id) === 1)

  const memeCleB = await appelRevendeur(cleB, 'POST', '/reservations', { corps: { evenement_id: evt.id }, cleIdempotence: cle })
  verifier('La même clé chez le revendeur B est une AUTRE demande (clés cloisonnées par canal)',
    memeCleB.statut === 201 && memeCleB.corps.id !== premier.corps.id)

  const autreEvt = await creerEvenement(orga, { titre: 'Autre', capacite: 3 })
  const detournee = await appelRevendeur(cleA, 'POST', '/reservations', { corps: { evenement_id: autreEvt.id }, cleIdempotence: cle })
  verifier('Clé réutilisée pour un autre événement : 422', detournee.statut === 422, JSON.stringify(detournee.corps))

  const sansCle = await appelRevendeur(cleA, 'POST', '/reservations', { corps: { evenement_id: evt.id } })
  verifier('Sans Idempotency-Key : 400', sansCle.statut === 400)

  const confirmation = await appelRevendeur(cleA, 'POST', `/reservations/${premier.corps.id}/confirmation`)
  const reconfirmation = await appelRevendeur(cleA, 'POST', `/reservations/${premier.corps.id}/confirmation`)
  verifier('Confirmation rejouée : 200 les deux fois, un seul billet',
    confirmation.statut === 200 && reconfirmation.statut === 200 && reconfirmation.rejouee &&
    (await db.query('select count(*)::int as n from billets where reservation_id = $1', [premier.corps.id])).rows[0].n === 1)
}

section('Remise en vente : une place non confirmée en 10 minutes revient dans le stock')
{
  const evt = await creerEvenement(orga, { titre: 'Concert complet', capacite: 1 })
  const vente = await appelRevendeur(cleB, 'POST', '/reservations', { corps: { evenement_id: evt.id }, cleIdempotence: randomUUID() })
  const { error: complet } = await p1.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  verifier('Le revendeur B bloque l\'unique place : complet pour P1', vente.statut === 201 && complet?.message === 'complet')

  await vieillir(vente.corps.id)
  const { data: reprise, error } = await p1.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  verifier('10 minutes plus tard, P1 obtient la place (libération à la demande, sans attendre le cron)',
    !error && reprise?.statut === 'en_attente', error?.message)

  const tardive = await appelRevendeur(cleB, 'POST', `/reservations/${vente.corps.id}/confirmation`)
  verifier('Le revendeur B confirme trop tard : 410 reservation_expiree', tardive.statut === 410, JSON.stringify(tardive.corps))
  verifier('Toujours exactement 1 place prise sur 1', await placesRestantes(evt.id) === 0)

  const evt2 = await creerEvenement(orga, { titre: 'Atelier', capacite: 1 })
  const { data: bloquee } = await p2.client.rpc('reserver', { p_evenement: evt2.id, p_cle: randomUUID() })
  await vieillir(bloquee.id)
  const debut = Date.now()
  await attendreQue('remise en vente par pg_cron', async () => await placesRestantes(evt2.id) === 1, { delaiMs: 45000 })
  verifier(`pg_cron remet la place en vente sans aucune demande (${Math.round((Date.now() - debut) / 1000)} s)`, true)

  const { data: statut } = await p2.client.from('reservations').select('statut').eq('id', bloquee.id).single()
  verifier('La réservation de P2 est passée à « expiree », visible par P2', statut?.statut === 'expiree')
}

section('Annulation')
{
  const evt = await creerEvenement(orga, { titre: 'Conférence', capacite: 1 })
  const { data: res } = await p3.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  await p3.client.rpc('confirmer_reservation', { p_reservation: res.id })
  const { data: annulee } = await p3.client.rpc('annuler_reservation', { p_reservation: res.id })
  verifier('P3 annule sa réservation confirmée : la place revient', annulee?.statut === 'annulee' && await placesRestantes(evt.id) === 1)

  const { data: billet } = await p3.client.from('billets').select('statut').eq('reservation_id', res.id).single()
  verifier('Son billet est invalidé (« annule »)', billet?.statut === 'annule')

  const { data: deuxFois } = await p3.client.rpc('annuler_reservation', { p_reservation: res.id })
  verifier('Annuler deux fois ne libère pas deux places', deuxFois?.rejouee === true && await placesRestantes(evt.id) === 1)

  const { error: reconfirme } = await p3.client.rpc('confirmer_reservation', { p_reservation: res.id })
  verifier('Une réservation annulée ne peut plus être confirmée (409)', reconfirme?.code === 'PT409')

  const { error } = await p1.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  verifier('La place libérée est réservable par un autre participant', !error, error?.message)
}

section('Suppression d\'un compte participant : ses places reviennent dans le stock')
{
  const evt = await creerEvenement(orga, { titre: 'Compte supprimé', capacite: 3 })
  const partant = await utilisateur('partant', 'participant')
  await partant.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  const venteA = await appelRevendeur(cleA, 'POST', '/reservations', { corps: { evenement_id: evt.id }, cleIdempotence: randomUUID() })
  verifier('Avant : 2 places prises (le participant et le revendeur A)', venteA.statut === 201 && await placesRestantes(evt.id) === 1)

  const { error } = await admin.auth.admin.deleteUser(partant.id)
  verifier('Le compte est supprimé (RGPD), ses réservations partent en cascade', !error, error?.message)
  verifier('Sa place revient dans le stock, la vente du revendeur reste comptée', await placesRestantes(evt.id) === 2)
}

section('Invariant global')
{
  const { rows } = await db.query(`
    select count(*)::int as incoherents from evenements e
    where e.places_prises <> (select count(*) from reservations r
                              where r.evenement_id = e.id and r.statut in ('en_attente', 'confirmee'))`)
  verifier('Pour TOUS les événements : places_prises = nombre de réservations actives', rows[0].incoherents === 0)
}

await bilan()
