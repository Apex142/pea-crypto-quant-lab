# PEA Alpha & Crypto Trading Lab — IA & Quant

Application **Next.js 15 + TypeScript + SQLite / Postgres (Neon & Supabase)** combinant deux environnements **strictement isolés** :

1. **Mode ETF — PEA réel (`V6.2`)** : protocole discipliné BoursoBank (WPEA + CL2) avec grand-livre en partie double (`data/invest.db`), signal SMA 200 / RV20, Glidepath irréversible A→B→C, backtest causal Phase 0, cône probabiliste et Comité IA Codex.
2. **Mode Trading Crypto — SIMULATION** : laboratoire quantitatif & agent IA autonome sur capital virtuel de **100 $** (`data/crypto-sim.db` en local, synchronisé vers **Neon Postgres** ou **Supabase Postgres** sur Vercel), zéro argent réel, zéro clé d'exchange.

---

## Fonctionnalités clés

### Mode Trading Crypto (SIMULATION)
- **Temps réel** : flux WebSocket public Binance (`wss://data-stream.binance.vision`), courbe du capital vert/rouge en direct, bandeau boursier et alertes. Le repli REST consomme le quota Binance lorsque le WebSocket est indisponible.
- **Univers large & multi-secteurs** : 32 cryptos suivies par défaut (*Majors, L1, DeFi, IA/DePIN, Memes*) + recherche universelle sur **14 000+ cryptos** (CoinGecko + Binance Spot).
- **Moteur Long + Short 1× collatéralisé** : comptabilité partie double exacte (`BigInt` atomique $10^{-8}$), frais + slippage dynamique, Chandelier Trailing Stop `4h` et Profit-Locking automatique (breakeven + verrouillage de gains).
- **Scanner Multi-Timeframe `15m / 1h / 4h`** : RSI `15m`, VWAP `15m`, RVOL `1h`, EMA 50 `4h`, Donchian Breakout/Breakdown `4h`, Order Book Imbalance (carnet d'ordres Binance Top 20) et Funding Rate / Open Interest Futures.
- **Cerveau IA Autonome (Codex CLI / Gemini configuré ou découvert / Repli Quant)** :
  - Pré-déclencheur algorithmique temps réel (impulsion ±1,5 % en <90s, proximité de stop, profit-lock) et cadence locale configurable. En cloud, la fréquence dépend du déclencheur externe réellement installé.
  - Réponses Gemini validées sans inventer de champs manquants : une réponse incomplète ou interrompue déclenche le repli suivant. Une abstention explicite et complète reste valide.
  - Pour chaque décision (`BUY`, `SHORT`, `HOLD`, `SELL`, `COVER`) : **Hypothèse → Si confirmé → Invalidation** + **Mascotte parlante « Nova »** avec chat interactif.
- **Machine Learning Auto-Apprenant (Ridge L2)** : archive chaque décision (`BUY`, `SHORT`, `HOLD`, `SKIP`), détecte automatiquement les bêtises (`BAD_BUY`, `BAD_SHORT`, `PREMATURE_SELL`, `MISSED_PUMP`), ajuste ses poids et ré-injecte les leçons à l'IA.
- **Mode Expert (7 onglets)** : *Alpha-Max Multi-Cryptos* (backtest 100 → 8 000 + Block-Bootstrap + stress coûts 1×/2×/3×), *Labo Maths & Sciences* (Hurst R/S, Entropie Shannon, Kalman, GARCH(1,1), Student-$t$, sauts Merton, VaR/CVaR, Quarter-Kelly, Monte Carlo seedé) et *Arène Mono-Crypto*.

### Mode ETF — PEA réel
- Grand-livre comptable en partie double au micro-euro (`data/invest.db`), sauvegardes WAL via `VACUUM INTO`.
- Optimiseur lexicographique mensuel (seuil 200 € BoursoBank, parts entières), suivi émotionnel et Comité IA Codex cloisonné (`<UNTRUSTED_NEWS>`).

---

## Démarrage local

```bash
npm install
npm run dev
```

Ouvre [http://localhost:3000](http://localhost:3000).

### Tests & Vérification

```bash
npm test          # Suite complète : isolation, causalité, comptabilité, ML, PEA et non-régression
npm run typecheck # Vérification TypeScript stricte
npm run check:lines # Contrôle des modules limités à 200 lignes
npm run build     # Build de production Next.js
```

---

## Déploiement sur Vercel + Neon / Supabase

1. **Importer ce dépôt GitHub dans Vercel** (`New Project` → importer le repo).
2. **Connecter une base Postgres gratuite (Neon ou Supabase)** :
   - Dans Vercel : onglet **Storage → Connect Store → Neon Postgres** (ou **Supabase**).
   - Vercel injecte automatiquement `DATABASE_URL` / `POSTGRES_URL`.
   - Les tables `crypto_sim_snapshots`, `crypto_cloud_cycles` et `crypto_cloud_orders` sont créées automatiquement au premier appel.
3. **Ajouter les variables d'environnement** (voir `.env.example`) :
   - `DATABASE_URL` (ou `POSTGRES_URL`) : URL `postgresql://...` Neon ou Supabase.
   - `GEMINI_API_KEY` : clé Google AI Studio facultative. Le mode Auto privilégie les modèles Flash-Lite stables. `GEMINI_MODEL` permet de choisir le premier modèle à essayer.
   - Gemini (HTTP 429) : le modèle ou le projet est mis en pause jusqu’au prochain essai autorisé. Le cycle essaie un modèle disponible, puis le moteur Quant si nécessaire sur Vercel. Les quotas du projet sont consultables dans [Google AI Studio](https://aistudio.google.com/rate-limit).
   - `CRON_SECRET` : secret aléatoire pour sécuriser `/api/crypto/cron`.
4. **Configurer le déclencheur externe** : `vercel.json` fournit un déclenchement quotidien à **08:00 UTC**, et non toutes les 15 minutes. Le workflow `.github/workflows/autonomous-cron.yml` appelle `/api/crypto/cron` aux minutes **07, 22, 37 et 52** de chaque heure. Configurer `VERCEL_APP_URL` et `CRON_SECRET` dans les secrets GitHub et activer le workflow pour cette cadence. Les exécutions planifiées peuvent être retardées par le fournisseur.
5. **Cadence et protection** : la cadence choisie dans l'interface est un intervalle demandé, elle ne crée pas de déclencheur cloud. Les alertes WebSocket dépendent d'un navigateur ouvert. Le navigateur n'exécute pas la boucle planifiée locale lorsque Postgres cloud est configuré.

## Validation des changements

Le build et les tests vérifient les invariants logiciels ; ils ne constituent pas une preuve de rentabilité. Comparer les versions sur les mêmes données chronologiques, frais et contraintes, puis observer une version candidate en simulation avant de la promouvoir. Le rendement sur 24 heures d'une crypto ne représente pas le rendement capturable depuis l'heure du signal, et les opportunités manquées doivent être rejouées avec leurs stops et leurs coûts.

---

## Avertissement

Le Mode Trading Crypto est un **simulateur éducatif et expérimental** (aucun ordre réel, aucune clé d'exchange). Les cryptomonnaies sont des actifs extrêmement volatils présentant un risque élevé de perte en capital. Les performances simulées ou passées ne garantissent jamais les résultats futurs.
