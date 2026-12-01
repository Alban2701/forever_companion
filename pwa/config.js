/*
  Forever Companion - config.js
  Réglages de l'appli publiée, communs à tous les utilisateurs.

  defaultRelayUrl : adresse de VOTRE relais Cloudflare (relay/worker.js),
  par exemple "https://forever-relay.votre-nom.workers.dev".
  Une fois remplie, un nouvel utilisateur n'a plus rien à régler : il
  tape le nom de son perso et c'est tout, comme dans une appli publique.
  Laissée vide, l'appli demande l'adresse du relais au premier lancement.

  N'oubliez pas d'ajouter l'adresse de l'appli (https://alban2701.github.io)
  dans ALLOWED_ORIGINS sur Cloudflare.
*/

"use strict";

window.FOREVER_CONFIG = {
  defaultRelayUrl: "https://forever-relay.albangenta.workers.dev",
};
