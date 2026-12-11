// Test de charge exigé par le cahier des charges :
//   300 demandes SIMULTANÉES sur les 3 canaux, dont des demandes rejouées,
//   pour un événement de 100 places.
// Attendu : exactement 100 places vendues, aucun doublon, décompte par canal.
//
// Chaque canal passe par SON vrai chemin :
//   - site        : participants connectés → PostgREST rpc/reserver avec leur JWT
//   - revendeur-a : API OpenFaaS api-revendeurs avec la clé d'API A
//   - revendeur-b : API OpenFaaS api-revendeurs avec la clé d'API B
//
// Usage : npm run charge [-- --capacite 100 --par-canal 100 --rejeux 20 --sans-billets]
import { mkdirSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  API_REVENDEURS, CLE_PUBLIQUE, URL_API, admin, attendreQue, creerCompte, creerEvenement, db, jetonDeTest, lireSecrets, utilisateur
} from '../tests/outils.mjs'

const { values: opts } = parseArgs({
  options: {
    capacite: { type: 'string', default: '100' },
    'par-canal': { type: 'string', default: '100' },
    rejeux: { type: 'string', default: '20' },
    'sans-billets': { type: 'boolean', default: false }
  }
})
const CAPACITE = Number(opts.capacite)
const PAR_CANAL = Number(opts['par-canal'])
const REJEUX = Number(opts.rejeux)            // par canal, parmi PAR_CANAL
const ORIGINALES = PAR_CANAL - REJEUX
const CANAUX = ['site', 'revendeur-a', 'revendeur-b']
const RUN = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)

const secrets = lireSecrets()
const CLES_API = { 'revendeur-a': secrets.CLE_API_REVENDEUR_A, 'revendeur-b': secrets.CLE_API_REVENDEUR_B }

console.log(`▶ Préparation : événement de ${CAPACITE} places, ${PAR_CANAL} demandes par canal dont ${REJEUX} rejouées`)
const organisateur = await utilisateur('orga-charge', 'organisateur')
const evenement = await creerEvenement(organisateur, { titre: `Test de charge ${RUN}`, capacite: CAPACITE, lieu: 'Zénith' })

// Comptes participants réutilisés d'un lancement à l'autre (un nouvel événement à chaque fois).
// Leurs jetons sont signés localement (jetonDeTest) : 80 connexions dépasseraient la limite
// d'Auth, laissée à sa valeur par défaut. Les requêtes passent ensuite par la vraie RLS.
async function participantsDeCharge (nombre) {
  const comptes = []
  for (let debut = 0; debut < nombre; debut += 20) {
    const lot = Array.from({ length: Math.min(20, nombre - debut) }, (_, i) => `charge-${String(debut + i).padStart(3, '0')}@test.local`)
    comptes.push(...await Promise.all(lot.map(async (email) => {
      try { await creerCompte(email, 'participant') } catch (err) { if (!/already/i.test(err.message)) throw err }
      const { rows: [{ id }] } = await db.query('select id from auth.users where email = $1', [email])
      return { id, email, jwt: jetonDeTest({ id, email }) }
    })))
  }
  return comptes
}
const participants = await participantsDeCharge(ORIGINALES)
console.log(`  ${participants.length} participants connectés, 2 revendeurs`)

// ---------------------------------------------------------------------------
// Les 300 demandes. Une demande = (canal, clé d'idempotence). Un rejeu = la même
// demande renvoyée (double clic, ou revendeur qui n'a pas reçu la réponse).
// ---------------------------------------------------------------------------
const demandes = []
for (const canal of CANAUX) {
  const originales = Array.from({ length: ORIGINALES }, (_, i) => ({
    canal,
    cle: `${RUN}-${canal}-${String(i).padStart(3, '0')}`,
    participant: canal === 'site' ? participants[i] : null,
    rejeu: false
  }))
  const rejeux = originales.slice(0, REJEUX).map((d) => ({ ...d, rejeu: true }))
  demandes.push(...originales, ...rejeux)
}
// Mélange : les canaux et les rejeux arrivent entremêlés.
for (let i = demandes.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1));
  [demandes[i], demandes[j]] = [demandes[j], demandes[i]]
}

async function envoyer (demande) {
  const debut = performance.now()
  let res
  if (demande.canal === 'site') {
    res = await fetch(`${URL_API}/rest/v1/rpc/reserver`, {
      method: 'POST',
      headers: { apikey: CLE_PUBLIQUE, Authorization: `Bearer ${demande.participant.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_evenement: evenement.id, p_cle: demande.cle })
    })
  } else {
    res = await fetch(`${API_REVENDEURS}/reservations`, {
      method: 'POST',
      headers: { 'X-Api-Key': CLES_API[demande.canal], 'Idempotency-Key': demande.cle, 'Content-Type': 'application/json' },
      body: JSON.stringify({ evenement_id: evenement.id })
    })
  }
  const corps = await res.json().catch(() => ({}))
  return {
    canal: demande.canal,
    cle: demande.cle,
    rejeu: demande.rejeu,
    statut: res.status,
    id: res.ok ? corps.id : null,
    rejouee: res.ok ? Boolean(corps.rejouee) : null,
    erreur: res.ok ? null : (corps.message || corps.erreur),
    ms: performance.now() - debut
  }
}

// Échauffement (hors mesure) : une connexion par canal, pour ne pas mesurer un démarrage à froid.
await fetch(`${API_REVENDEURS}/evenements`, { headers: { 'X-Api-Key': CLES_API['revendeur-a'] } })

console.log(`▶ Envoi simultané des ${demandes.length} demandes`)
let top
const depart = new Promise((resolve) => { top = resolve })
const enCours = demandes.map((d) => depart.then(() => envoyer(d)))
const t0 = performance.now()
top()
const reponses = await Promise.all(enCours)
const dureeMs = performance.now() - t0

// ---------------------------------------------------------------------------
// Vérifications : la base fait foi.
// ---------------------------------------------------------------------------
const { rows: [evtFinal] } = await db.query('select capacite, places_prises, places_restantes from evenements where id = $1', [evenement.id])
const { rows: parCanal } = await db.query(`
  select canal_id, count(*)::int as vendues from reservations
  where evenement_id = $1 and statut in ('en_attente', 'confirmee') group by canal_id order by canal_id`, [evenement.id])
const { rows: [{ doublons }] } = await db.query(`
  select count(*)::int as doublons from (
    select canal_id, cle_idempotence from reservations where evenement_id = $1
    group by 1, 2 having count(*) > 1) d`, [evenement.id])
const { rows: [{ doubles_participants: doublesParticipants }] } = await db.query(`
  select count(*)::int as doubles_participants from (
    select participant_id from reservations where evenement_id = $1 and participant_id is not null
    group by 1 having count(*) > 1) d`, [evenement.id])

const vendues = parCanal.reduce((n, c) => n + c.vendues, 0)

// Pour chaque demande, toutes les réponses positives (original + rejeux) portent le même id.
const parDemande = new Map()
for (const r of reponses) {
  const k = `${r.canal}|${r.cle}`
  if (!parDemande.has(k)) parDemande.set(k, [])
  parDemande.get(k).push(r)
}
const incoherentes = [...parDemande.values()].filter((rs) => {
  const ids = new Set(rs.filter((r) => r.id).map((r) => r.id))
  return ids.size > 1
}).length
const idsDistinctsAcceptes = new Set(reponses.filter((r) => r.id).map((r) => r.id)).size

const percentile = (valeurs, p) => {
  const v = [...valeurs].sort((a, b) => a - b)
  return v.length ? v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)] : 0
}

const resumeCanaux = CANAUX.map((canal) => {
  const rs = reponses.filter((r) => r.canal === canal)
  const compte = (filtre) => rs.filter(filtre).length
  return {
    canal,
    demandes: rs.length,
    rejouees_envoyees: compte((r) => r.rejeu),
    places_obtenues: parCanal.find((c) => c.canal_id === canal)?.vendues ?? 0,
    reponses_nouvelle_place: compte((r) => r.id && !r.rejouee),
    reponses_rejeu_reconnu: compte((r) => r.id && r.rejouee),
    refus_complet: compte((r) => r.erreur === 'complet'),
    autres_erreurs: compte((r) => !r.id && r.erreur !== 'complet'),
    p50_ms: Math.round(percentile(rs.map((r) => r.ms), 50)),
    p95_ms: Math.round(percentile(rs.map((r) => r.ms), 95))
  }
})

const controles = [
  [`Exactement ${CAPACITE} places vendues (en base)`, vendues === CAPACITE, `${vendues}`],
  ['Compteur de l\'événement cohérent', evtFinal.places_prises === CAPACITE && evtFinal.places_restantes === 0, JSON.stringify(evtFinal)],
  ['Aucun doublon (canal, clé) en base', doublons === 0, `${doublons}`],
  ['Aucun participant avec deux places', doublesParticipants === 0, `${doublesParticipants}`],
  ['Chaque rejeu a reçu la même réservation que l\'original', incoherentes === 0, `${incoherentes} demande(s) incohérente(s)`],
  [`${CAPACITE} réservations distinctes annoncées aux clients`, idsDistinctsAcceptes === CAPACITE, `${idsDistinctsAcceptes}`],
  ['Aucune erreur technique (5xx, autre que « complet »)', resumeCanaux.every((c) => c.autres_erreurs === 0),
    JSON.stringify(reponses.filter((r) => !r.id && r.erreur !== 'complet').slice(0, 3))]
]

console.log(`\n▶ ${demandes.length} demandes traitées en ${Math.round(dureeMs)} ms (${Math.round(demandes.length / (dureeMs / 1000))} demandes/s)`)
console.table(resumeCanaux)
for (const [libelle, ok, detail] of controles) console.log(`  ${ok ? '✅' : '❌'} ${libelle}${ok ? '' : ` → ${detail}`}`)

// ---------------------------------------------------------------------------
// Phase 2 : chaque canal confirme ses places (dont des confirmations rejouées),
// puis on attend les 100 billets générés en asynchrone par OpenFaaS.
// ---------------------------------------------------------------------------
let billets = null
if (!opts['sans-billets']) {
  const acceptees = [...parDemande.values()].map((rs) => rs.find((r) => r.id)).filter(Boolean)
  const confirmations = acceptees.flatMap((r, i) => (i % 5 === 0 ? [r, r] : [r]))  // 1 sur 5 confirmée deux fois
  console.log(`\n▶ ${confirmations.length} confirmations simultanées (dont ${confirmations.length - acceptees.length} rejouées)`)
  const participantParCle = new Map(demandes.filter((d) => d.participant).map((d) => [d.cle, d.participant]))
  const t1 = performance.now()
  const statutsConfirmation = await Promise.all(confirmations.map(async (r) => {
    const res = r.canal === 'site'
      ? await fetch(`${URL_API}/rest/v1/rpc/confirmer_reservation`, {
        method: 'POST',
        headers: { apikey: CLE_PUBLIQUE, Authorization: `Bearer ${participantParCle.get(r.cle).jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_reservation: r.id })
      })
      : await fetch(`${API_REVENDEURS}/reservations/${r.id}/confirmation`, { method: 'POST', headers: { 'X-Api-Key': CLES_API[r.canal] } })
    return res.status
  }))
  const { rows: [{ n: crees }] } = await db.query(
    'select count(*)::int as n from billets b join reservations r on r.id = b.reservation_id where r.evenement_id = $1', [evenement.id])

  const prets = await attendreQue('billets prêts', async () => {
    const { rows: [e] } = await db.query(`
      select count(*) filter (where b.statut = 'pret')::int as prets, count(*)::int as total
      from billets b join reservations r on r.id = b.reservation_id where r.evenement_id = $1`, [evenement.id])
    return e.prets === e.total && e.total === CAPACITE && e
  }, { delaiMs: 180000, pasMs: 1000 }).catch(() => null)
  const dureeBilletsMs = performance.now() - t1

  const { rows: [{ fichiers }] } = await db.query(`
    select count(*)::int as fichiers from storage.objects o
    where o.bucket_id = 'billets' and exists (
      select 1 from billets b join reservations r on r.id = b.reservation_id
      where r.evenement_id = $1 and b.chemin = o.name)`, [evenement.id])

  billets = {
    confirmations_envoyees: confirmations.length,
    confirmations_ok: statutsConfirmation.filter((s) => s === 200).length,
    billets_crees: crees,
    billets_prets: prets?.prets ?? null,
    fichiers_png: fichiers,
    duree_jusqu_au_dernier_billet_s: Math.round(dureeBilletsMs / 100) / 10
  }
  controles.push(
    ['Toutes les confirmations acceptées (rejeux compris)', billets.confirmations_ok === confirmations.length, `${billets.confirmations_ok}/${confirmations.length}`],
    [`${CAPACITE} billets, un par place, malgré les confirmations rejouées`, crees === CAPACITE, `${crees}`],
    [`${CAPACITE} billets prêts et ${CAPACITE} fichiers PNG`, billets.billets_prets === CAPACITE && fichiers === CAPACITE, JSON.stringify(billets)]
  )
  console.log(`  ${billets.billets_prets} billets prêts en ${billets.duree_jusqu_au_dernier_billet_s} s`)
  for (const [libelle, ok, detail] of controles.slice(-3)) console.log(`  ${ok ? '✅' : '❌'} ${libelle}${ok ? '' : ` → ${detail}`}`)
}

// ---------------------------------------------------------------------------
// Résultats versionnés dans le dépôt
// ---------------------------------------------------------------------------
const resultat = {
  date: new Date().toISOString(),
  evenement: { id: evenement.id, capacite: CAPACITE },
  demandes: { total: demandes.length, par_canal: PAR_CANAL, rejouees_par_canal: REJEUX, demandes_distinctes: parDemande.size },
  duree_ms: Math.round(dureeMs),
  par_canal: resumeCanaux,
  base: { vendues, par_canal: parCanal, doublons, participants_en_double: doublesParticipants, evenement: evtFinal },
  billets,
  controles: controles.map(([libelle, ok]) => ({ libelle, ok })),
  succes: controles.every(([, ok]) => ok)
}

const dossier = new URL('./resultats/', import.meta.url).pathname
mkdirSync(dossier, { recursive: true })
writeFileSync(`${dossier}${RUN}.json`, JSON.stringify(resultat, null, 2))
writeFileSync(`${dossier}DERNIER.md`, [
  `# Dernier test de charge (${resultat.date})`,
  '',
  `Événement de **${CAPACITE} places**. **${demandes.length} demandes simultanées** (${PAR_CANAL} par canal, dont ${REJEUX} rejouées par canal), soit ${parDemande.size} demandes distinctes pour ${CAPACITE} places.`,
  `Durée : ${Math.round(dureeMs)} ms. Détail brut : \`${RUN}.json\`. Commande : \`npm run charge\`.`,
  '',
  '| Canal | Demandes | dont rejouées | Places obtenues | Réponses « nouvelle place » | Rejeux reconnus | Refus « complet » | Autres erreurs | p50 | p95 |',
  '|---|---|---|---|---|---|---|---|---|---|',
  ...resumeCanaux.map((c) => `| ${c.canal} | ${c.demandes} | ${c.rejouees_envoyees} | **${c.places_obtenues}** | ${c.reponses_nouvelle_place} | ${c.reponses_rejeu_reconnu} | ${c.refus_complet} | ${c.autres_erreurs} | ${c.p50_ms} ms | ${c.p95_ms} ms |`),
  `| **Total** | ${demandes.length} | ${REJEUX * 3} | **${vendues}** | | | | | | |`,
  '',
  ...(billets ? [`Billets : ${billets.confirmations_envoyees} confirmations envoyées (dont rejouées), **${billets.billets_crees} billets créés**, ${billets.billets_prets} prêts, ${billets.fichiers_png} fichiers PNG, dernier billet prêt après ${billets.duree_jusqu_au_dernier_billet_s} s.`, ''] : []),
  '## Contrôles',
  '',
  ...controles.map(([libelle, ok]) => `- ${ok ? '✅' : '❌'} ${libelle}`),
  ''
].join('\n'))

console.log(`\n${resultat.succes ? '✔ SUCCÈS' : '✘ ÉCHEC'} — résultats : charge/resultats/${RUN}.json et charge/resultats/DERNIER.md`)
await admin.auth.signOut().catch(() => {})
await db.end()
process.exit(resultat.succes ? 0 : 1)
