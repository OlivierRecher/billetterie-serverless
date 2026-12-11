'use strict'
// Adaptateur SORTANT « dépôt de billets » : PostgreSQL standard (driver pg), pas de SDK Supabase.
// Le rôle fn_billet ne peut qu'exécuter les trois fonctions du schéma « generation ».
const { Pool } = require('pg')

function creerDepotPostgres ({ connectionString, max = 3 }) {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000
  })
  pool.on('error', (err) => console.error('connexion Postgres perdue :', err.message))

  return {
    async billetAGenerer (id) {
      const { rows } = await pool.query('select generation.billet_a_generer($1) as billet', [id])
      return rows[0].billet
    },
    async billetGenere (id, chemin) {
      const { rows } = await pool.query('select generation.billet_genere($1, $2) as statut', [id, chemin])
      return rows[0].statut
    },
    async fichierSupprime (id) {
      const { rows } = await pool.query('select generation.fichier_supprime($1) as ok', [id])
      return rows[0].ok
    }
  }
}

module.exports = { creerDepotPostgres }
