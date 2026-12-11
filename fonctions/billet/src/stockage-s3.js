'use strict'
// Adaptateur SORTANT « stockage de billets » : protocole S3 standard.
// Supabase Storage le parle ; MinIO, Scaleway, OVHcloud ou AWS aussi : changer de
// fournisseur = changer S3_ENDPOINT et les clés, pas le code.
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3')

// identifiants : clés statiques { accessKeyId, secretAccessKey } ou fournisseur asynchrone
// (voir jeton-supabase.js). Le stockage ne sait pas d'où ils viennent.
function creerStockageS3 ({ endpoint, region, bucket, identifiants }) {
  const nouveauClient = () => new S3Client({
    endpoint,
    region,
    forcePathStyle: true,
    credentials: identifiants,
    // Les sommes de contrôle CRC par défaut du SDK ne sont pas comprises par tous les S3 compatibles.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED'
  })
  let s3 = nouveauClient()

  // Accès refusé avec des identifiants renouvelables : on les invalide et on réessaie UNE fois.
  // Sans risque : déposer ou supprimer le même objet deux fois donne le même résultat.
  async function envoyer (commande) {
    try {
      return await s3.send(commande)
    } catch (err) {
      const refus = [401, 403].includes(err.$metadata?.httpStatusCode)
      if (!refus || typeof identifiants?.invalider !== 'function') throw err
      identifiants.invalider()
      s3 = nouveauClient()
      return s3.send(commande)
    }
  }

  return {
    async deposer (chemin, octets, type) {
      await envoyer(new PutObjectCommand({ Bucket: bucket, Key: chemin, Body: octets, ContentType: type }))
    },
    async supprimer (chemin) {
      await envoyer(new DeleteObjectCommand({ Bucket: bucket, Key: chemin }))
    }
  }
}

module.exports = { creerStockageS3 }
