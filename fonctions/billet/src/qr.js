'use strict'
const QRCode = require('qrcode')

// Même texte → mêmes octets : une génération rejouée produit un fichier identique.
const dessinerQrCode = (texte) =>
  QRCode.toBuffer(texte, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: 320 })

module.exports = { dessinerQrCode }
