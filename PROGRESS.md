# Avancement — vue instrument (parité R01–R24)

Matrice : `docs/parite.md`. Maquette : `docs/maquettes/vb440.html`.

## Fait
- Design Strata : jetons @strata/ui (clair / sombre), onglets à liseré d'accent, SubTabs, Segmented, Badge, menus ; vumètres aux couleurs Strata.
- Socle : barre Strata, service (menu et barre du bas), Auto / Primary / Secondary, onglets, sous-onglets Network.
- Network › Flows (R01), moniteur (R07, R12), Events (R05).
- Source DEMO déterministe : horloge simulée partagée, hasard à graine, incidents (perte Secondary, perte commune, coupure) vus par toutes les vues.

## Dernier test exécuté
- Parcours Playwright de la maquette (outils du moniteur, menu CC, plein écran, incidents, Events, services) : 28/28, console sans erreur, aucune requête réseau.
- Comparaison à R01 et R07 (captures à 2×) : écart ≤ 1 px CSS sur la géométrie de Flows.

## Prochaine action
- Network › Capture (R03), puis Packet Flow (R02), Timing (R04), PTP (R06).
- Ensuite Video (R09–R11), Audio (R17, R18, R22), Metadata (R13, R19–R21, R23), générateur (R14, R15), Canvas (R16, R24).

## Reprendre
```
cd web && npm run typecheck:maquettes && npm run maquette
```
Adresse de la maquette : `?svc=mcr|xs|gen|st4 &tab= &sub= &open=<id>|none &full &at=<s> &paused &seed=<n>`.
