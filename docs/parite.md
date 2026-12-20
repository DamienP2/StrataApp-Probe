# Parité de la vue instrument (R01–R24)

Références : captures publiques du site du constructeur (liste et chemins dans le cahier des charges), téléchargées hors dépôt. Aucune n'est utilisée comme fond ou substitut dans la maquette.

Maquette : `docs/maquettes/vb440.html` (sources `web/maquettes/`, build `npm run maquette` dans `web/`). Source DEMO déterministe (horloge simulée partagée, hasard à graine).

Design : disposition, densité et instruments des captures ; palette et composants Strata (`@strata/ui` : jetons, onglets à liseré d'accent, SubTabs, Segmented, Badge, menus), thèmes clair et sombre. Les couleurs du constructeur (anthracite, ocre) ne sont pas reprises.

État : **maquette** = reproduit et interactif dans la maquette ; **partiel** = présent, à compléter ; **à faire** = pas encore maquetté. Aucune ligne n'est « parité vérifiée » : les mesures viennent de la DEMO, pas d'une sonde.

| Réf. | Module | Instrument / élément | État | Notes |
|---|---|---|---|---|
| R01 | Network › Flows | Ligne de flux : nom, chemin (Primary / Secondary), OK / Errors, bande d'historique, instant, chevron | maquette | Géométrie ≤ 1 px CSS de R01 (avant le passage aux couleurs Strata). Badge Errors tant qu'une perte est dans la fenêtre. |
| R01 | Network › Flows | Graphe IAT µs / Drops : 1 barre/s, pertes rouges sous la base, colonne de l'instant, axe droit 0–30, heures « :30 » et minute en gras | maquette | Avance à la seconde comme R01. Barre = plus long écart de la seconde (hypothèse, l'algorithme interne n'est pas documenté). |
| R01 | Network › Flows | Graphe Packet IAT (µs) : bougies de 80 ms (min–max, cœur, médiane), axe 0–35, pas de 5 s | maquette | Même source que le graphe du dessus (max de la seconde = max des bougies). |
| R01 | Network › Flows | Grille des 24 mesures (libellés ocre, valeurs dessous, « – » sans mesure) | maquette | Port en gris, état du lien après l'interface. FEC, en-têtes mal formés, débordements : « – ». |
| R01 R05 | Network | Sous-onglets Flows / Capture / Timing / Events, groupe segmenté centré | maquette | Events vient de R05 (2023) ; R01 n'en a que trois. |
| R02 R05 | Barre d'onglets | Status, Network, Packet Flow, Video, Audio, Ancillary ; liseré sous l'actif | maquette | Génération historique (Ancillary). R19/R22 montrent Metadata à la place : ne pas mélanger. |
| R02 | Packet Flow | Primary / Secondary en deux tracés verticaux de même échelle, essences en segmenté | à faire | Centre : Packets received first on, Current time, Protection status, Recoverable / Unrecoverable loss, Path differential. |
| R03 | Network › Capture | Time / Video frame / Packet limit, PTP, alignement, Rolling (Requires Packet Limit), erreurs seules, table à sélection, New Capture | à faire | Case globale à trois états, « Select all on: Primary, Secondary ». Cases bleues. |
| R04 | Network › Timing | Graphes empilés RTT, Transmit Rate, Transmit Queue Length, Retransmissions ; légende par essence | à faire | Ce sont les statistiques de la session navigateur (IP, Chrome, Windows, débit) et non le timing ST 2110 : intitulés à reprendre tels quels. |
| R05 | Network › Events | Journal Time / Flow / Message / Event, jour en séparateur, heure une fois par seconde | maquette | Photo oblique : relations seulement. Catégories FORMAT_CHANGE, DEBUG ; ajoutées : PATH_LOSS, PACKET_LOSS, SIGNAL_LOSS (hypothèse). |
| R05 R22 | Disposition | Moniteur à gauche, diagnostic à droite, barre des services en bas | maquette | La barre du bas reprend R22. |
| R06 | PTP | PTP Status (Follow, interfaces, Grandmaster, GM Vendor, Traceable, Time, Details) et Neighbor PTP Clocks | à faire | Emplacement dans la navigation à vérifier. |
| R07 | Moniteur | Bandeau VIDEO / AUDIO / ANC. (50 / 25 / 25 %), pastilles, format, menus HDR et Colourspace | maquette | Pastille ambre : perte rattrapée ; rouge : perte commune ou coupure. Tailles en cqw. |
| R07 | Moniteur | Colonne de niveaux L / R, 0 en haut à 60 en bas, zones, crête tenue, disposition (7.1) | maquette | Échelle linéaire mesurée sur R07. |
| R07 | Moniteur | T.Map, F.Color, LUT (PQ → sRGB), CC, plein écran | maquette | Effets réels sur l'image (WebGL) ; T.Map grisé sans LUT ; plein écran rétabli par Échap. |
| R08 | Moniteur | Nom du service, Auto / Primary / Secondary, timecode sous l'image | maquette | Rail d'icônes non repris (seulement dans les dispositions qui le montrent). |
| R09 | Video | Waveform : IRE / Value / Nits, Y / CbCr / YCbCr / RGB, graduation 0–1280x | à faire | |
| R10 | Video | Vectorscope : cibles R Mg B Cy G Yl, Rec. 601 / 709 / 2020, œil | à faire | |
| R11 | Video | Diamond, CIE Chromaticity (CIE 1931 xy 2°, triangle, « clipped to Rec. 2020 ») | à faire | |
| R12 | Moniteur | Menu CC : Debug, CEA-708, CEA-608, Teletext, Off ; Zebra en SDR ; infobulle Closed Captioning | maquette | Services absents du flux grisés. Sous-titres et journal Debug simulés. |
| R13 | Metadata / Expert | JPEG XS sur TR-07 : Service / Pid, descripteur, PMT, PCR ; DIM et muet | à faire | Photo oblique. |
| R14 | Générateur | Mire AV sync : arc Audio early / late, textes, logos, timecode | à faire | |
| R15 | Générateur / moniteur | 1080p50 Signal Video, SDR Rec. 709, 5.1 | partiel | La mire SDR et le 5.1 sont dans la DEMO ; le générateur reste à faire. |
| R16 | Canvas | Multivue : preview + vectorscope, waveform, CIE + Diamond par caméra, colonne audio | à faire | Photo d'écran. |
| R17 | Audio | Room 7.1, timeline, radar de loudness, Momentary / Shortterm / Integrated, Scale, Unit, iTime, Reset | à faire | Planche annotée. |
| R18 | Audio | Room 7.1 « RMS & PHASE », radar, Integrated en ambre hors cible | à faire | |
| R19 | Metadata | Dolby ED2 : sous-flux, position de trame, alignements, CRC, présentation, objets 3D | à faire | Photo oblique. |
| R20 | Metadata | S-ADM (pmd metadata) : Data items / Serial ADM, présentations, visualisation des objets | à faire | |
| R21 | Commun | Fiche d'aide contextuelle sur l'icône « i » | à faire | Photo oblique. |
| R22 | Audio | Bargraphes 8 canaux (L R C LFE Ls Rs Lrs Rrs), solo « S », Audio / Sync, DIM, muet | à faire | Génération Metadata. |
| R23 | Metadata | Sony SR Live Metadata (Signal Profile, HDR / SDR, réglages) | à faire | |
| R24 | Intégration | Widgets intégrables (module JS, vidéo, audioMeter, scope waveform) | à faire | |
