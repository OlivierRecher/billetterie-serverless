'use strict'
// Adaptateur SORTANT « stock » : PostgreSQL standard (driver pg), pas de SDK Supabase.
// Le rôle fn_revendeurs n'a accès à AUCUNE table : il ne peut qu'exécuter les
// fonctions du schéma « revendeurs », qui appliquent la règle de stock commune.
const { Pool } = require('pg')

function creerStockPostgres ({ connectionString, max = 10 }) {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000
  })
  pool.on('error', (err) => console.error('connexion Postgres perdue :', err.message))

  const appeler = async (sql, valeurs) => (await pool.query(sql, valeurs)).rows[0].r

  return {
    evenements: (cle) => appeler('select revendeurs.evenements($1) as r', [cle]),
    reserver: (cle, evenement, idempotence) => appeler('select revendeurs.reserver($1, $2, $3) as r', [cle, evenement, idempotence]),
    confirmer: (cle, reservation) => appeler('select revendeurs.confirmer($1, $2) as r', [cle, reservation]),
    annuler: (cle, reservation) => appeler('select revendeurs.annuler($1, $2) as r', [cle, reservation]),
    ventes: (cle, evenement) => appeler('select revendeurs.ventes($1, $2) as r', [cle, evenement])
  }
}

module.exports = { creerStockPostgres }
