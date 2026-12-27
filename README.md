# Strata Probe

La sonde et le générateur de mire des serveurs Strata, en appli à part derrière le Core.

- **La sonde** : n'importe quelle source du serveur (entrée SDI, flux ST 2110 reçu ou envoyé,
  flux réseau, source NDI ou AES67, flux d'une autre appli) regardée et écoutée dans le
  navigateur, avec ses instruments : forme d'onde, vectorscope, vumètres calés sur le son
  entendu, sonie EBU R128, calage son / image canal par canal, réception IP (2022-7, débit,
  délai RTP), données annexes (timecode, sous-titres CEA-608, CEA-708 et télétexte OP-47, AFD), EPG des flux TS.
- **Le générateur de mire** : mires, cadran de synchro, bips calés, timecode ATC, sous-titres de
  test, incrustations placées à la souris ; vers une sortie SDI, un flux ST 2110 envoyé, une
  source NDI ou un flux MXL.

## Comment elle s'insère

Probe suit le contrat des applis du Core (`docs/APPLIS.md` du dépôt Strata-Core) :

- elle écoute sur `STRATA_APP_BIND` (port 8130), le Core la relaie sur `probe.<serveur>` et dit
  qui est connecté (`X-Strata-*`) ;
- elle demande au Core la liste des sources et leur état (`/api/sources`), le matériel partagé
  (`/api/hardware/shared`) et lit images, son et données en **MXL** ;
- pour le NDI, elle crée sa source chez le Core (`/api/hardware/ndi/app/outputs`).

Le Core reçoit et envoie tout (SDI, ST 2110, NDI, flux réseau) : Probe ne touche jamais le réseau
ni les cartes.

## Ce que la sonde compte dans un flux

Core 0.5.153 au moins : MXL garde 500 ms de chaque flux, et la sonde lit la taille de l'anneau
dans le flux (elle ne suppose ni 200 ni 500 ms).

- L'analyse regarde chaque image derrière la tête du flux : une image que l'écrivain a laissée
  vide (un grain sauté, ce qu'une sortie du Core répète) est comptée. Dans l'état d'une source
  (`/api/analyze/state`), `fluidity` : `holes` (images vides), `skipped` (images pas regardées : la sonde
  a pris plus de retard que l'anneau), `underruns` (sauts de la lecture du son, plus de 400 ms de
  retard) ; `live` (quand l'image en direct est regardée) : `repeated`, `underruns` (images
  envoyées sans leur son), `skipped` (recalages). « Images vides » est montré avec les mesures de
  l'image.

## Droits

Tous ceux qui ouvrent Probe voient les sources et les mesures. Le reste a chacun son droit, donné
groupe par groupe dans le Core (`[[rights]]` de `strata-app.toml`, `src/user.rs`) : écouter, remettre
les compteurs à zéro, ranger les sources et leurs alarmes, lancer une capture (et arrêter ou supprimer
les siennes), télécharger une capture, arrêter et supprimer celles des autres, piloter le générateur.
Sans le droit d'écouter, l'image en direct part sans son. Les réglages (dans le Core) et le lien du
retour dans Routage : les administrateurs.

## Développer

```bash
cd web && npm ci && npm run build && cd ..
STRATA_PROBE_DEV=1 STRATA_CORE_URL=http://127.0.0.1:8080 cargo run --release
```

`STRATA_PROBE_DEV=1` : sans le Core devant, Probe se croit ouverte par un administrateur.
`STRATA_MXL_LIB` / `STRATA_MXL_DOMAIN` : une autre bibliothèque ou un autre domaine MXL.

## Publier

*Actions › Release › Run workflow* avec la version (`0.1.0`), ou une étiquette `v0.1.0`. La
release contient `probe-<version>-linux-x86_64.tar.gz`, `release.json` et `SHA256SUMS` : le Core
l'installe depuis *Réglages › Bibliothèque › Installer une appli* (dépôt `DamienP2/StrataApp-Probe`).
