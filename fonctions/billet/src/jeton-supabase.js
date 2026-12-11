'use strict'
// Adaptateur « identifiants S3 » pour Supabase Storage, en mode jeton de session.
//
// Plutôt que les clés S3 du projet (qui ouvrent tous les buckets et contournent les règles
// de stockage), la fonction se connecte avec un COMPTE DE SERVICE dédié et présente son JWT
// comme jeton de session S3. Les politiques de storage.objects ne lui ouvrent que le
// bucket « billets ». Le SDK AWS rappelle ce fournisseur avant l'expiration du jeton.
//
// C'est la seule pièce propre à Supabase : avec MinIO ou un S3 classique, on la remplace
// par des clés statiques limitées par une politique IAM, sans toucher au reste.

const MARGE_MS = 5 * 60 * 1000  // on renouvelle 5 minutes avant l'expiration

function creerFournisseurJetonSupabase ({ urlAuth, cleApi, email, motDePasse, accessKeyId, secretAccessKey, fetch = globalThis.fetch, maintenant = Date.now }) {
  let jeton = null
  let enCours = null

  async function seConnecter () {
    const res = await fetch(`${urlAuth}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: cleApi, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: motDePasse }),
      signal: AbortSignal.timeout(5000)
    })
    if (!res.ok) throw new Error(`connexion du compte de service refusée : HTTP ${res.status}`)
    const corps = await res.json()
    return { valeur: corps.access_token, expireLe: maintenant() + corps.expires_in * 1000 }
  }

  // Fournisseur au format du SDK AWS v3 : appelé à la demande, une seule connexion à la fois.
  async function identifiants () {
    if (!jeton || jeton.expireLe - MARGE_MS <= maintenant()) {
      enCours ??= seConnecter().finally(() => { enCours = null })
      jeton = await enCours
    }
    return {
      accessKeyId,
      secretAccessKey,
      sessionToken: jeton.valeur,
      expiration: new Date(jeton.expireLe - MARGE_MS)
    }
  }

  // Le stockage a refusé le jeton (compte recréé, clé de signature changée…) : on l'oublie.
  identifiants.invalider = () => { jeton = null }
  return identifiants
}

module.exports = { creerFournisseurJetonSupabase }
