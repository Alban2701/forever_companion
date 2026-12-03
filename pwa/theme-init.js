/*
  Forever Companion - theme-init.js
  Thème choisi dans les réglages (sombre / clair), posé AVANT l'affichage
  pour éviter un éclair de l'autre thème. Sans choix : celui du système.
  Ce petit script était écrit directement dans index.html ; il est dans
  un fichier à part pour que la politique de sécurité (CSP, voir
  index.html) puisse interdire tout script écrit dans la page.
*/
try {
  var t = localStorage.getItem("foreverCompanion:theme");
  if (t === "dark" || t === "light") document.documentElement.dataset.theme = t;
} catch (e) { /* navigation privée : thème du système */ }
