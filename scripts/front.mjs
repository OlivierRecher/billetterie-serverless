// Sert le dossier web/ sur http://127.0.0.1:5173 (aucune dépendance, aucun build).
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'

const RACINE = new URL('../web/', import.meta.url).pathname
const PORT = Number(process.env.PORT || 5173)
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }

if (!existsSync(join(RACINE, 'config.js'))) {
  console.error('web/config.js absent : lance d\'abord « npm run installer ».')
  process.exit(1)
}

createServer(async (req, res) => {
  const chemin = normalize(join(RACINE, decodeURIComponent(new URL(req.url, 'http://x').pathname)))
  const fichier = chemin.endsWith(sep) ? join(chemin, 'index.html') : chemin
  if (!fichier.startsWith(RACINE)) return res.writeHead(403).end()
  try {
    const contenu = await readFile(fichier)
    res.writeHead(200, { 'Content-Type': TYPES[extname(fichier)] || 'application/octet-stream', 'Cache-Control': 'no-store' })
    res.end(contenu)
  } catch {
    res.writeHead(404).end('introuvable')
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Front : http://127.0.0.1:${PORT}`))
