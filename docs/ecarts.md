# Écarts : fiche, notes de version, implémentation

Références relevées le 2026-12-20 :

| Profil | Document | Version / date | Empreinte SHA-256 |
|---|---|---|---|
| TECH_SPECS | Fiche technique (onglet Tech specs) | page lue le 2026-12-20 | `95d3b415…63cd` (HTML) |
| FW_6_5_1_8_2 | Notes de version | 6.5.1-8-2 du 2026-12-17, 54 pages (titre PDF `VB440-6_5_1_8_2-release_notes`) | `a28d43e9…c140` |

Version du PDF vérifiée : 6.5.1-8-2, conforme au contrat. Les tableaux utiles sont pages 8 (écoute, mixage), 9–10 (mixage, rendu Dolby), 11–12 (vidéo, ANC, générateur). Les deux profils sont gardés séparés dans `catalog/vb440.catalog.json` (règles `TS.*` et `FW.*`).

| # | Sujet | Fiche (TECH_SPECS) | Notes 6.5.1-8-2 (FW) | Choix du catalogue | Impact | Test qui l'exerce / la lève |
|---|---|---|---|---|---|---|
| E1 | Vitesses de lien | 10, 25, 40, 50, 100, 200 Gbit/s | Ports de données 1/10/25/40/50/100 Gbit/s (p.14) | Listes séparées par profil ; vitesse hors liste = `to_confirm` | 200 G à confirmer en FW | `budget.json` « lien 200 Gbit/s non listé par le firmware » ; levé par un essai sur banc à 200 G |
| E2 | Un lien à 200 G ne prouve pas 200 G d'analyse | — | — | Budget de chemin = min(budget d'analyse, lien) | — | `budget.json` « lien 200 Gbit/s : le budget reste 40 » |
| E3 | JPEG XS bits | 8, 10, 12, 14 | 8, 10, 12 | 14 bits : `documented` en TS, `to_confirm` en FW (règles `FW.*.jpegxs.14bit`) | Preview/décodage 14 bits non annoncé en FW | `evaluate.json` S3 ; levé par un flux 14 bits sur banc |
| E4 | Enveloppe JPEG XS | ≤ 4096×2160 @ 60 | ≤ 4096×4096 et ≤ 4096×2160×60 px/s | Deux règles ; FW contrôle dimensions ET débit de pixels | 4096×4096p30 admis en FW, refusé en TS | `evaluate.json` « JPEG XS firmware 4096x4096p30/p60 », « fiche 4096x4096 » |
| E5 | JPEG XS échantillonnage | YCbCr 4:2:2 | 4:2:2, 4:4:4, RGB ; TR-10-7 | Listes séparées | RGB JPEG XS non documenté en TS | `evaluate.json` « limite exacte » (FW) |
| E6 | 8K | « jusqu'à 8K à 15 im/s » (YCbCr 4:2:2) | 8192×4320 ou 4320×8192 « à cadence variable » | TS : enveloppe 7680×4320 @ 15 ; FW : 8192×4320 pivotable, preuve `experimental` → `to_confirm` | Jamais de promesse 8K60 | `evaluate.json` S3 8K15 / 8K60 (TS et FW) |
| E7 | Largeur « 8K » de la fiche | non chiffrée | 8192 | 7680 retenu pour TS (UHD-2) | 8192×4320p15 refusé en TS | à lever par une précision de la fiche |
| E8 | ST 2110-20 | YCbCr 4:2:2 8/10/16, RGB 8/10/12/16 | + YCbCr 4:4:4, Key 8/10 expérimental ; 4:2:2 12 bits, ICtCp, XYZ « on request » | `on_request` → hors profil ; Key → à confirmer | 4:4:4 non documenté en TS | `evaluate.json` « 12 bits firmware sur demande », « 4:4:4 fiche » |
| E9 | 2022-6 preview | liste de formats et liste de cadences séparées | idem | Associations SDI valides (ST 125/296/274/2048-2) : 720p sans 47.95/48, PsF ≤ 30, 1080i 50/59.94/60 champs | Inférence documentée : pas de produit cartésien | `evaluate.json` « 720p48 », « 1080i60 champs », « 2KPsF 29.97 » ; à confirmer sur banc |
| E10 | Générateur 2K | absent | 2048×1080p listé p.12 | Admis en FW seulement | — | `evaluate.json` « génération 2K » |
| E11 | Générateur 720p | absent | « Add support for 720p video » (6.5.1-5-196), absent du tableau p.12 | FW : règle `to_confirm` ; TS : hors profil | 720p jamais déduit de l'entrée | `evaluate.json` « génération 720p » |
| E12 | Fréquences du générateur audio | non précisées | 44.1/48/96 kHz (6.0.2-3503), 32 canaux à 96 kHz (6.0.3-12) | TS : `unconfirmed: sampleRate` → à confirmer ; 192 kHz non documenté dans les deux | Pas de preuve de génération à 192 kHz | `evaluate.json` S4 192 kHz ; `generator.json` « fréquence à confirmer » |
| E13 | Flux par générateur audio | 5 audio sur 15 flux | jusqu'à 16 émetteurs audio par générateur (6.5.1-6-428) | Quota par essence (5) ; `generatorAudioSenders` 16 noté au profil FW | Décompte des émetteurs audio à confirmer | `generator.json` ; à lever par la doc NMOS du backend |
| E14 | Jambes ST 2022-7 du générateur | simple ou 2022-7 | 5 jambes actives au plus (6.5.1-5-196) | `generator_legs` en FW | — | `generator.json` « cinq générateurs redondants » |
| E15 | 5.1 → Quad | tableau web ambigu (« Ls = L, Rs = R ») | p.9 : L+0.5C, R+0.5C, Ls, Rs | Coefficients de la p.9 pour les deux profils | — | `mix.json` scénario 6 |
| E16 | Écoute ST 2022-6 / -31 Dolby | AC-3, E-AC-3, JOC | + AC-4 ; + TR-07, TR-10-12 | Listes séparées | AC-4 non documenté en TS | `evaluate.json` « décodage AC-4 » |
| E17 | Mesure audio PCM | tableau « Current supported audio formats » | aucun tableau de mesure (seulement écoute) | FW : mesure PCM non documentée (observation seule) ; on n'applique pas la liste d'écoute | — | `evaluate.json` « mesure PCM firmware non documentée » |
| E18 | 22.2 | « Audio metering support » sans transport | idem | `to_confirm` | — | `evaluate.json` « mesure 22.2 » |
| E19 | ST 2127-2 | « (draft) » | sans mention de brouillon, note SMPTE 2110-41 | TS `to_confirm`, FW `documented` ; édition applicable à vérifier | — | `evaluate.json` « S-ADM ST 2127-2 » |
| E20 | CEA-608 | listé dans les normes | absent du tableau ANC | FW `to_confirm` | — | `evaluate.json` « CEA-608 firmware » |
| E21 | SR Live | listé | listé | DID/SDID non publiés : aucun décodeur identifiable ; les paquets ANC non reconnus sont montrés bruts (DID/SDID/UDW, « format non publié ») | Pas d'exemple valide/tronqué testable | `anc.rs` « unknown raw UDW » ; point ouvert : obtenir le DID/SDID |
| E22 | Décompte JPEG XS redondant | inconnu | inconnu | Une paire ST 2022-7 = 1 flux logique (`jpegxsRedundantPairCountsAs` = 1, preuve `to_confirm`) | 8 paires admises | `budget.json` « JPEG XS 8 flux » |
| E23 | IP10, ProRes | listés sans tableau | IP10 4:2:2 10 bits ≤ 4K60 (p.11) ; ProRes absent | TS : `to_confirm` ; FW : IP10 documenté | Aucune opération ProRes annoncée | `evaluate.json` « décodage ProRes » |
| E24 | TR-10 | parties 0/1/2/3/4/7/11/12 | certification IPMX 6.5.1-7 | Une ligne par partie (`ipmxParts`), version de référence « à confirmer » | — | à lever avec les versions VSF |
| E25 | Mixage enceintes (Rooms) | — | règles en dB par jeu d'enceintes (p.9–10) | Non repris : distinct du calcul de référence du navigateur | — | hors périmètre |

## Implémentation (ce serveur)

Le serveur déclare en LIVE ce qu'il exécute (`src/caps/api.rs`, `implemented()`) : détection et analyse ST 2110-20/-22/-30/-31/-40/-41, AES67, TR-07, TR-08 ; décodage ANC ST 2110-40 (CDP, 608, ATC, ST 352, SCTE-104, AFD, ST 2031, ST 2108, OP-47, EDH, SR Live brut) ; ST 337 / 337A et S-ADM ST 2116 sur -31/-30 ; S-ADM ST 2127-2 sur -41 ; preview, écoute, mesure PCM, mixage. Le matériel vient de la machine (`core`, `mxl`, `capture` si CAP_NET_RAW, `packet_timestamps` si l'analyseur passif voit les paquets, comme `GET /api/instrument/runtime`) et de `STRATA_PROBE_FEATURES`.

Analyseur passif (`src/instrument/packets/`) : PACKET_MMAP TPACKET_V3, BPF par groupe:port (snaplen 128 octets en -20), jonction IGMP sur l'interface média, horodatage matériel si la carte l'a déjà activé (sinon noyau), budget CPU par fil (`STRATA_PROBE_PACKET_CPU`, 0,5 cœur ; au-delà, une trame vidéo sur 2…16 pour -21). Il donne IAT, TTL, DSCP, IP/MAC source, ST 2110-21 (VRX, CMax, TRO, N/NL/W), nuages, écart de chemins, ANC, ST 337, S-ADM, JPEG XS. Mesures absolues à « – » sans PTP verrouillé.

Reste indisponible, motif à l'appui :
- noyau aveugle (Core en DPDK ou AF_XDP, interface absente de `/sys/class/net` ou programme XDP attaché) ou sans CAP_NET_RAW : `packet_timestamps` « matériel absent » ;
- son Dolby E / ED2 : « licence requise » (décodeur Dolby) ; CRC, compteur de trame, objets/présentations ED2, Metadata ID : format non publié (« – ») ; plage valide et position idéale non documentées ;
- image JPEG XS : seulement si le Core la donne par MXL ; JPEG XS reste soumis à l'option JPEGXS-OPT du profil ;
- SR Live : format non publié, paquets bruts seulement.

La vue évalue des requêtes représentatives (1080p50 YCbCr 4:2:2 10 bits, PCM 24 bits 48 kHz stéréo), pas le format réel du flux affiché. Aucune émission réseau n'est possible : la validation du générateur répond, rien n'est émis.

## Fiche appliance (§2)

Hors périmètre : livraison purement logicielle. Valeurs de référence relevées (1U, 43 × 437 × 503 mm, 20 kg, alimentation redondante 400 W, 94 %, 100–240 V CA 50–60 Hz, 5–35 °C / 8–90 % HR en service, −40–70 °C / 5–95 % HR hors service) : non vérifiées. Kits iPad et supports : accessoires, non concernés.
