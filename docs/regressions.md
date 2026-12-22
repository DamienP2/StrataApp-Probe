# Régressions : ancienne sonde (f4914a1) → vue instrument (0.3.0) → `claude/probe-retours`

État : **gardé** (présent en 0.3.0), **réintégré** (perdu en 0.3.0, remis ici), **remplacé** (même fonction, autre forme).

## Coquille

| Fonction | Ancienne place | Nouvelle place | État |
|---|---|---|---|
| Barre du haut Strata : « Strata Probe », titre au centre (logo, nom, type de la source) | `App.tsx` (`TopBar`, `.pb-title`) | `vb440/Shell.tsx` (`ShellTitle`), maquette comprise | réintégré |
| Horloge du serveur (nom du serveur) | barre du haut | barre du haut ; la provenance (DEMO, REPLAY, Stale) s'y affiche hors direct, son menu (source des mesures, enregistrement, profil) au clic | réintégré |
| Thème clair / sombre | barre du haut | barre du haut | gardé |
| Menu utilisateur (`UserMenu` : nom, rôle, déconnexion) | barre du haut | barre du haut | réintégré |
| Rail des vues à gauche : Sonde, Mosaïque, Réglages (dans Strata Core) | `App.tsx` (`.pb-rail`) | `vb440/Shell.tsx` (`Rail`), maquette comprise | réintégré |
| Avertissement « MXL n'est pas disponible » | bandeau sous la barre | icône d'alerte dans la barre du haut (motif au survol) | remplacé |
| Barre des sources en bas : toutes les sources | sources suivies (« + » pour en ajouter) | toutes les sources du Core, inactives comprises (point gris) ; défilement, types en onglets | réintégré |
| Barre des sources : type de la source (2110, SDI, NDI, AES67, mire, appli) | `<small>` après le nom | `<small>` après le nom ; flux réseau précisé : SRT, HLS, UDP, TS | réintégré |
| Barre des sources : logo, voyant de défaut, glisser pour ranger, alarme au Core (clic droit) | barre du bas | barre du bas | gardé |
| Ajouter / retirer une source suivie (« + », « Retirer ») | barre du bas | sans objet : toutes les sources y sont, Probe n'est plus dans Core › Routage | remplacé |
| Analyse continue et alarmes au Core des sources suivies | réglages `pinned` | réglage `alarms` : clic droit › Alarme au Core (les sources reliées d'avant le restent) | remplacé |
| Mosaïque (tuiles, 2/3/4 colonnes, filtre en défaut, écoute) | rail › Mosaïque | rail › Mosaïque, toutes les sources ; seules les actives à l'écran sont analysées ; sans MXL, tuiles avec le format du Core | gardé |
| Largeur de l'image réglable (poignée) | entre image et onglets | plein écran du moniteur (disposition de la maquette fixe) | remplacé |

## Image et son

| Fonction | Ancienne place | Nouvelle place | État |
|---|---|---|---|
| Bandeau VIDÉO / SON / ANC (transport, format, courbe, espace couleur) | au-dessus de l'image | en-tête du moniteur ; type de la source (SDI, NDI, SRT…) et format de la réception | gardé |
| T.Map, F.Color, LUT, CC, plein écran | outils de l'image | outils du moniteur | gardé |
| Sous-titres et timecode incrustés | image | moniteur | gardé |
| « Réception en cours » / « Non connecté » | panneau sur l'image | texte du moniteur sans signal | réintégré |
| Vumètres (grand format sans image) | image / Signal | moniteur, Audio › Meters | gardé |
| Écoute : DIM, muet, volume, solo | barre d'écoute | barre d'écoute (solo dans Audio › Meters) | gardé |
| Waveform, vectorscope (Y, YCbCr, RGB) | Signal › Vidéo | Video › Waveform, Vectorscope (+ Diamond, CIE, HDR) | gardé |
| Format, luma, hors gamut, gel, noir, images vides | Signal › Vidéo | Status › Signal | réintégré |
| Sonie M / S / I / LRA / crête vraie, courbe | Signal › Audio | Audio › Meters (Loudness) ; I, LRA, crête vraie, synchro AV, canaux muets dans Status › Signal | gardé |
| Reset de la sonie (sur le serveur) | Signal › Audio | Audio › Meters › Reset (remet aussi la mesure de Probe) | réintégré |
| Synchro AV | Signal, mesures clés | Video › AV Sync, Status › Signal | gardé |
| Phase (goniomètre, corrélation) | Signal | Audio › Spectrum (et Room) | réintégré |
| Spectre 1/3 d'octave | Signal | Audio › Spectrum | réintégré |
| Mesures clés sous l'image (sonie, perte, débit, aller-retour SRT, images répétées) | sous l'image | Status › Signal / Input, Network › Flows | remplacé |
| Bandeau d'état (OK / Alerte / Défaut, cause, depuis) | en tête | Status › Alarms, voyants des onglets et de la barre du bas | remplacé |
| Voyant de défaut sur chaque onglet | onglets | onglets Status, Network, Video, Audio | réintégré |

## Transport, données, historique

| Fonction | Ancienne place | Nouvelle place | État |
|---|---|---|---|
| IP 2110 : jambes A / B, pertes, débits, PTP | Transport | Network › Flows, Timing, Packet Flow, Status | gardé |
| Réception SDI / NDI (format, images/s, reçues, répétées, canaux) | Transport › Entrée | Network › Flows, Status › Input | réintégré |
| Lien SRT (aller-retour, latence, débit, pertes, courbes) | Transport | Network › Flows (flux réseau) | gardé |
| Flux TS : PAT / PMT / SDT, PIDs et débits, TR 101 290 (CC…) | Transport | Network › Flows (flux réseau) | gardé |
| Flux réseau : état, réserve, décodeur, relances | Transport | Status › Input | réintégré |
| EPG (programme en cours, suivant, service, fournisseur — DVB EIT) | Données | Status › EPG, Ancillary › Data | réintégré |
| Données : timecode ATC, CEA-608, AFD, SCTE 104 (toute source) | Données | Ancillary › Data | réintégré |
| Paquets ANC ST 291 (2110-40) | — | Ancillary › Packets | gardé (nouveau en 0.3.0) |
| Frise 1 h / 6 h / 24 h (image, son, AV, réseau, PTP), courbes, curseur | Historique | Network › History | réintégré |
| Journal des événements | Historique | Network › Events, Network › History | gardé |
| Export CSV du journal | Historique | Network › History | réintégré |
| Vue Packet Flow d'une source sans flux IP | — | « – », motif au survol, même géométrie | nouveau |
| Sans MXL : état de la source donné par le Core (réception, flux, EPG) | — | `/api/analyze/state`, `/api/analyze/overview` | nouveau |
