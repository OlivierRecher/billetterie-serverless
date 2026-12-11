// Partie « base » de l'installeur : génère ou renouvelle les secrets, puis les pose dans Supabase.
//
// Règle : AUCUN secret en clair ne doit atteindre les journaux de Postgres.
//   - La base journalise les commandes de structure (log_statement = ddl). Un
//     « ALTER ROLE … PASSWORD 'xxx' » y laisserait le mot de passe. On envoie donc une
//     empreinte SCRAM-SHA-256 calculée ici, comme le fait « \password » de psql : le
//     serveur ne voit jamais le mot de passe.
//   - Les autres secrets (Vault, empreintes de clés d'API) passent en paramètres liés
//     ($1, $2…) : ils ne font pas partie du texte de la requête, et Postgres ne journalise
//     pas les paramètres en cas d'erreur (log_parameter_max_length_on_error = 0).
//
// Usage : node scripts/installer-base.mjs [--renouveler mots-de-passe,webhook,cles-api,compte-billets|tout]
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import pg from 'pg'
import { createClient } from '@supabase/supabase-js'
import { COMPTE_BILLETS, FICHIER_SECRETS, RACINE, lireSecrets, lireStatutSupabase } from './local.mjs'

const GROUPES = {
  'mots-de-passe': { MDP_FN_BILLET: () => hex(24), MDP_FN_REVENDEURS: () => hex(24) },
  webhook: { SECRET_WEBHOOK: () => hex(32) },
  'cles-api': { CLE_API_REVENDEUR_A: () => `rv_a_${hex(24)}`, CLE_API_REVENDEUR_B: () => `rv_b_${hex(24)}` },
  'compte-billets': { MDP_COMPTE_BILLETS: () => hex(24) }
}
const hex = (octets) => randomBytes(octets).toString('hex')

// Empreinte au format attendu par PostgreSQL (RFC 5802 / 7677).
function empreinteScram (motDePasse, iterations = 4096) {
  const sel = randomBytes(16)
  const sale = pbkdf2Sync(motDePasse, sel, iterations, 32, 'sha256')
  const cleClient = createHmac('sha256', sale).update('Client Key').digest()
  const cleStockee = createHash('sha256').update(cleClient).digest()
  const cleServeur = createHmac('sha256', sale).update('Server Key').digest()
  return `SCRAM-SHA-256$${iterations}:${sel.toString('base64')}$${cleStockee.toString('base64')}:${cleServeur.toString('base64')}`
}

const sha256 = (texte) => createHash('sha256').update(texte).digest('hex')

// ---------------------------------------------------------------------------
// 1. Fichier de secrets : on complète ce qui manque et on renouvelle ce qui est demandé.
// ---------------------------------------------------------------------------
const { values: options } = parseArgs({ options: { renouveler: { type: 'string', default: '' } } })
const demandes = options.renouveler ? options.renouveler.split(',').map((g) => g.trim()) : []
const aRenouveler = demandes.includes('tout') ? Object.keys(GROUPES) : demandes
for (const groupe of aRenouveler) {
  if (!GROUPES[groupe]) throw new Error(`groupe inconnu : ${groupe} (attendu : ${Object.keys(GROUPES).join(', ')}, tout)`)
}

const secrets = lireSecrets({ obligatoire: false })
const changes = new Set()
for (const [groupe, cles] of Object.entries(GROUPES)) {
  for (const [cle, generer] of Object.entries(cles)) {
    if (!secrets[cle] || aRenouveler.includes(groupe)) {
      secrets[cle] = generer()
      changes.add(groupe)
    }
  }
}
mkdirSync(`${RACINE}.secrets`, { recursive: true, mode: 0o700 })
writeFileSync(FICHIER_SECRETS, [
  '# Secrets de la billetterie : générés par scripts/installer.sh, jamais versionnés.',
  `# Dernière modification : ${new Date().toISOString()} (${[...changes].join(', ') || 'aucun changement'})`,
  ...Object.entries(secrets).map(([cle, valeur]) => `${cle}=${valeur}`),
  ''
].join('\n'), { mode: 0o600 })
chmodSync(FICHIER_SECRETS, 0o600)
console.log(`   secrets ${changes.size ? `générés ou renouvelés : ${[...changes].join(', ')}` : 'inchangés'}`)

// ---------------------------------------------------------------------------
// 2. Base de données
// ---------------------------------------------------------------------------
const env = lireStatutSupabase()
const db = new pg.Client({ connectionString: env.DB_URL })
await db.connect()

const ROLES = [
  { role: 'fn_billet', motDePasse: secrets.MDP_FN_BILLET, connexions: 20 },
  { role: 'fn_revendeurs', motDePasse: secrets.MDP_FN_REVENDEURS, connexions: 60 }
]
for (const { role, motDePasse, connexions } of ROLES) {
  // Seule l'empreinte SCRAM figure dans la commande, et donc dans le journal.
  await db.query(`alter role ${db.escapeIdentifier(role)} with login password ${db.escapeLiteral(empreinteScram(motDePasse))} connection limit ${connexions}`)
}
if (changes.has('mots-de-passe')) {
  // Une session ouverte avec l'ancien mot de passe resterait valable : on les ferme.
  const { rowCount } = await db.query('select pg_terminate_backend(pid) from pg_stat_activity where usename = any($1)', [ROLES.map((r) => r.role)])
  console.log(`   ${rowCount} session(s) ouverte(s) avec l'ancien mot de passe fermée(s)`)
}

const URL_GENERATION = process.env.URL_GENERATION || 'http://host.docker.internal:8080/async-function/billet'
const VAULT = [
  ['billetterie_secret_webhook', secrets.SECRET_WEBHOOK, 'clé HMAC des déclenchements de la fonction billet'],
  ['billetterie_url_generation', URL_GENERATION, 'URL asynchrone OpenFaaS de la fonction billet']
]
for (const [nom, valeur, description] of VAULT) {
  const { rows } = await db.query('select id from vault.secrets where name = $1', [nom])
  if (rows.length) await db.query('select vault.update_secret($1, $2)', [rows[0].id, valeur])
  else await db.query('select vault.create_secret($1, $2, $3)', [valeur, nom, description])
}

await db.query(`
  insert into interne.cles_api (canal_id, empreinte) values ('revendeur-a', $1), ('revendeur-b', $2)
  on conflict (canal_id) do update set empreinte = excluded.empreinte`,
[sha256(secrets.CLE_API_REVENDEUR_A), sha256(secrets.CLE_API_REVENDEUR_B)])

// ---------------------------------------------------------------------------
// 3. Compte de service de la fonction « billet » (stockage limité au bucket « billets »)
// ---------------------------------------------------------------------------
await db.query('insert into interne.comptes_service (email, nom) values ($1, $2) on conflict (email) do nothing',
  [COMPTE_BILLETS.email, COMPTE_BILLETS.nom])
const admin = createClient(env.API_URL, env.SECRET_KEY || env.SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
const attributs = { password: secrets.MDP_COMPTE_BILLETS, app_metadata: { compte_service: COMPTE_BILLETS.nom } }
const { rows: [existant] } = await db.query('select id from auth.users where email = $1', [COMPTE_BILLETS.email])
const { error } = existant
  ? await admin.auth.admin.updateUserById(existant.id, attributs)
  : await admin.auth.admin.createUser({ email: COMPTE_BILLETS.email, email_confirm: true, ...attributs })
if (error) throw new Error(`compte de service : ${error.message}`)
if (existant && changes.has('compte-billets')) {
  // Plus aucun jeton de rafraîchissement : le compte devra se reconnecter avec le nouveau mot de passe.
  await db.query('delete from auth.sessions where user_id = $1', [existant.id])
}

// ---------------------------------------------------------------------------
// 4. Contrôle : chaque rôle se connecte, et ne voit aucune table.
// ---------------------------------------------------------------------------
for (const { role, motDePasse } of ROLES) {
  const url = new URL(env.DB_URL)
  url.username = role
  url.password = motDePasse
  const client = new pg.Client({ connectionString: url.toString() })
  await client.connect()
  const lecture = await client.query('select 1 from public.reservations limit 1').then(() => 'AUTORISÉE', () => 'refusée')
  await client.end()
  console.log(`   rôle ${role} : connexion OK, lecture directe des tables ${lecture}`)
  if (lecture !== 'refusée') throw new Error(`${role} ne devrait lire aucune table`)
}

await db.end()
if (!existsSync(FICHIER_SECRETS)) throw new Error('fichier de secrets introuvable')
