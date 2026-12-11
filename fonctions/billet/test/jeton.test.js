'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { creerFournisseurJetonSupabase } = require('../src/jeton-supabase')

function fauxAuth () {
  const appels = []
  return {
    appels,
    fetch: async (url, options) => {
      appels.push({ url, corps: JSON.parse(options.body), apikey: options.headers.apikey })
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { ok: true, json: async () => ({ access_token: `jwt-${appels.length}`, expires_in: 3600 }) }
    }
  }
}

const parametres = (surcharge) => ({
  urlAuth: 'http://auth', cleApi: 'cle-publique', email: 'gen@service.local', motDePasse: 'mdp',
  accessKeyId: 'stub', secretAccessKey: 'anon', ...surcharge
})

test('se connecte une fois, puis réutilise le jeton', async () => {
  const auth = fauxAuth()
  const identifiants = creerFournisseurJetonSupabase(parametres({ fetch: auth.fetch }))
  const premier = await identifiants()
  const second = await identifiants()
  assert.equal(auth.appels.length, 1)
  assert.equal(premier.sessionToken, 'jwt-1')
  assert.equal(second.sessionToken, 'jwt-1')
  assert.deepEqual(auth.appels[0].corps, { email: 'gen@service.local', password: 'mdp' })
})

test('des appels simultanés ne déclenchent qu\'une seule connexion', async () => {
  const auth = fauxAuth()
  const identifiants = creerFournisseurJetonSupabase(parametres({ fetch: auth.fetch }))
  await Promise.all([identifiants(), identifiants(), identifiants()])
  assert.equal(auth.appels.length, 1)
})

test('renouvelle le jeton 5 minutes avant son expiration', async () => {
  const auth = fauxAuth()
  let horloge = 0
  const identifiants = creerFournisseurJetonSupabase(parametres({ fetch: auth.fetch, maintenant: () => horloge }))
  await identifiants()
  horloge = 54 * 60 * 1000  // 54 min : encore valable plus de 5 min
  assert.equal((await identifiants()).sessionToken, 'jwt-1')
  horloge = 56 * 60 * 1000  // 56 min : dans la marge, on renouvelle
  assert.equal((await identifiants()).sessionToken, 'jwt-2')
})

test('connexion refusée : erreur transitoire, retentée au prochain appel', async () => {
  let refuser = true
  const identifiants = creerFournisseurJetonSupabase(parametres({
    fetch: async () => (refuser ? { ok: false, status: 400 } : { ok: true, json: async () => ({ access_token: 'jwt', expires_in: 3600 }) })
  }))
  await assert.rejects(identifiants(), /HTTP 400/)
  refuser = false
  assert.equal((await identifiants()).sessionToken, 'jwt')
})

test('invalider() force une nouvelle connexion au prochain appel', async () => {
  const auth = fauxAuth()
  const identifiants = creerFournisseurJetonSupabase(parametres({ fetch: auth.fetch }))
  await identifiants()
  identifiants.invalider()
  assert.equal((await identifiants()).sessionToken, 'jwt-2')
})
