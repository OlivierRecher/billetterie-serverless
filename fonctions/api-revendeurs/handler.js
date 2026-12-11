'use strict'
// Adaptateur ENTRANT OpenFaaS : traduit l'événement HTTP pour l'API (src/api.js),
// qui ne dépend que du port « stock ».
const fs = require('fs')
const { creerApi } = require('./src/api')
const { creerStockPostgres } = require('./src/stock-postgres')

const lireSecret = (nom) => fs.readFileSync(`/var/openfaas/secrets/${nom}`, 'utf8').trim()

// Initialisation hors handler : un pool de connexions par instance, borné.
// 5 instances max × DB_POOL_MAX connexions : la base ne sature pas quand la fonction scale.
const api = creerApi({
  stock: creerStockPostgres({
    connectionString: lireSecret('billetterie-db-revendeurs'),
    max: Number(process.env.DB_POOL_MAX || 10)
  })
})

module.exports = async (event, context) => {
  const reponse = await api({
    methode: event.method,
    chemin: event.path,
    entetes: event.headers,
    requete: event.query,
    corps: event.body
  })
  return context
    .status(reponse.statut)
    .headers({ 'Content-Type': 'application/json', ...reponse.entetes })
    .succeed(reponse.corps)
}
