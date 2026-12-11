// Front de la billetterie : il parle DIRECTEMENT à Supabase avec le JWT de l'utilisateur.
// Il n'applique aucune règle de sécurité : masquer un bouton n'est qu'un confort,
// c'est la base (RLS, droits, fonctions) qui autorise ou refuse.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.120.0'
import { SUPABASE_URL, SUPABASE_CLE_PUBLIQUE } from './config.js'

const supabase = createClient(SUPABASE_URL, SUPABASE_CLE_PUBLIQUE)

const $ = (id) => document.getElementById(id)
const etat = {
  session: null,
  role: null,
  evenements: new Map(),
  mesReservations: [],
  evenementSuivi: null,
  canal: null
}

// ---------------------------------------------------------------------------
// Utilitaires d'affichage (DOM construit élément par élément : pas d'innerHTML)
// ---------------------------------------------------------------------------
function el (balise, proprietes = {}, ...enfants) {
  const noeud = document.createElement(balise)
  for (const [cle, valeur] of Object.entries(proprietes)) {
    if (cle.startsWith('on')) noeud.addEventListener(cle.slice(2), valeur)
    else if (cle === 'dataset') Object.assign(noeud.dataset, valeur)
    else if (valeur !== undefined && valeur !== false) noeud[cle] = valeur
  }
  noeud.append(...enfants.filter((e) => e !== null && e !== undefined && e !== false))
  return noeud
}

const dateLongue = (iso) => new Date(iso).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })
const versChampDate = (iso) => {
  const d = new Date(iso)
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
const plusTard = (fn, ms = 150) => { let t; return () => { clearTimeout(t); t = setTimeout(fn, ms) } }

const MESSAGES = {
  complet: 'Complet : il ne reste plus aucune place.',
  deja_reserve: 'Vous avez déjà une place pour cet événement.',
  reservation_expiree: 'Délai de 10 minutes dépassé : la place a été remise en vente.',
  evenement_passe: 'Cet événement est déjà passé.',
  evenement_inconnu: 'Événement introuvable.',
  reserve_aux_participants: 'Seuls les participants peuvent réserver.',
  reservation_inconnue: 'Réservation introuvable.',
  reservation_annulee: 'Cette réservation est annulée.'
}
const libelle = (erreur) => MESSAGES[erreur?.message] || erreur?.message || 'erreur inconnue'

function message (texte, ok = false) {
  $('message').textContent = texte
  $('message').classList.toggle('ok', ok)
}

// ---------------------------------------------------------------------------
// Authentification
// ---------------------------------------------------------------------------
function lireFormulaire (evenement) {
  evenement.preventDefault()
  return Object.fromEntries(new FormData(evenement.target))
}

$('form-inscription').addEventListener('submit', async (e) => {
  const { email, password, role } = lireFormulaire(e)
  // Le rôle part dans user_metadata ; un trigger le fige dans public.profils.
  const { error } = await supabase.auth.signUp({ email, password, options: { data: { role } } })
  message(error ? `Inscription refusée : ${error.message}` : 'Compte créé.', !error)
})

$('form-connexion').addEventListener('submit', async (e) => {
  const { email, password } = lireFormulaire(e)
  const { error } = await supabase.auth.signInWithPassword({ email, password })
  message(error ? `Connexion refusée : ${error.message}` : '')
})

$('deconnexion').addEventListener('click', () => supabase.auth.signOut())

supabase.auth.onAuthStateChange((evenement, session) => {
  // On sort du callback avant d'appeler Supabase (recommandation du SDK).
  if (evenement === 'TOKEN_REFRESHED') return
  setTimeout(() => demarrer(session), 0)
})

async function demarrer (session) {
  etat.session = session
  $('vue-connexion').hidden = Boolean(session)
  $('vue-application').hidden = !session
  $('session').hidden = !session
  if (etat.canal) { supabase.removeChannel(etat.canal); etat.canal = null }
  if (!session) { etat.role = null; return }

  const { data: role } = await supabase.rpc('mon_role')
  etat.role = role
  $('email').textContent = session.user.email
  $('role').textContent = role
  $('zone-organisateur').hidden = role !== 'organisateur'
  $('zone-participant').hidden = role !== 'participant'
  $('zone-reservations-organisateur').hidden = true

  await chargerEvenements()
  if (role === 'participant') await chargerMesBillets()
  ecouterEnDirect()
}

// ---------------------------------------------------------------------------
// Événements et places restantes (en direct)
// ---------------------------------------------------------------------------
async function chargerEvenements () {
  const { data, error } = await supabase
    .from('evenements')
    .select('id, titre, debut, lieu, capacite, places_restantes, organisateur_id')
    .gte('debut', new Date().toISOString())
    .order('debut')
  if (error) return message(error.message)
  etat.evenements = new Map(data.map((e) => [e.id, e]))
  afficherEvenements()
}

function majEvenement ({ eventType, new: nouveau }) {
  if (!nouveau?.id) return
  const avant = etat.evenements.get(nouveau.id)
  if (new Date(nouveau.debut) < new Date()) etat.evenements.delete(nouveau.id)
  else etat.evenements.set(nouveau.id, nouveau)
  afficherEvenements(avant && avant.places_restantes !== nouveau.places_restantes ? nouveau.id : null)
  if (eventType === 'UPDATE' && etat.evenementSuivi === nouveau.id) chargerReservationsOrganisateur()
}

function afficherEvenements (idModifie = null) {
  const actives = new Set(etat.mesReservations
    .filter((r) => ['en_attente', 'confirmee'].includes(r.statut))
    .map((r) => r.evenement.id))
  const lignes = [...etat.evenements.values()]
    .sort((a, b) => new Date(a.debut) - new Date(b.debut))
    .map((e) => {
      const places = el('td', { className: e.places_restantes === 0 ? 'complet' : '' },
        e.places_restantes === 0 ? 'complet' : `${e.places_restantes} / ${e.capacite}`)
      if (e.id === idModifie) places.classList.add('flash')

      const actions = el('td')
      if (etat.role === 'participant') {
        actions.append(el('button', {
          type: 'button',
          disabled: e.places_restantes === 0 || actives.has(e.id),
          textContent: actives.has(e.id) ? 'Réservé' : 'Réserver',
          onclick: () => reserver(e.id)
        }))
      }
      if (etat.role === 'organisateur' && e.organisateur_id === etat.session.user.id) {
        actions.append(
          el('button', { type: 'button', textContent: 'Modifier', onclick: () => editer(e) }), ' ',
          el('button', { type: 'button', textContent: 'Réservations', onclick: () => suivreReservations(e) })
        )
      }
      return el('tr', {}, el('td', {}, dateLongue(e.debut)), el('td', {}, e.titre), el('td', {}, e.lieu), places, actions)
    })
  $('evenements').replaceChildren(...(lignes.length ? lignes : [el('tr', {}, el('td', { colSpan: 5 }, 'Aucun événement à venir.'))]))
}

// ---------------------------------------------------------------------------
// Participant : réserver, confirmer, annuler, voir ses billets
// ---------------------------------------------------------------------------

// Une clé d'idempotence par tentative : si la réponse se perd (réseau), un nouveau clic
// renvoie la MÊME demande et la base répond avec la même réservation, sans prendre une 2e place.
const clesEnCours = new Map()

async function reserver (evenementId) {
  const cle = clesEnCours.get(evenementId) ?? crypto.randomUUID()
  clesEnCours.set(evenementId, cle)
  const { data, error } = await supabase.rpc('reserver', { p_evenement: evenementId, p_cle: cle })
  const panneReseau = error && !error.code
  if (!panneReseau) clesEnCours.delete(evenementId)
  if (error) return message(panneReseau ? 'Réseau indisponible : cliquez à nouveau, la même demande sera renvoyée.' : libelle(error))
  message(data.rejouee ? 'Demande déjà prise en compte.' : 'Place bloquée 10 minutes : confirmez-la dans « Mes billets ».', true)
  await chargerMesBillets()
}

async function confirmer (reservationId) {
  const { error } = await supabase.rpc('confirmer_reservation', { p_reservation: reservationId })
  message(error ? libelle(error) : 'Réservation confirmée : votre billet est en cours de génération.', !error)
  await chargerMesBillets()
}

async function annuler (reservationId) {
  if (!window.confirm('Annuler cette réservation ? La place sera remise en vente.')) return
  const { error } = await supabase.rpc('annuler_reservation', { p_reservation: reservationId })
  message(error ? libelle(error) : 'Réservation annulée.', !error)
  await chargerMesBillets()
}

async function chargerMesBillets () {
  if (etat.role !== 'participant') return
  const { data, error } = await supabase
    .from('reservations')
    .select('id, statut, expire_le, cree_le, evenement:evenements(id, titre, debut, lieu), billet:billets(statut, chemin, code)')
    .order('cree_le', { ascending: false })
  if (error) return message(error.message)
  etat.mesReservations = data
  afficherMesBillets()
  afficherEvenements()
}
const chargerMesBilletsPlusTard = plusTard(chargerMesBillets)

// URL signées (bucket privé), mises en cache jusqu'à peu avant leur expiration.
const urlsSignees = new Map()
async function urlSignee (chemin) {
  const enCache = urlsSignees.get(chemin)
  if (enCache && enCache.expire > Date.now()) return enCache.url
  const { data, error } = await supabase.storage.from('billets').createSignedUrl(chemin, 600)
  if (error) throw error
  urlsSignees.set(chemin, { url: data.signedUrl, expire: Date.now() + 540e3 })
  return data.signedUrl
}

const LIBELLES_BILLET = {
  en_generation: 'Billet en cours de génération…',
  pret: 'Billet prêt',
  annule: 'Billet annulé',
  echec: 'Génération en échec : elle sera relancée.'
}

function carteBillet (r) {
  const terminee = r.statut === 'annulee' || r.statut === 'expiree'
  const carte = el('article', { className: `billet ${terminee ? 'terminee' : ''}` },
    el('strong', {}, r.evenement.titre),
    el('span', {}, `${dateLongue(r.evenement.debut)} · ${r.evenement.lieu}`),
    el('span', {}, 'Réservation : ', el('span', { className: `badge ${r.statut}` }, r.statut.replace('_', ' ')))
  )

  if (r.statut === 'en_attente') {
    carte.append(
      el('span', {}, 'À confirmer avant : ', el('strong', { dataset: { expire: r.expire_le } }, '…')),
      el('div', { className: 'actions' },
        el('button', { type: 'button', textContent: 'Confirmer', onclick: () => confirmer(r.id) }),
        el('button', { type: 'button', textContent: 'Annuler', onclick: () => annuler(r.id) }))
    )
  }

  if (r.statut === 'confirmee' && r.billet) {
    carte.append(el('span', {}, 'Billet : ', el('span', { className: `badge ${r.billet.statut}` }, LIBELLES_BILLET[r.billet.statut])))
    if (r.billet.statut === 'pret') {
      const image = el('img', { alt: `QR code du billet ${r.billet.code}` })
      urlSignee(r.billet.chemin).then((url) => { image.src = url }).catch((err) => message(err.message))
      carte.append(image, el('code', {}, r.billet.code))
    }
    carte.append(el('div', { className: 'actions' },
      el('button', { type: 'button', textContent: 'Annuler', onclick: () => annuler(r.id) })))
  }
  return carte
}

function afficherMesBillets () {
  const cartes = etat.mesReservations.map(carteBillet)
  $('mes-billets').replaceChildren(...(cartes.length ? cartes : [el('p', {}, 'Aucune réservation pour l\'instant.')]))
  majComptesARebours()
}

function majComptesARebours () {
  for (const noeud of document.querySelectorAll('[data-expire]')) {
    const restant = new Date(noeud.dataset.expire) - Date.now()
    noeud.textContent = restant <= 0
      ? 'délai dépassé, la place est remise en vente'
      : `${Math.floor(restant / 60000)} min ${String(Math.floor(restant / 1000) % 60).padStart(2, '0')} s`
  }
}
setInterval(majComptesARebours, 1000)

// ---------------------------------------------------------------------------
// Organisateur : créer, modifier, suivre les réservations par canal
// ---------------------------------------------------------------------------
$('form-evenement').addEventListener('submit', async (e) => {
  const { evenement_id: id, titre, debut, lieu, capacite } = lireFormulaire(e)
  const valeurs = { titre, lieu, debut: new Date(debut).toISOString(), capacite: Number(capacite) }
  const requete = id
    ? supabase.from('evenements').update(valeurs).eq('id', id).select()
    : supabase.from('evenements').insert(valeurs).select()
  const { data, error } = await requete
  if (error) {
    return message(error.message.includes('jauge_respectee')
      ? 'Capacité refusée : elle est inférieure aux places déjà prises.'
      : `Enregistrement refusé : ${error.message}`)
  }
  if (!data.length) return message('Modification refusée.')
  message(id ? 'Événement modifié.' : 'Événement créé.', true)
  terminerEdition()
})

function editer (evenement) {
  const champs = $('form-evenement').elements
  champs.evenement_id.value = evenement.id
  champs.titre.value = evenement.titre
  champs.debut.value = versChampDate(evenement.debut)
  champs.lieu.value = evenement.lieu
  champs.capacite.value = evenement.capacite
  $('titre-form-evenement').textContent = `Modifier « ${evenement.titre} »`
  $('annuler-edition').hidden = false
  $('form-evenement').scrollIntoView({ behavior: 'smooth' })
}

function terminerEdition () {
  $('form-evenement').reset()
  $('form-evenement').elements.evenement_id.value = ''
  $('titre-form-evenement').textContent = 'Nouvel événement'
  $('annuler-edition').hidden = true
}
$('annuler-edition').addEventListener('click', terminerEdition)

function suivreReservations (evenement) {
  etat.evenementSuivi = evenement.id
  $('titre-reservations').textContent = evenement.titre
  $('zone-reservations-organisateur').hidden = false
  chargerReservationsOrganisateur()
}

async function chargerReservationsOrganisateur () {
  const id = etat.evenementSuivi
  if (!id) return
  const [canaux, reservations] = await Promise.all([
    supabase.from('ventes_par_canal').select('*').eq('evenement_id', id).order('canal_id'),
    supabase.from('reservations')
      .select('id, statut, cree_le, canal_id, participant:profils(email)')
      .eq('evenement_id', id)
      .order('cree_le', { ascending: false })
      .limit(500)
  ])
  if (canaux.error || reservations.error) return message((canaux.error || reservations.error).message)

  $('ventes-par-canal').replaceChildren(...canaux.data.map((c) => el('tr', {},
    el('td', {}, c.canal_id), el('td', {}, String(c.en_attente)), el('td', {}, String(c.confirmees)),
    el('td', {}, String(c.annulees)), el('td', {}, String(c.expirees)))))
  $('reservations-organisateur').replaceChildren(...reservations.data.map((r) => el('tr', {},
    el('td', {}, dateLongue(r.cree_le)),
    el('td', {}, r.canal_id),
    el('td', {}, r.participant?.email ?? '— (vente revendeur)'),
    el('td', {}, el('span', { className: `badge ${r.statut}` }, r.statut)))))
}
const chargerReservationsOrganisateurPlusTard = plusTard(chargerReservationsOrganisateur, 300)

// ---------------------------------------------------------------------------
// Temps réel : Realtime applique la RLS de l'abonné, chacun ne reçoit que ce qu'il peut lire.
// ---------------------------------------------------------------------------
function ecouterEnDirect () {
  etat.canal = supabase
    .channel('billetterie')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'evenements' }, majEvenement)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'reservations' }, () => {
      chargerMesBilletsPlusTard()
      chargerReservationsOrganisateurPlusTard()
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'billets' }, chargerMesBilletsPlusTard)
    .subscribe()
}
