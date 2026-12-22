# Avancement — vue instrument (parité R01–R24)

Matrice : `docs/parite.md` (colonnes État = maquette, LIVE = vrai backend). Maquette : `docs/maquettes/vb440.html`.

## Fait
- Design Strata : jetons @strata/ui (clair / sombre), onglets à liseré d'accent, SubTabs, Segmented, Badge, menus ; vumètres aux couleurs Strata.
- Maquette validée (DEMO) : tous les onglets (Status, Network › Flows / Capture / Timing / Events, Packet Flow, Video, Audio, Ancillary), source déterministe.
- **Vue instrument dans Probe** (vue principale, remplace l'ancienne vue sonde) : `web/src/vb440/` (modules de la maquette, `DemoInstrument`), `web/src/vb440/live/` (LIVE / REPLAY).
  - Trois sources : LIVE par défaut ; DEMO (menu de provenance, toujours étiquetée DEMO) ; REPLAY (enregistrement JSON des mesures LIVE, lecture / pause / position).
  - LIVE : mesures du Core par flux et par chemin, PTP, captures pcap du serveur, journal, image et son en direct, scopes sur l'aperçu, sonie, données. Sans donnée : « – » ou vide. Mesure de plus de 3 s (Core muet, backend coupé) : grisée, « Stale n s ».
  - Point d'accroche des capacités : `web/src/vb440/live/capability.ts` (`capability(id, mode, runtime)`, `setCapabilitySource`).
- **Fidélité à la maquette** : coquille commune `vb440/Shell.tsx` (maquette et appli) ; LIVE = mêmes composants que la DEMO, valeurs réelles via `live/model.ts` / `live/session.ts`, donnée absente « – » dans la même case, instrument indisponible : même cadre, motif en infobulle.
- **DEMO retirée de l'appli** : la source DEMO ne sert qu'à la maquette et aux tests (`?mode=demo` avec `STRATA_PROBE_DEMO=1` côté serveur) ; LIVE par défaut, REPLAY gardé.
- **Mesures par paquet branchées** (analyseur passif, `live/feeds/`) : IAT, TTL, DSCP, source IP / MAC, PT (Flows), ST 2110-21 et horloges PTP voisines (Timing), nuages et écart entre chemins (Packet Flow), ANC, SR Live, Dolby ED2, S-ADM, JPEG XS, Canvas (dispositions sur le serveur), Widgets (module servi par Probe). Sans le matériel : « – » et le motif en infobulle.
- Backend : `src/instrument/` — `/api/instrument/flows` (intervalle et total, jauges sur fenêtre, provenance, instant), `/api/instrument/runtime`, `/api/instrument/captures` (AF_PACKET, pcap ns, stop, download, delete).

- **Retours 0.3.0** (`docs/regressions.md`) : coquille des applis Strata (barre du haut avec titre au centre — logo, nom, type —, horloge du serveur, thème, utilisateur ; rail Sonde / Mosaïque / Réglages) ; barre du bas = toutes les sources du Core, inactives comprises, avec leur type (2110, SDI, NDI, AES67, Mire, appli ; SRT / HLS / UDP / TS pour un flux réseau) ; vues pour toute source (Network › Flows : réception, SRT, TS ; Packet Flow « – » hors IP) ; EPG (Status › EPG, Ancillary › Data) ; Network › History, Audio › Spectrum, Status › Signal / Input réintégrés ; sans MXL, l'état du Core reste montré.

## Dernier test exécuté
- `cargo test --release` : 63 tests (compteurs intervalle / total, remise à zéro, bouclage RTP, changement de SSRC, doubles, absence de signal, cadences fractionnaires sans dérive, filtre BPF, pcap, capture réelle sur la boucle locale).
- `npm run test:e2e` (binaire release + faux Core + Chromium) : 68/68 — faux Core qui émet ses paquets en multicast sur `lo` (vidéo, son, ANC, Announce PTP), DEMO = maquette au pixel sur chaque écran (< 1 %, mesuré 0.00–0.02 %), géométrie LIVE = DEMO, LIVE mesuré sans chiffre DEMO, perte sur Secondary (Errors / Recovered), capture et pcap téléchargé, REPLAY d'un enregistrement, LIVE sans données, DEMO étiqueté, Core muet puis backend coupé → périmé (§7 scénario 8).

## Prochaine action
- Brancher le catalogue de capacités sur `setCapabilitySource` (options absentes, hors profil).
- LIVE : IAT / VRX / CMax / Path differential demandent l'arrivée de chaque paquet (Core ou capture continue).
- Banc réel : capture sur une interface noyau, PTP perdu puis retrouvé.

## Reprendre
```
cd web && npm run build && cd .. && CARGO_TARGET_DIR=../../../target cargo build --release
cd web && npm run test:e2e -- ../../../../target/release/strata-probe
npm run typecheck:maquettes && npm run maquette
```
Adresse : `#probe` (LIVE), `?mode=demo` (DEMO). Maquette : `?svc=mcr|xs|gen|st4 &tab= &sub= &open=<id>|none &full &at=<s> &paused &seed=<n>`.
