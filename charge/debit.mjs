// Ce que coûte, en débit, le verrou par événement (SELECT … FOR UPDATE).
// On appelle directement interne.reserver_place (sans HTTP) pour isoler le coût de la base :
//   A. 1 connexion, 1 événement            → coût d'une réservation seule
//   B. 20 connexions, 1 SEUL événement     → toutes attendent le même verrou
//   C. 20 connexions, 20 événements        → aucun conflit, chacun son verrou
// Usage : npm run debit [-- --duree 5]
import { mkdirSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import pg from 'pg'
import { env } from '../tests/outils.mjs'

const { values } = parseArgs({ options: { duree: { type: 'string', default: '5' }, connexions: { type: 'string', default: '20' } } })
const DUREE_MS = Number(values.duree) * 1000
const CONNEXIONS = Number(values.connexions)
const pool = new pg.Pool({ connectionString: env.DB_URL, max: CONNEXIONS + 2 })

const { rows: [{ id: organisateur }] } = await pool.query('select id from profils where role = \'organisateur\' limit 1')
if (!organisateur) throw new Error('aucun organisateur : lance d\'abord un test (npm run test:stock)')

async function creerEvenements (n) {
  const { rows } = await pool.query(`
    insert into evenements (organisateur_id, titre, debut, lieu, capacite)
    select $1, 'BANC DE DÉBIT', now() + interval '30 days', 'banc', 100000 from generate_series(1, $2)
    returning id`, [organisateur, n])
  return rows.map((r) => r.id)
}

async function mesurer (nom, connexions, evenements) {
  const latences = []
  const fin = Date.now() + DUREE_MS
  let compteur = 0
  await Promise.all(Array.from({ length: connexions }, async (_, i) => {
    const client = await pool.connect()
    try {
      while (Date.now() < fin) {
        const debut = performance.now()
        await client.query('select interne.reserver_place($1, \'revendeur-a\', null, $2)',
          [evenements[i % evenements.length], `banc-${nom}-${i}-${compteur++}`])
        latences.push(performance.now() - debut)
      }
    } finally {
      client.release()
    }
  }))
  latences.sort((a, b) => a - b)
  const p = (q) => Math.round(latences[Math.ceil(q * latences.length) - 1] * 10) / 10
  return { scenario: nom, connexions, evenements: evenements.length, reservations_par_s: Math.round(latences.length / (DUREE_MS / 1000)), p50_ms: p(0.5), p95_ms: p(0.95) }
}

const crees = []
const scenario = async (nom, connexions, nbEvenements) => {
  const ids = await creerEvenements(nbEvenements)
  crees.push(...ids)
  return mesurer(nom, connexions, ids)
}

console.log(`▶ ${DUREE_MS / 1000} s par scénario`)
const resultats = []
try {
  resultats.push(await scenario('A_seul', 1, 1))
  resultats.push(await scenario('B_meme_evenement', CONNEXIONS, 1))
  resultats.push(await scenario('C_evenements_differents', CONNEXIONS, CONNEXIONS))
} finally {
  await pool.query('delete from evenements where id = any($1)', [crees])  // nettoyage (cascade sur les réservations)
}
console.table(resultats)

const dossier = new URL('./resultats/', import.meta.url).pathname
mkdirSync(dossier, { recursive: true })
writeFileSync(`${dossier}DEBIT.md`, [
  `# Coût du verrou par événement (${new Date().toISOString()})`,
  '',
  `Appel direct de \`interne.reserver_place\` (sans HTTP), ${DUREE_MS / 1000} s par scénario, Postgres local (Supabase CLI, Docker Desktop). Commande : \`npm run debit\`.`,
  '',
  '| Scénario | Connexions | Événements | Réservations/s | p50 | p95 |',
  '|---|---|---|---|---|---|',
  ...resultats.map((r) => `| ${r.scenario} | ${r.connexions} | ${r.evenements} | **${r.reservations_par_s}** | ${r.p50_ms} ms | ${r.p95_ms} ms |`),
  ''
].join('\n'))
console.log('Résultats : charge/resultats/DEBIT.md')
await pool.end()
