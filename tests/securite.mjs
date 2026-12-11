// Vérifie les préconisations du cours sur les secrets et les droits minimaux :
//   « Secrets : dans un coffre ou un secret de la plateforme, jamais dans le code ni le dépôt »
//   « Droits minimaux : un rôle par fonction, limité à ce qu'elle touche »
//   « Clé secret : côté serveur uniquement »
// On cherche les VALEURS réelles des secrets partout où elles ne doivent pas être.
// Usage : npm run test:securite (Supabase, cluster k3d et fonctions déployées)
import { execSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { createClient } from '@supabase/supabase-js'
import { COMPTE_BILLETS, FICHIER_SECRETS, RACINE } from '../scripts/local.mjs'
import { CLE_PUBLIQUE, URL_API, bilan, env, lireSecrets, section, utilisateur, verifier } from './outils.mjs'

const secrets = lireSecrets()
const sh = (commande) => execSync(commande, { cwd: RACINE, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
// Valeurs à ne jamais retrouver : nos secrets + les clés serveur du Supabase local.
const valeursSecretes = {
  ...secrets,
  SUPABASE_SECRET_KEY: env.SECRET_KEY,
  SUPABASE_SERVICE_ROLE_KEY: env.SERVICE_ROLE_KEY,
  SUPABASE_JWT_SECRET: env.JWT_SECRET,
  SUPABASE_S3_SECRET: env.S3_PROTOCOL_ACCESS_KEY_SECRET
}
const fuites = (texte, noms = Object.keys(valeursSecretes)) =>
  noms.filter((nom) => valeursSecretes[nom] && texte.includes(valeursSecretes[nom]))

section('Dépôt et front : aucun secret')
{
  const fichiers = sh('git ls-files --cached --others --exclude-standard').split('\n').filter(Boolean)
  const trouves = fichiers.flatMap((f) => fuites(readFileSync(`${RACINE}${f}`, 'utf8')).map((nom) => `${f} : ${nom}`))
  verifier(`Aucune valeur secrète dans les ${fichiers.length} fichiers versionnables`, trouves.length === 0, trouves.join(', '))

  const ignores = sh('git check-ignore .secrets/billetterie.env web/config.js').trim().split('\n')
  verifier('.secrets/ et web/config.js sont ignorés par Git', ignores.length === 2)

  const configFront = readFileSync(`${RACINE}web/config.js`, 'utf8')
  verifier('Le front ne contient que la clé publique (ni clé secrète, ni service_role)',
    configFront.includes(CLE_PUBLIQUE) && fuites(configFront).length === 0)

  const droitsFichier = statSync(FICHIER_SECRETS).mode & 0o777
  const droitsDossier = statSync(`${RACINE}.secrets`).mode & 0o777
  verifier('Fichier de secrets lisible par son seul propriétaire (600, dossier 700)',
    droitsFichier === 0o600 && droitsDossier === 0o700, `${droitsFichier.toString(8)} / ${droitsDossier.toString(8)}`)
}

section('Journaux : aucun secret en clair')
{
  const projet = readFileSync(`${RACINE}supabase/config.jsonc`, 'utf8').match(/"project_id":\s*"([^"]+)"/)[1]
  const journalBase = sh(`docker logs supabase_db_${projet} 2>&1`)
  const nosSecrets = Object.keys(secrets)
  verifier('Journaux Postgres : aucun mot de passe, aucune clé (empreintes SCRAM et paramètres liés)',
    fuites(journalBase, nosSecrets).length === 0, fuites(journalBase, nosSecrets).join(', '))

  for (const [ns, cible] of [['openfaas-fn', 'deploy/billet'], ['openfaas-fn', 'deploy/api-revendeurs'], ['openfaas', 'deploy/queue-worker'], ['openfaas', 'deploy/gateway']]) {
    const journal = sh(`kubectl -n ${ns} logs ${cible} --all-containers --tail=-1 2>&1 || true`)
    verifier(`Journaux de ${cible.replace('deploy/', '')} : aucun secret`, fuites(journal).length === 0, fuites(journal).join(', '))
  }
}

section('Secrets de la plateforme (OpenFaaS / Kubernetes)')
{
  const deploiements = JSON.parse(sh('kubectl -n openfaas-fn get deploy billet api-revendeurs -o json'))
  const variables = deploiements.items.flatMap((d) => d.spec.template.spec.containers.flatMap((c) => c.env || []))
  verifier('Aucun secret dans les variables d\'environnement des fonctions',
    fuites(JSON.stringify(variables)).length === 0 && !variables.some((v) => /PASSWORD|SECRET|KEY|TOKEN/i.test(v.name) && !/^(RAW_BODY)$/.test(v.name)),
    variables.map((v) => v.name).join(', '))

  const montes = deploiements.items.flatMap((d) => (d.spec.template.spec.volumes || []).flatMap((v) => v.projected?.sources?.map((s) => s.secret?.name) ?? []))
  verifier('Les secrets sont montés en fichiers (/var/openfaas/secrets)', montes.length >= 4, montes.join(', '))

  const contenus = JSON.parse(sh('kubectl -n openfaas-fn get secret billetterie-webhook billetterie-db-billet billetterie-db-revendeurs billetterie-stockage -o json'))
    .items.map((s) => Object.values(s.data).map((v) => Buffer.from(v, 'base64').toString()).join('\n')).join('\n')
  verifier('Aucune fonction ne détient la clé secrète / service_role, ni les clés S3 du projet',
    fuites(contenus, ['SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_JWT_SECRET', 'SUPABASE_S3_SECRET']).length === 0)
  verifier('L\'ancien secret billetterie-s3 (clés S3 du projet) n\'existe plus',
    sh('kubectl -n openfaas-fn get secret billetterie-s3 --ignore-not-found -o name').trim() === '')

  const noeud = 'k3d-openfaas-server-0'
  const statut = sh(`docker exec ${noeud} k3s secrets-encrypt status 2>/dev/null`)
  verifier('Secrets Kubernetes chiffrés au repos (k3s secrets-encryption)', /Encryption Status: Enabled/.test(statut))
  const base = sh(`docker exec ${noeud} sh -c "cat /var/lib/rancher/k3s/server/db/state.db*" | strings`)
  verifier('Aucune valeur actuelle de secret en clair dans la base de k3s', fuites(base, Object.keys(secrets)).length === 0,
    fuites(base, Object.keys(secrets)).join(', '))
}

section('Droits minimaux en base : un rôle par fonction')
{
  for (const [role, motDePasse, autorisees] of [['fn_billet', secrets.MDP_FN_BILLET, 3], ['fn_revendeurs', secrets.MDP_FN_REVENDEURS, 5]]) {
    const url = new URL(env.DB_URL)
    url.username = role
    url.password = motDePasse
    const client = new pg.Client({ connectionString: url.toString() })
    await client.connect()
    const essais = []
    for (const sql of [
      'select 1 from public.reservations limit 1',
      'select 1 from public.profils limit 1',
      'update public.evenements set places_prises = 0',
      'select 1 from vault.decrypted_secrets limit 1',
      'select 1 from interne.cles_api limit 1',
      'select interne.reserver_place(gen_random_uuid(), \'revendeur-a\', null, \'x\')'
    ]) {
      essais.push(await client.query(sql).then(() => sql, () => null))
    }
    const { rows: [{ n }] } = await client.query(`
      select count(*)::int as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
      where s.nspname in ('public', 'interne', 'generation', 'revendeurs') and has_function_privilege(p.oid, 'execute')
        and p.prosecdef and s.nspname <> 'public'`)
    await client.end()
    const autorisees2 = essais.filter(Boolean)
    verifier(`${role} : aucune table, ni le Vault, ni les fonctions internes (${essais.length} essais refusés)`, autorisees2.length === 0, autorisees2.join(' | '))
    verifier(`${role} : n'exécute que ses ${autorisees} fonctions dédiées`, n === autorisees, `${n} fonction(s)`)
  }
}

section('Droits minimaux sur le stockage : le compte de service des billets')
{
  const service = createClient(URL_API, CLE_PUBLIQUE, { auth: { persistSession: false, autoRefreshToken: false } })
  const { error: eConnexion } = await service.auth.signInWithPassword({ email: COMPTE_BILLETS.email, password: secrets.MDP_COMPTE_BILLETS })
  verifier('Le compte de service se connecte avec son mot de passe (secret OpenFaaS)', !eConnexion, eConnexion?.message)

  const png = new Blob([Buffer.from('89504e47', 'hex')], { type: 'image/png' })
  const cheminValide = `${randomUUID()}/${randomUUID()}.png`
  const { error: eValide } = await service.storage.from('billets').upload(cheminValide, png, { upsert: true })
  verifier('Il dépose un PNG au format de chemin attendu dans « billets »', !eValide, eValide?.message)
  await service.storage.from('billets').remove([cheminValide])

  const { error: eHorsFormat } = await service.storage.from('billets').upload('pirate/fichier.png', png)
  verifier('Il ne peut PAS déposer hors du format de chemin attendu', Boolean(eHorsFormat))

  const { error: eBucket } = await service.storage.createBucket(`pirate-${randomUUID().slice(0, 8)}`)
  verifier('Il ne peut PAS créer de bucket', Boolean(eBucket))

  const { data: role } = await service.rpc('mon_role')
  const { error: eReserver } = await service.rpc('reserver', { p_evenement: randomUUID(), p_cle: randomUUID() })
  const { error: eEvenement } = await service.from('evenements').insert({ titre: 'x', debut: new Date(Date.now() + 864e5).toISOString(), lieu: 'x', capacite: 1 })
  verifier('Il n\'a aucun rôle applicatif : ni réserver, ni créer d\'événement', role === null && eReserver?.code === 'PT403' && Boolean(eEvenement))

  const participant = await utilisateur('participant-stockage', 'participant')
  const { error: eParticipant } = await participant.client.storage.from('billets').upload(`${participant.id}/${randomUUID()}.png`, png)
  verifier('Un participant ne peut PAS déposer de billet, même dans « son » dossier', Boolean(eParticipant))

  const { error: eUsurpation } = await participant.client.auth.updateUser({ data: { compte_service: 'generateur-billets' } })
  const { error: eApresUsurpation } = await participant.client.storage.from('billets').upload(`${participant.id}/${randomUUID()}.png`, png)
  verifier('Écrire compte_service dans ses user_metadata ne donne aucun droit (seul app_metadata compte)', !eUsurpation && Boolean(eApresUsurpation))
}

await bilan()
