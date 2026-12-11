# Skill — Protocole V6.2 High-Octane Lifecycle

- **Instruments réels (allowlist stricte)** : `WPEA` (`IE0002XZSHO1`, Core x1) et `CL2` (`FR0010755611`, MSCI USA 2x). `LQQ` (`FR0010342592`) interdit en réel (Shadow uniquement).
- **Glidepath irréversible (cliquet)** :
  - Palier A (`< 10 000 €`) : VERT `40 % WPEA / 60 % CL2` (`1,60x`) | ROUGE `40 % WPEA / 60 % Liquidité Tactique` (`0,40x`).
  - Palier B (`10 000–30 000 €`) : VERT `65 % / 35 %` (`1,35x`) | ROUGE `65 % / 35 %` (`0,65x`).
  - Palier C (`> 30 000 €`) : VERT `85 % / 15 %` (`1,15x`) | ROUGE `85 % / 15 %` (`0,85x`).
- **Signal SMA 200** : `VERT → ROUGE` dès 3 séances pleines communes `≤ SMA200 × 0,98` ; `ROUGE → VERT` dès 3 séances pleines communes `≥ SMA200 × 1,01`.
- **Optimiseur lexicographique `C_m` variable** : (1) maximiser le montant effectivement investi (respectant parts entières + seuil `200 €`), (2) minimiser l'erreur de pondération post-ordre, (3) départage fixe `WPEA` en premier.
- **Gate Phase 0 obligatoire** : aucun achat réel de `CL2` tant que `phase0_gate_passed = false`.
