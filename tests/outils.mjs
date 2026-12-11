// Outils communs aux tests et au test de charge.
// Les clés sont lues dans « supabase status » au lancement : aucune n'est écrite dans le dépôt.
import { createHash, createHmac, randomUUID } from 'node:crypto'
import pg from 'pg'
import { createClient } from '@supabase/supabase-js'
import { lireSecrets, lireStatutSupabase } from '../scripts/local.mjs'

export { lireSecrets }
export const env = lireStatutSupabase()
export const URL_API = env.API_URL
export const CLE_PUBLIQUE = env.PUBLISHABLE_KEY || env.ANON_KEY
const CLE_SECRETE = env.SECRET_KEY || env.SERVICE_ROLE_KEY

export const GATEWAY = process.env.GATEWAY_URL || 'http://127.0.0.1:8080'
export const API_REVENDEURS = `${GATEWAY}/function/api-revendeurs`

const sansSession = { auth: { persistSession: false, autoRefreshToken: false } }

// Administrateur : uniquement pour PRÉPARER les tests (créer des comptes, lire l'état final).
export const admin = createClient(URL_API, CLE_SECRETE, sansSession)
export const anonyme = () => createClient(URL_API, CLE_PUBLIQUE, sansSession)

// Accès SQL superutilisateur local (vérifications et simulation du temps qui passe).
export const db = new pg.Pool({ connectionString: env.DB_URL, max: 5 })

export const MOT_DE_PASSE = 'billetterie-tp-2026'
export const suffixe = () => randomUUID().slice(0, 8)

export async function creerCompte (email, role) {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: MOT_DE_PASSE,
    email_confirm: true,
    user_metadata: { role }
  })
  if (error) throw new Error(`création de ${email} : ${error.message}`)
  return data.user.id
}

export async function connecter (email) {
  const client = anonyme()
  const { data, error } = await client.auth.signInWithPassword({ email, password: MOT_DE_PASSE })
  if (error) throw new Error(`connexion de ${email} : ${error.message}`)
  return { client, id: data.user.id, jwt: data.session.access_token, email }
}

// Jeton d'un utilisateur existant, signé avec le secret JWT LOCAL (lu dans « supabase status »),
// comme le ferait Auth. Réservé au test de charge : il lui faut des dizaines de participants,
// et la limite d'Auth (30 connexions par 5 minutes et par IP) est laissée à sa valeur par défaut.
// Les autres tests passent par de vraies connexions.
export function jetonDeTest ({ id, email }) {
  const base64 = (objet) => Buffer.from(JSON.stringify(objet)).toString('base64url')
  const maintenant = Math.floor(Date.now() / 1000)
  const entete = base64({ alg: 'HS256', typ: 'JWT' })
  const contenu = base64({
    sub: id, email, role: 'authenticated', aud: 'authenticated',
    iat: maintenant, exp: maintenant + 3600, app_metadata: { provider: 'email' }
  })
  const signature = createHmac('sha256', env.JWT_SECRET).update(`${entete}.${contenu}`).digest('base64url')
  return `${entete}.${contenu}.${signature}`
}

export async function utilisateur (prefixe, role) {
  const email = `${prefixe}-${suffixe()}@test.local`
  await creerCompte(email, role)
  return connecter(email)
}

export async function creerEvenement (organisateur, { titre = 'Concert test', capacite = 10, dansJours = 30, lieu = 'Salle des fêtes' } = {}) {
  const debut = new Date(Date.now() + dansJours * 86400e3).toISOString()
  const { data, error } = await organisateur.client
    .from('evenements').insert({ titre, debut, lieu, capacite }).select().single()
  if (error) throw new Error(`création d'événement : ${error.message}`)
  return data
}

// Appel HTTP à l'API des revendeurs (fonction OpenFaaS).
export async function appelRevendeur (cleApi, methode, chemin, { corps, cleIdempotence, signal } = {}) {
  const entetes = { 'X-Api-Key': cleApi }
  if (corps) entetes['Content-Type'] = 'application/json'
  if (cleIdempotence) entetes['Idempotency-Key'] = cleIdempotence
  const res = await fetch(`${API_REVENDEURS}${chemin}`, {
    method: methode,
    headers: entetes,
    body: corps ? JSON.stringify(corps) : undefined,
    signal
  })
  const texte = await res.text()
  let json = null
  try { json = JSON.parse(texte) } catch { json = { brut: texte } }
  return { statut: res.status, corps: json, rejouee: res.headers.get('idempotent-replayed') === 'true' }
}

export const empreinte = (cle) => createHash('sha256').update(cle).digest('hex')
export const attendre = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function attendreQue (description, condition, { delaiMs = 60000, pasMs = 500 } = {}) {
  const fin = Date.now() + delaiMs
  while (Date.now() < fin) {
    const resultat = await condition()
    if (resultat) return resultat
    await attendre(pasMs)
  }
  throw new Error(`délai dépassé : ${description}`)
}

let reussis = 0
let rates = 0

export function verifier (description, condition, detail = '') {
  if (condition) {
    reussis++
    console.log(`  ✅ ${description}`)
  } else {
    rates++
    console.log(`  ❌ ${description} ${detail}`)
  }
}

export function section (titre) {
  console.log(`\n== ${titre}`)
}

export async function bilan () {
  console.log(`\n${reussis} vérifications réussies, ${rates} échouées`)
  await db.end()
  process.exit(rates > 0 ? 1 : 0)
}
