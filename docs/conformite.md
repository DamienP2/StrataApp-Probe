# Conformité au contrat technique (catalogue de capacités)

Source unique : `catalog/vb440.catalog.json` (version 1.0.0), validé par `catalog/vb440.catalog.schema.json`. Consommé par l'interface (`web/src/probe/caps/`, import JSON) et par le serveur (`src/caps/`, `include_str!` + serde `deny_unknown_fields`). Fixtures communes : `catalog/fixtures/*.json`, jouées par les deux implémentations (mêmes statuts, mêmes codes de motif, mêmes preuves).

Légende résultat : **OK** = test automatique passant (logique) ; **ouvert** = non vérifiable sans équipement ou sans document. Aucune ligne n'atteste une performance LIVE : celles-ci exigent un banc. Le statut JT-NM Tested ou IPMX du produit de référence ne se transmet pas.

Équipement : « — » = aucun (test logique) ; « banc » = essai physique requis, non exécuté.

## Exigences

| # | Exigence (§) | Profil | Preuve documentaire | Code | Test | Résultat | Équipement | Écart |
|---|---|---|---|---|---|---|---|---|
| C1 | Catalogue versionné, typé, validé par schéma (§1) | les deux | contrat §1 | `catalog/*.json`, `catalog.ts` `loadCatalog`, `mod.rs` `Catalog::parse` | `catalogue › respecte son schéma`, `refuse un catalogue altéré` ; `catalog_loads_and_is_consistent` | OK | — | — |
| C2 | Profils TECH_SPECS 2026-12-20 et FW_6_5_1_8_2 2026-12-17 séparés, version du PDF vérifiée (§1) | les deux | PDF p.1 « Version 6.5.1-8-2 (2026-12-17) » | `documents`, `profiles`, règles `TS.*` / `FW.*` | `garde les deux profils séparés` ; `catalog_loads_and_is_consistent` | OK | — | E1–E25 |
| C3 | Opérations séparées : détection, analyse, décodage, preview, écoute, mesure, mixage, rendu, génération (§1) | les deux | contrat §1 | `rules[].operation`, `audioMix` | `sépare les opérations` | OK | — | — |
| C4 | Transport, format, cadence rationnelle + unité, limites, profil, option, dépendances, source, preuve par règle (§1) | les deux | contrat §1 | schéma `$defs/rule` | schéma | OK | — | — |
| C5 | `evaluateCapability(request, profile, runtime)` TS et Rust équivalents (§1) | les deux | contrat §1 | `evaluate.ts`, `evaluate.rs` | `evaluate.json` (92 cas, attendus complets : statut, documentaire, disponibilité, observation, motifs, preuves) | OK | — | — |
| C6 | Statuts admissible / hors profil / option absente / matériel absent / non implémenté / à confirmer (+ non documenté) (§1) | les deux | contrat §1 | `Status` | `evaluate.json` (chaque statut couvert) | OK | — | — |
| C7 | Format absent = non documenté, observation en entrée sans annoncer le décodage (§1) | les deux | contrat §1 | `observeOnly` | « format absent : observation seule », « détection d'un format absent » | OK | — | — |
| C8 | Aucun succès LIVE depuis DEMO/REPLAY ; backend débranché, option retirée, mesure périmée (§1, §7 sc. 8) | les deux | contrat §7.8 | `availability`, `live`, `runtimeFromSnapshot` | S8 ×3, « option retirée par le backend », boucle DEMO/REPLAY sur les 92 cas | OK | — | — |
| C9 | Paramètres d'émission validés avant démarrage, refus motivé, prévisualisation locale par défaut (§1, §4) | les deux | contrat §4 | `generator.ts`, `generator.rs`, `POST /api/caps/generator/validate` (422) | `generator.json` (12 cas) | OK | — | E12 |
| C10 | Débit physique / budget d'analyse / charge observée / débit utile, par chemin puis total (§2) | les deux | fiche « Ordering codes » | `budget.ts`, `budget.rs`, `POST /api/caps/budget` | `budget.json` (15 cas) | OK | — | E1, E2 |
| C11 | Scénario 1 : 40+40 / 41+39 ; option 60+60 / 61+59 (§7.1) | TECH_SPECS | fiche | idem | `budget.json` S1 ×4 | OK (calcul) | banc (essai réel de débit) | ouvert : essai physique |
| C12 | Copies ST 2022-7 comptées sur leurs interfaces ; mesures incomplètes et pertes locales séparées (§2) | les deux | contrat §2 | `checkBudget` | « copies ST 2022-7 », « surcharge observée » | OK | — | — |
| C13 | Décompte JPEG XS redondant documenté (§2) | les deux | inconnu | `jpegxsRedundantPairCountsAs` | « JPEG XS 8 flux » | OK (hypothèse) | — | E22 |
| C14 | Réservations concurrentes et libération (§2) | les deux | contrat §2 | `reserve.ts`, `reserve.rs`, `POST/DELETE /api/caps/reservations` | `reservations.json` (9 cas) ; `concurrent_reservations` (32 fils / 8 places) | OK | — | — |
| C15 | Scénario 2 : sessions 2/3 et 8/9, JPEG XS 8/9, générateurs 5/6, quotas par type (§7.2) | les deux | fiche | idem | `reservations.json` S2 ; `generator.json` S2 | OK | — | E13 |
| C16 | Options comme profils configurables, sans serveur de licences ; capacités déclarées par le backend en LIVE (§2) | les deux | contrat §2 | `options`, `limitsOf` / `Catalog::limits`, `Settings.caps`, `PUT /api/caps/profile`, section « Capacités » des réglages | `dérive les limites des options` ; `limits_from_options` | OK | — | — |
| C17 | Trois matrices vidéo indépendantes : générales, preview, générateur (§4) | les deux | fiche, PDF p.11–12 | règles `analysis` / `preview` / `generate` | `evaluate.json` | OK | — | E8–E11 |
| C18 | Cadences F exactes, libellés 23.98/47.95 et 23.976/47.952, images/champs/PsF (§4) | les deux | contrat §4 | `rateSets`, `rational.ts`, `rational.rs` | `rates.json` | OK | — | — |
| C19 | Scénario 3 : RGB 12 bits 4096×2160p60 preview / génération hors profil ; 8K15 / 8K60 ; JPEG XS 14 bits (§7.3) | les deux | fiche, PDF p.11 | règles preview / generate | `evaluate.json` S3 ×9 | OK | — | E3, E6 |
| C20 | Scénario 4 : -30 à 1/64/65 canaux ; -31 à 1/2/40/42 ; écoute 192 kHz / génération 192 kHz sans preuve (§7.4) | les deux | fiche, PDF p.8, p.12 | `TS.gen.*`, `FW.gen.*`, `*.listen.aes67` | `evaluate.json` S4 ×12 | OK | — | E12 |
| C21 | Scénario 5 : 1080i59.94 = 60000/1001 champs = 30000/1001 images ; 1080p59.94 ; dérive sur longue séquence (§7.5) | — | contrat §4 | `frameTimeNs`, `rtpTimestamp` (entiers exacts) | `rates.json` ; « aucune dérive » (10⁷ images, TS et Rust) | OK | — | — |
| C22 | Paires AES3 et mot de statut valide en -31 (§4) | les deux | fiche, PDF p.12 | `channels.step` = 2, `requireChannelStatus` | « 3 canaux », « sans mot de statut » | OK | — | — |
| C23 | Timecode ST 12-1 depuis PTP ou heure locale, changement de fuseau (§4) | les deux | fiche, PDF p.12 | `anc.timecodeSources`, `validTimeZone` / `valid_time_zone` | « heure locale Europe/Paris », « fuseau invalide », « depuis PTP » | OK (validation) | banc (émission) | génération non implémentée |
| C24 | Audio §5 : profondeurs et fréquences par transport, 88.2/192 non standard | les deux | fiche, PDF p.8 | règles `listen`, `audio_measure` | `evaluate.json` | OK | — | E16, E17 |
| C25 | Flottant 32 bits AC-3/E-AC-3 non déclaré comme PCM reçu (§5) | TECH_SPECS | fiche | `representation: float32` | « flottant déclaré comme PCM reçu refusé » | OK | — | — |
| C26 | Détection / décodage / écoute / rendu Dolby séparés, rendu sous licence (§5) | les deux | fiche, PDF p.8–10 | `dependsOn`, `requires` (`dolby_decoder`, `dolby_renderer`) | « rendu sans moteur », « Dolby E dépend du décodage », « AC-4 » | OK | banc + licence | non implémenté |
| C27 | 5.1.2–9.1.6 mesurés si signalés Dolby / S-ADM ; 22.2 séparé ; mesure ≠ rendu (§5) | les deux | fiche, PDF p.9 | `TS/FW.measure.immersive`, `.22.2` | « 5.1.4 signalé / non signalé », « 22.2 », « rendu vers 7.1.4 » | OK | — | E18 |
| C28 | Matrices de mixage navigateur, impulsion unitaire par entrée, sorties simultanées (§5, §7.6) | les deux | PDF p.8–9 | `audioMix`, `mix.ts`, `mix.rs`, `POST /api/caps/mix` | `mix.json` (10 matrices, 8 cas scénario 6) | OK | — | E15 |
| C29 | Registre ANC par transport : valide / tronqué / inconnu par famille ; identifiant brut, résultat, diagnostic, horodatage (§6) | les deux | fiche, PDF p.11–12 | `ancDecoders`, `anc.ts`, `anc.rs`, `POST /api/caps/anc/decode` | `anc.json` (56 cas, 15 familles) ; `packets::anc` (paquets RFC 8331 réels, inconnus bruts « format non publié ») | OK (SR Live : brut) | — | E21 |
| C30 | ST 337 : types listés, annexe A distinguée sur PCM (§6) | les deux | PDF p.12 | `st337DataTypes`, `st337a` | `anc.json` ST 337 ×6 | OK | — | — |
| C31 | S-ADM ST 2116 / ST 2127-2/-10, association aux programmes (§6) | les deux | PDF p.12 | `sadm2116`, `sadm2127` | `anc.json` S-ADM ×5 | OK (structure) | — | E19 : édition à vérifier |
| C32 | IPMX TR-10 : une ligne par partie, version, dépendances (§3) | les deux | fiche « Supported standards » | `ipmxParts` | schéma | partiel | banc IPMX | E24 |
| C33 | API serveur `GET /api/caps`, `POST /api/caps/evaluate` (périmètre) | — | — | `src/caps/api.rs`, monté à côté de `/api/instrument/*` | `tests/instrument.e2e.cjs` (profil par défaut, runtime de la machine, profil changé puis rétabli) | OK | — | — |
| C37 | Vue instrument branchée sur le catalogue : chaque instrument → une opération, statut et motif (profil, option, matériel, implémentation) | les deux | — | `web/src/vb440/live/capability.ts` | `capability.test.ts` (12, dont « rien n'est non implémenté ») ; e2e (ST 2110-21, MXL, CAP_NET_RAW, REPLAY) | OK | — | requêtes représentatives (1080p50 4:2:2 10 bits, PCM 24 bits 48 kHz stéréo) |
| C38 | Runtime réel : Core, MXL, capture brute (CAP_NET_RAW), `packet_timestamps` (analyseur passif) déclarés au catalogue ; noyau aveugle (DPDK, AF_XDP) → « matériel absent » avec motif | — | — | `src/instrument/mod.rs` `machine()`, `src/caps/api.rs` `server_runtime` | e2e « caps: runtime from the machine » | OK | — | — |
| C39 | Choix du profil et des options (réglage persistant, administrateurs) | — | — | menu de provenance (`Provenance.tsx`), réglages du Core (`src/strata.rs`) | e2e « caps: option set from the menu » | OK | — | sessions IV-OPT : réglages du Core seulement |
| C40 | Analyseur passif continu : PACKET_MMAP, BPF par groupe:port, IGMP sur l'interface média, horodatage noyau/matériel, budget CPU | — | — | `src/instrument/packets/{ring,mod}.rs`, `GET /api/instrument/packets` | `monitor_measures_iat_on_loopback` (unicast lo), `monitor_on_loopback_multicast_2022_7` (239.10/239.11 sur lo) ; e2e « packets » | OK (boucle locale) | banc (débit réel, carte PTP) | DPDK/AF_XDP : matériel absent |
| C41 | IAT moy/min/max, bougies 80 ms, histogramme ; TTL, DSCP, IP/MAC source, séquence | — | — | `packets/leg.rs` | `leg.rs` (2), boucle locale | OK | — | — |
| C42 | ST 2110-21 : CMax, VRX (TPR0 absolu PTP ou relatif), TRO, N/NL/W, gapped/linéaire | — | ST 2110-21 | `packets/model21.rs` | `model21.rs` (7 : trains conformes N/W, rafale non conforme, sous-débit VRX, limites, TRO, verdict) | OK | — | absolus « – » sans PTP |
| C43 | Nuages Packet Flow et écart de chemins ST 2022-7 (appariement par séquence) | — | — | `packets/leg.rs` `PathDiff` | boucle locale multicast (écart positif) | OK | — | — |
| C44 | Horloges PTP voisines (Announce/Sync, BMCA, délai d'expiration) | — | IEEE 1588-2019 | `packets/ptp.rs`, `GET /api/instrument/ptp/neighbors` | `ptp.rs` (3) ; e2e | OK | — | — |
| C45 | ST 337 / Dolby E sur paquets -31/AM824 et L24 : préambules, paires, période, position, en-tête Dolby E ; S-ADM ST 2116 et ST 2127-2/-10 | — | ST 337, ST 2116, ST 2127 | `packets/{aes3,sadm}.rs`, `GET /api/instrument/essences` | `aes3.rs` (4), `sadm.rs` (2) | OK | licence (son Dolby) | CRC, ED2 : format non publié |
| C46 | JPEG XS TR-08 (RFC 9134) et TR-07 (PAT/PMT/PCR, descripteur), en-tête du codestream | — | RFC 9134, ISO/IEC 21122, VSF TR-07/TR-08 | `packets/jxs.rs` | `jxs.rs` (3) | OK | — | image par MXL seulement |
| C47 | Canvas par utilisateur (`GET/PUT /api/instrument/canvas`), widgets (`/jsapi/jsapi.mjs`, `/api/instrument/widgets[/data]`) | — | — | `src/instrument/{canvas,widgets}.rs`, `jsapi.mjs` | `canvas.rs`, `widgets.rs` ; e2e (4) ; `feeds.test.ts` (3) | OK | — | — |
| C34 | ST 2022-7 A / B / reconstruit ; perte A récupérée, commune, PTP (§3, §7.7) | — | contrat | hors périmètre (backend de mesure) | — | ouvert | banc | autre agent |
| C35 | PTP, NMOS IS-04/05/07/09, RP 2110-25, mesures par flux (§3) | — | fiche | hors périmètre (backend de mesure) | — | ouvert | banc | autre agent |
| C36 | Fiche appliance (§2) | — | fiche | — | — | hors périmètre (livraison logicielle) | — | voir ecarts.md |

## Reproduire

```sh
# Serveur (dans le dépôt)
export CARGO_TARGET_DIR=/home/user/strataapp-probe/target   # ou la cible par défaut
cargo fmt --check
cargo clippy --release --all-targets -- -D warnings
cargo test --release            # dont caps::tests (10 tests sur les fixtures communes)
cargo test caps                 # le catalogue seul

# Interface
cd web
npm ci
npm run typecheck
npm run test                    # vitest : catalogue, evaluateCapability, budgets, réservations, générateur, mixage, cadences, ANC
npm run build
cargo build --release && npm run test:e2e   # vue instrument + /api/caps sur le binaire (Playwright, faux Core)

# Régénérer les attendus d'evaluate.json après une évolution voulue du catalogue (à relire avant commit)
CAPS_UPDATE_FIXTURES=1 npx vitest run
```

## Bilan chiffré

- Règles du catalogue : 67 règles d'opération (TS 35, FW 32), 10 entrées de mixage, 19 décodeurs ANC, 5 options, 2 profils, 16 transports, 8 parties TR-10.
- Exigences ci-dessus : 47 ; couvertes par un test passant : 42 ; partielles : 1 (C32) ; ouvertes faute de banc ou hors périmètre : 4 (C34–C36, et la part physique de C11/C23/C26).
- Tests : TypeScript 253 (vitest, dont 12 sur la vue branchée et 3 sur les flux LIVE) ; bout en bout 45 (`npm run test:e2e`, dont 4 sur les capacités et 8 sur l'analyseur, les voisins PTP, Canvas, widgets) ; Rust 102 dont 27 pour l'analyseur passif (paquets synthétiques, boucle locale unicast et multicast) et 10 tests de catalogue (dont 92 cas d'évaluation, 15 budgets, 9 séquences de réservation, 12 plans de générateur, 56 paquets ANC, 10 matrices, fixtures de cadences, 32 fils concurrents) — les deux sur les mêmes fixtures.
- Traitements vérifiés sur paquets : synthétiques (IAT, -21, écart de chemins, PTP Announce, ANC, S-ADM, ST 337, RFC 9134, TS TR-07) et boucle locale ; aucun PCAP de référence externe.
- Essais matériels réussis : 0 (aucun banc disponible).
- Points ouverts : E7, E11–E13, E19, E21, E22, E24 (documents), C11/C23/C26/C34/C35 (banc).
