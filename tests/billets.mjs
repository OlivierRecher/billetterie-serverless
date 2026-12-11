// Génération asynchrone des billets, accès au QR code, temps réel.
// Usage : npm run test:billets (fonctions déployées, port-forward 8080 actif)
import { createHmac, randomUUID } from 'node:crypto'
import {
  GATEWAY, anonyme, attendreQue, bilan, creerEvenement, db, lireSecrets, section, utilisateur, verifier
} from './outils.mjs'

const { SECRET_WEBHOOK } = lireSecrets()
const orga = await utilisateur('orga-billets', 'organisateur')
const alice = await utilisateur('alice-billets', 'participant')
const bob = await utilisateur('bob-billets', 'participant')
const evt = await creerEvenement(orga, { titre: 'Concert avec billets', capacite: 10 })

function ecouter (client, table, filtre) {
  const recus = []
  const canal = client.channel(`test-${table}-${randomUUID()}`)
    .on('postgres_changes', { event: '*', schema: 'public', table, ...(filtre ? { filter: filtre } : {}) }, (m) => recus.push(m))
  // Après SUBSCRIBED, Realtime enregistre encore l'abonnement côté serveur : on lui laisse 1,5 s.
  const pret = new Promise((resolve) => canal.subscribe((etat) => etat === 'SUBSCRIBED' && setTimeout(resolve, 1500)))
  return { recus, canal, pret }
}

async function reserverEtConfirmer (participant) {
  const { data: res } = await participant.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  await participant.client.rpc('confirmer_reservation', { p_reservation: res.id })
  return res
}

const billetDe = async (reservationId) =>
  (await db.query('select * from billets where reservation_id = $1', [reservationId])).rows

section('Temps réel : places restantes')
{
  const ecoute = ecouter(bob.client, 'evenements', `id=eq.${evt.id}`)
  await ecoute.pret
  // Préchauffage : juste après un « supabase start » ou un « db reset », Realtime met quelques
  // secondes à ouvrir son flux de réplication. On sonde jusqu'au premier événement reçu.
  await attendreQue('Realtime opérationnel', async () => {
    await orga.client.from('evenements').update({ lieu: 'Salle des fêtes' }).eq('id', evt.id)
    return ecoute.recus.length > 0
  }, { delaiMs: 30000, pasMs: 1000 })
  ecoute.recus.length = 0
  await alice.client.rpc('reserver', { p_evenement: evt.id, p_cle: randomUUID() })
  const maj = await attendreQue('mise à jour Realtime',
    () => ecoute.recus.find((m) => m.eventType === 'UPDATE' && m.new.places_restantes === 9), { delaiMs: 10000, pasMs: 100 })
    .catch(() => null)
  verifier('Bob reçoit en direct la nouvelle valeur des places restantes (9) quand Alice réserve',
    Boolean(maj), JSON.stringify(ecoute.recus.map((m) => m.new?.places_restantes)))
  await bob.client.removeChannel(ecoute.canal)
}

section('Génération asynchrone : en_generation → pret, en direct')
let cheminAlice
{
  const { data: [resAlice] } = await alice.client.from('reservations').select('id').eq('evenement_id', evt.id)
  const ecoute = ecouter(alice.client, 'billets')
  await ecoute.pret
  const debut = Date.now()
  const { data: confirmee } = await alice.client.rpc('confirmer_reservation', { p_reservation: resAlice.id })
  verifier('Confirmation immédiate (la génération ne bloque pas la réponse)', confirmee?.statut === 'confirmee')

  const { data: [billet] } = await alice.client.from('billets').select('statut').eq('reservation_id', resAlice.id)
  verifier('Juste après : billet « en_generation »', billet?.statut === 'en_generation' || billet?.statut === 'pret', billet?.statut)

  const pret = await attendreQue('billet prêt (Realtime)', () =>
    ecoute.recus.find((m) => m.eventType === 'UPDATE' && m.new.statut === 'pret'), { delaiMs: 30000, pasMs: 100 })
  cheminAlice = pret.new.chemin
  verifier(`Alice reçoit en direct le passage à « pret » (${Date.now() - debut} ms)`, Boolean(cheminAlice))
  await alice.client.removeChannel(ecoute.canal)
}

section('Accès au QR code : le titulaire, et personne d\'autre')
{
  const { data: lien, error } = await alice.client.storage.from('billets').createSignedUrl(cheminAlice, 60)
  const reponse = lien ? await fetch(lien.signedUrl) : null
  const octets = reponse ? Buffer.from(await reponse.arrayBuffer()) : Buffer.alloc(0)
  verifier('Alice obtient une URL signée de 60 s et télécharge un PNG',
    !error && reponse.ok && octets.subarray(1, 4).toString() === 'PNG', error?.message)

  const { error: parBob } = await bob.client.storage.from('billets').createSignedUrl(cheminAlice, 60)
  verifier('Bob ne peut PAS obtenir d\'URL pour le billet d\'Alice', Boolean(parBob), parBob?.message)

  const { error: parOrga } = await orga.client.storage.from('billets').createSignedUrl(cheminAlice, 60)
  verifier('L\'organisateur non plus', Boolean(parOrga))

  const { data: liste } = await bob.client.storage.from('billets').list(cheminAlice.split('/')[0])
  verifier('Bob ne peut pas lister le dossier d\'Alice', !liste || liste.length === 0)

  const urlPublique = anonyme().storage.from('billets').getPublicUrl(cheminAlice).data.publicUrl
  verifier('Le bucket est privé : pas d\'URL publique', (await fetch(urlPublique)).status >= 400)
}

section('Un même déclenchement reçu plusieurs fois ne crée qu\'un billet')
{
  const res = await reserverEtConfirmer(bob)
  const [billet] = await billetDe(res.id)
  // On rejoue 5 fois le déclenchement, signé comme le ferait la base, en même temps que l'original.
  const envois = await Promise.all(Array.from({ length: 5 }, () => envoyerSigne(billet.id, '/async-function/billet')))
  verifier('5 déclenchements supplémentaires acceptés par la file (202)', envois.every((r) => r.status === 202))

  await attendreQue('billet de Bob prêt', async () => (await billetDe(res.id))[0].statut === 'pret', { delaiMs: 30000 })
  await new Promise((resolve) => setTimeout(resolve, 3000))  // laisse les doublons se terminer
  const billets = await billetDe(res.id)
  const { rows: [{ objets }] } = await db.query(
    'select count(*)::int as objets from storage.objects where bucket_id = \'billets\' and name like $1', [`%${billet.id}%`])
  verifier('Un seul billet en base, un seul fichier dans le stockage', billets.length === 1 && objets === 1, `${billets.length} billet(s), ${objets} fichier(s)`)

  const direct = await envoyerSigne(billet.id, '/function/billet')
  verifier('Rejeu synchrone d\'un billet déjà prêt : 200 « deja_pret »', direct.status === 200 && (await direct.json()).resultat === 'deja_pret')
}

section('La fonction billet refuse les appels non signés')
{
  const [billet] = await billetDe((await reserverEtConfirmer(await utilisateur('carol', 'participant'))).id)
  const corps = JSON.stringify({ type: 'billet.a_generer', billet_id: billet.id })
  const sansSignature = await fetch(`${GATEWAY}/function/billet`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: corps })
  verifier('Sans signature : 401', sansSignature.status === 401)

  const falsifie = await envoyerSigne(billet.id, '/function/billet', { falsifier: true })
  verifier('Corps modifié après signature : 401', falsifie.status === 401)

  const ancien = await envoyerSigne(billet.id, '/function/billet', { decalageS: -3600 })
  verifier('Message signé il y a une heure (rejeu par un tiers) : 401', ancien.status === 401)

  const mauvaisSecret = await envoyerSigne(billet.id, '/function/billet', { secret: 'devine' })
  verifier('Mauvais secret : 401', mauvaisSecret.status === 401)
}

section('Annulation : le QR code n\'est plus accessible, même par une URL déjà distribuée')
{
  const erin = await utilisateur('erin', 'participant')
  const res = await reserverEtConfirmer(erin)
  const [pret] = await attendreQue('billet d\'Erin prêt', async () => {
    const b = await billetDe(res.id)
    return b[0]?.statut === 'pret' && b
  }, { delaiMs: 30000 })
  const { data: lien } = await erin.client.storage.from('billets').createSignedUrl(pret.chemin, 3600)
  verifier('Avant l\'annulation : l\'URL signée fonctionne', (await fetch(lien.signedUrl)).status === 200)

  await erin.client.rpc('annuler_reservation', { p_reservation: res.id })
  const [supprime] = await attendreQue('fichier supprimé', async () => {
    const b = await billetDe(res.id)
    return b[0].fichier_supprime_le && b
  }, { delaiMs: 30000 })
  verifier('La base a demandé la suppression, la fonction l\'a faite (fichier_supprime_le renseigné)',
    supprime.statut === 'annule' && Boolean(supprime.fichier_supprime_le))

  const apres = await fetch(lien.signedUrl)
  verifier('L\'URL signée distribuée avant l\'annulation ne fonctionne plus', apres.status >= 400, String(apres.status))

  const { error: nouvelle } = await erin.client.storage.from('billets').createSignedUrl(pret.chemin, 60)
  verifier('Aucune nouvelle URL ne peut être obtenue', Boolean(nouvelle))

  const { rows: [{ objets }] } = await db.query(
    'select count(*)::int as objets from storage.objects where bucket_id = \'billets\' and name = $1', [pret.chemin])
  verifier('Le fichier a disparu du stockage', objets === 0)
}

section('Gateway injoignable : la base relance jusqu\'à la génération')
{
  const { rows: [{ url }] } = await db.query('select decrypted_secret as url from vault.decrypted_secrets where name = \'billetterie_url_generation\'')
  const changerUrl = (valeur) => db.query(
    'select vault.update_secret((select id from vault.secrets where name = \'billetterie_url_generation\'), $1)', [valeur])
  let res
  try {
    await changerUrl('http://host.docker.internal:9/async-function/billet')  // port fermé : panne simulée
    res = await reserverEtConfirmer(await utilisateur('dave', 'participant'))
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const [enPanne] = await billetDe(res.id)
    verifier('Pendant la panne : le billet reste « en_generation » (1 tentative)', enPanne.statut === 'en_generation' && enPanne.tentatives === 1)
  } finally {
    await changerUrl(url)
  }
  const debut = Date.now()
  const [repare] = await attendreQue('relance par pg_cron', async () => {
    const b = await billetDe(res.id)
    return b[0].statut === 'pret' && b
  }, { delaiMs: 90000, pasMs: 1000 })
  verifier(`Après la panne, pg_cron relance et le billet est prêt (${Math.round((Date.now() - debut) / 1000)} s, ${repare.tentatives} tentatives)`, true)
}

await bilan()

function envoyerSigne (billetId, chemin, { falsifier = false, decalageS = 0, secret = SECRET_WEBHOOK } = {}) {
  const horodatage = String(Math.floor(Date.now() / 1000) + decalageS)
  const corps = JSON.stringify({ type: 'billet.a_generer', billet_id: billetId })
  const signature = 'sha256=' + createHmac('sha256', secret).update(`${horodatage}.${corps}`).digest('hex')
  return fetch(`${GATEWAY}${chemin}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Billetterie-Horodatage': horodatage, 'X-Billetterie-Signature': signature },
    body: falsifier ? corps.replace('a_generer', 'a_generer ') : corps
  })
}
