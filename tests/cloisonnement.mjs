// Vérifie que le cloisonnement est fait PAR LA BASE : chaque requête part avec le JWT
// d'un vrai utilisateur (clé publique + RLS), exactement comme le navigateur.
// Usage : npm run test:cloisonnement
import { randomUUID } from 'node:crypto'
import {
  anonyme, appelRevendeur, bilan, creerEvenement, lireSecrets, section, utilisateur, verifier
} from './outils.mjs'

const orgaA = await utilisateur('orga-a', 'organisateur')
const orgaB = await utilisateur('orga-b', 'organisateur')
const alice = await utilisateur('alice', 'participant')
const bob = await utilisateur('bob', 'participant')

section('Inscription et rôles')
{
  const { error: sansRole } = await anonyme().auth.signUp({ email: `sans-role-${randomUUID().slice(0, 8)}@test.local`, password: 'billetterie-tp-2026' })
  verifier('Une inscription sans rôle est refusée', Boolean(sansRole), sansRole?.message)

  const { error: roleInvente } = await anonyme().auth.signUp({
    email: `admin-${randomUUID().slice(0, 8)}@test.local`, password: 'billetterie-tp-2026', options: { data: { role: 'admin' } }
  })
  verifier('Une inscription avec un rôle inventé (« admin ») est refusée', Boolean(roleInvente), roleInvente?.message)

  const { data: profil } = await alice.client.from('profils').select('role').eq('id', alice.id).single()
  verifier('Alice a le rôle choisi à l\'inscription : participant', profil?.role === 'participant')

  const { error: majRole } = await alice.client.from('profils').update({ role: 'organisateur' }).eq('id', alice.id)
  verifier('Alice ne peut PAS modifier son rôle dans profils (aucun droit d\'écriture)', majRole?.code === '42501', majRole?.message)

  await alice.client.auth.updateUser({ data: { role: 'organisateur' } })
  await alice.client.auth.refreshSession()
  const { data: roleApres } = await alice.client.rpc('mon_role')
  verifier('Alice écrit role=organisateur dans user_metadata… et reste participant', roleApres === 'participant', String(roleApres))

  const { error: evtParticipant } = await alice.client.from('evenements')
    .insert({ titre: 'Pirate', debut: new Date(Date.now() + 864e5).toISOString(), lieu: 'Ici', capacite: 5 })
  verifier('Un participant ne peut PAS créer d\'événement', evtParticipant?.code === '42501', evtParticipant?.message)
}

section('Événements')
const evtA = await creerEvenement(orgaA, { titre: 'Concert de A', capacite: 5 })
verifier('Un organisateur crée un événement, rattaché à lui par le JWT', evtA.organisateur_id === orgaA.id)
{
  const { error: autreOrga } = await orgaA.client.from('evenements')
    .insert({ titre: 'Usurpé', debut: evtA.debut, lieu: 'Ici', capacite: 5, organisateur_id: orgaB.id })
  verifier('Il ne peut PAS créer un événement au nom d\'un autre organisateur', autreOrga?.code === '42501', autreOrga?.message)

  const { error: triche } = await orgaA.client.from('evenements').update({ places_prises: 0 }).eq('id', evtA.id)
  verifier('Il ne peut PAS écrire places_prises (droit refusé sur la colonne)', triche?.code === '42501', triche?.message)

  const { data: majParB } = await orgaB.client.from('evenements').update({ titre: 'Piraté' }).eq('id', evtA.id).select()
  verifier('L\'organisateur B ne peut PAS modifier l\'événement de A (0 ligne)', majParB?.length === 0)

  const { data: majParA, error: e } = await orgaA.client.from('evenements').update({ lieu: 'Grande salle' }).eq('id', evtA.id).select()
  verifier('L\'organisateur A modifie son événement', !e && majParA?.[0]?.lieu === 'Grande salle', e?.message)

  const { data: vusParBob } = await bob.client.from('evenements').select('id, places_restantes').eq('id', evtA.id)
  verifier('Un participant voit l\'événement et ses places restantes', vusParBob?.[0]?.places_restantes === 5)

  const { data: vusAnonyme } = await anonyme().from('evenements').select('id')
  verifier('Un visiteur non connecté ne voit aucun événement', !vusAnonyme || vusAnonyme.length === 0)
}

section('Réservations : chacun ne voit que ce qui le concerne')
const { data: resAlice, error: eRes } = await alice.client.rpc('reserver', { p_evenement: evtA.id, p_cle: randomUUID() })
verifier('Alice réserve une place', !eRes && resAlice?.statut === 'en_attente', eRes?.message)
{
  const { error: orgaReserve } = await orgaA.client.rpc('reserver', { p_evenement: evtA.id, p_cle: randomUUID() })
  verifier('Un organisateur ne peut PAS réserver (403)', orgaReserve?.code === 'PT403', orgaReserve?.code)

  const { data: parAlice } = await alice.client.from('reservations').select('id')
  verifier('Alice voit sa réservation', parAlice?.some((r) => r.id === resAlice.id))

  const { data: parBob } = await bob.client.from('reservations').select('id').eq('id', resAlice.id)
  verifier('Bob ne voit PAS la réservation d\'Alice', parBob?.length === 0)

  const { data: parOrgaA } = await orgaA.client.from('reservations').select('id, canal_id, profils(email)').eq('id', resAlice.id)
  verifier('L\'organisateur A voit la réservation d\'Alice, avec son e-mail', parOrgaA?.[0]?.profils?.email === alice.email)

  const { data: parOrgaB } = await orgaB.client.from('reservations').select('id').eq('id', resAlice.id)
  verifier('L\'organisateur B ne voit PAS les réservations des événements de A', parOrgaB?.length === 0)

  const { data: profilParB } = await orgaB.client.from('profils').select('id').eq('id', alice.id)
  verifier('L\'organisateur B ne voit PAS le profil d\'Alice', profilParB?.length === 0)

  const { data: canauxA } = await orgaA.client.from('ventes_par_canal').select('*').eq('evenement_id', evtA.id)
  const { data: canauxB } = await orgaB.client.from('ventes_par_canal').select('*').eq('evenement_id', evtA.id)
  verifier('Décompte par canal : visible par A, invisible pour B', canauxA?.length === 1 && canauxB?.length === 0)

  const { error: insertDirect } = await alice.client.from('reservations')
    .insert({ evenement_id: evtA.id, canal_id: 'site', participant_id: alice.id, cle_idempotence: 'x', expire_le: new Date().toISOString() })
  verifier('Alice ne peut PAS insérer une réservation sans passer par reserver()', insertDirect?.code === '42501', insertDirect?.message)

  const { error: majDirecte } = await alice.client.from('reservations').update({ statut: 'confirmee' }).eq('id', resAlice.id)
  verifier('Alice ne peut PAS passer sa réservation à « confirmee » à la main', majDirecte?.code === '42501', majDirecte?.message)

  const { error: bobConfirme } = await bob.client.rpc('confirmer_reservation', { p_reservation: resAlice.id })
  verifier('Bob ne peut PAS confirmer la réservation d\'Alice (404)', bobConfirme?.code === 'PT404', bobConfirme?.code)

  const { error: bobAnnule } = await bob.client.rpc('annuler_reservation', { p_reservation: resAlice.id })
  verifier('Bob ne peut PAS annuler la réservation d\'Alice (404)', bobAnnule?.code === 'PT404', bobAnnule?.code)

  const { error: anonReserve } = await anonyme().rpc('reserver', { p_evenement: evtA.id, p_cle: randomUUID() })
  verifier('Un visiteur non connecté ne peut PAS réserver', Boolean(anonReserve), anonReserve?.message)

  const { error: interne } = await alice.client.schema('interne').rpc('reserver_place', {
    p_evenement: evtA.id, p_canal: 'revendeur-a', p_participant: null, p_cle: 'contournement'
  })
  verifier('Les fonctions internes ne sont PAS exposées par l\'API', Boolean(interne), interne?.message)

  const { error: baisse } = await orgaA.client.from('evenements').update({ capacite: 0 }).eq('id', evtA.id)
  verifier('La jauge ne peut pas descendre sous les places prises', Boolean(baisse), baisse?.message)
}

section('Billets')
{
  await alice.client.rpc('confirmer_reservation', { p_reservation: resAlice.id })
  const { data: billetsAlice } = await alice.client.from('billets').select('id, reservation_id')
  verifier('Alice voit son billet après confirmation', billetsAlice?.some((b) => b.reservation_id === resAlice.id))

  const { data: billetsBob } = await bob.client.from('billets').select('id')
  verifier('Bob ne voit PAS le billet d\'Alice', billetsBob?.length === 0)

  const { data: billetsOrga } = await orgaA.client.from('billets').select('id')
  verifier('L\'organisateur ne voit pas les billets (QR code) de ses participants', billetsOrga?.length === 0)
}

section('Revendeurs : uniquement par l\'API, chacun ses ventes')
{
  const secrets = lireSecrets()
  const cleA = secrets.CLE_API_REVENDEUR_A
  const cleB = secrets.CLE_API_REVENDEUR_B

  const sansCle = await appelRevendeur('', 'GET', '/ventes')
  verifier('Sans clé d\'API : 401', sansCle.statut === 401, JSON.stringify(sansCle.corps))

  const fausseCle = await appelRevendeur('rv_fausse-cle-de-test', 'GET', '/ventes')
  verifier('Avec une clé inconnue : 401', fausseCle.statut === 401, JSON.stringify(fausseCle.corps))

  const venteA = await appelRevendeur(cleA, 'POST', '/reservations', { corps: { evenement_id: evtA.id }, cleIdempotence: randomUUID() })
  verifier('Le revendeur A réserve une place (201)', venteA.statut === 201 && venteA.corps.canal === 'revendeur-a', JSON.stringify(venteA.corps))

  const ventesA = await appelRevendeur(cleA, 'GET', `/ventes?evenement_id=${evtA.id}`)
  const ventesB = await appelRevendeur(cleB, 'GET', `/ventes?evenement_id=${evtA.id}`)
  verifier('Le revendeur A voit sa vente', ventesA.corps.ventes?.some((v) => v.id === venteA.corps.id))
  verifier('Le revendeur B ne voit PAS la vente de A, ni celle du site', ventesB.statut === 200 && ventesB.corps.ventes?.length === 0)

  const bConfirmeA = await appelRevendeur(cleB, 'POST', `/reservations/${venteA.corps.id}/confirmation`)
  verifier('Le revendeur B ne peut PAS confirmer la vente de A (404)', bConfirmeA.statut === 404, JSON.stringify(bConfirmeA.corps))

  const bConfirmeAlice = await appelRevendeur(cleB, 'POST', `/reservations/${resAlice.id}/confirmation`)
  verifier('Le revendeur B ne peut PAS toucher une réservation du site (404)', bConfirmeAlice.statut === 404)

  const { data: parCanal } = await orgaA.client.from('ventes_par_canal').select('canal_id').eq('evenement_id', evtA.id)
  verifier('L\'organisateur voit toutes les ventes, par canal (site + revendeur-a)',
    parCanal?.map((c) => c.canal_id).sort().join(',') === 'revendeur-a,site')

  const { data: revendeurDirect, error: eDirect } = await anonyme().schema('revendeurs').rpc('ventes', { p_empreinte: 'x' })
  verifier('Les fonctions revendeurs ne sont PAS joignables par l\'API Supabase', Boolean(eDirect) && !revendeurDirect, eDirect?.message)
}

await bilan()
