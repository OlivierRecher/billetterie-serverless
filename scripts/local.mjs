// Configuration de l'environnement LOCAL, lue à l'exécution : rien n'est écrit dans le dépôt.
//   - « supabase status » donne les URL et les clés du Supabase local ;
//   - .secrets/billetterie.env (ignoré par Git, chmod 600) contient les secrets générés par l'installeur.
import { execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

export const RACINE = new URL('..', import.meta.url).pathname
export const FICHIER_SECRETS = `${RACINE}.secrets/billetterie.env`

// Compte de service de la fonction « billet » : stockage limité au bucket « billets ».
export const COMPTE_BILLETS = { email: 'generateur-billets@service.billetterie.local', nom: 'generateur-billets' }

export function lireStatutSupabase () {
  const sortie = execSync('supabase status -o env', { cwd: RACINE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return Object.fromEntries(
    sortie.split('\n')
      .filter((ligne) => /^[A-Z0-9_]+=/.test(ligne))
      .map((ligne) => {
        const i = ligne.indexOf('=')
        return [ligne.slice(0, i), ligne.slice(i + 1).replace(/^"|"$/g, '')]
      })
  )
}

export function lireSecrets ({ obligatoire = true } = {}) {
  if (!existsSync(FICHIER_SECRETS)) {
    if (!obligatoire) return {}
    throw new Error('lance d\'abord « npm run installer » (fichier .secrets/billetterie.env absent)')
  }
  return Object.fromEntries(
    readFileSync(FICHIER_SECRETS, 'utf8').split('\n')
      .filter((l) => /^[A-Z0-9_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
  )
}
