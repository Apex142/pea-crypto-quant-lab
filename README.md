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
   - `GEMINI_API_KEY` donne accès à Google AI Studio. Le mode Auto privilégie Hydrogen, puis Gemini 3.8 Flash ou 3.6 Flash pour les revues périodiques et les signaux forts. Les cycles intermédiaires privilégient 3.5 Flash-Lite puis 3.1 Flash-Lite. `GEMINI_MODEL` permet de désigner le premier modèle à essayer.
   - L’application limite les modèles Gemini à faible quota à 18 tentatives par modèle et par jour Pacifique, selon les quotas du projet de référence. Elle conserve le compteur et les pauses entre cycles. Les quotas réels restent ceux de [Google AI Studio](https://aistudio.google.com/rate-limit).
   - `CRYPTO_OPENAI_API_KEY` active un fournisseur de secours indépendant pour la simulation crypto. Cette API est facturée par OpenAI et reçoit le dossier d’analyse simulé en cas de repli. `CRYPTO_OPENAI_MODEL` vaut `gpt-6.2-sol` par défaut. Quant exécute le cycle lorsque les fournisseurs configurés sont indisponibles.
   - `CRON_SECRET` : secret aléatoire pour sécuriser `/api/crypto/cron`.
4. **Configurer le déclencheur externe** : `vercel.json` fournit un déclenchement quotidien à **08:00 UTC**, et non toutes les 15 minutes. Le workflow `.github/workflows/autonomous-cron.yml` appelle `/api/crypto/cron` aux minutes **07, 22, 37 et 52** de chaque heure. Configurer `VERCEL_APP_URL` et `CRON_SECRET` dans les secrets GitHub et activer le workflow pour cette cadence. Les exécutions planifiées peuvent être retardées par le fournisseur.
5. **Cadence et protection** : la cadence choisie dans l'interface est un intervalle demandé, elle ne crée pas de déclencheur cloud. Les alertes WebSocket dépendent d'un navigateur ouvert. Le navigateur n'exécute pas la boucle planifiée locale lorsque Postgres cloud est configuré.

## Validation des changements

Le build et les tests vérifient les invariants logiciels ; ils ne constituent pas une preuve de rentabilité. Comparer les versions sur les mêmes données chronologiques, frais et contraintes, puis observer une version candidate en simulation avant de la promouvoir. Le rendement sur 24 heures d'une crypto ne représente pas le rendement capturable depuis l'heure du signal, et les opportunités manquées doivent être rejouées avec leurs stops et leurs coûts.

---

## Avertissement

Le Mode Trading Crypto est un **simulateur éducatif et expérimental** (aucun ordre réel, aucune clé d'exchange). Les cryptomonnaies sont des actifs extrêmement volatils présentant un risque élevé de perte en capital. Les performances simulées ou passées ne garantissent jamais les résultats futurs.


### Gemini : protection du niveau gratuit

Le scanner, les garde-fous et le moteur Quant/ML restent actifs à leur cadence actuelle. La génération Gemini est plafonnée **par projet** à 144 tentatives par jour Pacific : 96 routine (15 min), 24 priorité (10 min), 12 urgence (5 min), 12 chat (1 min). Les tentatives de repli comptent aussi ; au plus deux modèles sont contactés par demande et aucun repli sur 400/403/503/timeout. Les modèles Flash Lite connus sont limités à 120 tentatives/jour chacun, les modèles premium connus à 8/jour. Les limites sont internes, inférieures aux quotas constatés le 24/12/2026, et ne remplacent pas les quotas Google susceptibles de changer.

La table Postgres `gemini_project_budget` est créée automatiquement dans la base existante. Les réservations sont atomiques et indépendantes du snapshot portefeuille. En local sans Postgres, `data/crypto-sim.db.gemini-quota.sqlite` conserve le compteur séparément. Ne pas supprimer le registre, et configurer le même `GEMINI_QUOTA_PROJECT_ID` pour toutes les clés et déploiements du même projet. Une panne de registre cloud bloque Gemini mais pas le moteur Quant. Aucune activation de facturation Google. Les quotas de l'application ne comptent pas les appels d'autres applications Google du même projet.

Le chat peut réutiliser une réponse à un prompt strictement identique pendant 5 min ; aucune décision de marché passée n'est réinjectée. Les modèles non répertoriés ne sont jamais essayés automatiquement. Si le fournisseur change ses quotas ou ses identifiants, mettre à jour la politique après vérification dans AI Studio.

### Invest : protection et réveil événementiel

GitHub Actions déclenche les analyses complètes toutes les 15 minutes et une sonde de marché aux autres créneaux de 5 minutes. La sonde consulte les prix publics Binance et une petite table Postgres `crypto_market_pulse` ; elle n'hydrate pas le gros snapshot SQLite si le portefeuille est vide et le marché calme. Une impulsion significative passe sur le budget urgence ; si des positions sont ouvertes, une vérification des stops est effectuée même sans impulsion. Les horaires GitHub Actions sont best effort, non temps réel.

La récupération après -15 % de drawdown ne supprime pas le plancher d'ordre de 5 $. Une micro-sonde de 5 $ est possible uniquement avec données A+ confirmées et risque stressé ≤ 0,45 % NAV, une seule position, cadence d'entrée 60 min, en mode ML SHADOW. Le mode normal respecte un plafond stressé de 1,2 % par entrée, 3 % total. Les shorts non confirmés, squeezes, et trois pertes réalisées consécutives récentes déclenchent un blocage directionnel temporaire. Pas de pyramiding en SHADOW ou sous -6 % de drawdown. Les plafonds ne garantissent pas la perte maximale réelle en cas de gap/suspension.

Audit détaillé sans écriture (lire uniquement le snapshot crypto, jamais le PEA) : `npx tsx scripts/audit-crypto-database.ts --cloud` ou `npx tsx scripts/audit-crypto-database.ts --file=data/crypto-sim.db`. Le rapport JSON distingue les trades réellement clôturés des intentions/rejeux ML. Ne jamais déposer `.env.local` ni le snapshot sur Git.


### Invest V3 — Gouvernance après audit de 184 clôtures (24/12/2026)

Le moteur `QUANT_GOVERNED_V3` produit les décisions exécutables. En AUTO, Gemini et les autres fournisseurs ne donnent qu'un avis non exécutable après application des décisions Quant, uniquement pour une analyse prioritaire/urgence. Les modes fournisseur explicites peuvent demander un avis de routine, sans changer l'autorité d'exécution. En cas d'épuisement du budget urgence/priorité, aucun repli sur le budget de routine pour l'avis. Le délai de l'avis est borné pour préserver la persistance cloud.

La politique observe les derniers 30 trades clôturés par direction sur 14 jours (minimum 12) : si le profit factor net est inférieur à 0,8, elle requiert une configuration A+ et un flux/carnet réels. Elle ne construit aucune liste noire permanente d'actifs à partir de petits échantillons. Limites glissantes : six ouvertures par 24 h normalement, trois en récupération, deux par heure, pause 90 min après une clôture perdante du même actif, 30 min après un autre résultat. Budget de perte réalisée sur 24 h : 1,5 % NAV normal, 0,9 % en récupération. Les protections de clôture restent prioritaires et ne sont jamais soumises aux quotas d'entrée. Pyramiding/rotation désactivés dans le cycle gouverné tant que non validés indépendamment. Les signaux LONG et SHORT restent candidats indépendants afin qu'une liste de LONG refusés ne prive pas systématiquement d'examen les SHORT.

Les stops existants sont vérifiés dès la récupération des cotations, sans attendre les actualités, le ML ou le LLM. La sonde rapide n'invente pas de VWAP/EMA/ATR à partir de la seule variation 24 h. Le glissement de stop est calculé une seule fois à partir du milieu de marché courant, sans exécuter au stop théorique si le cours a déjà décroché. Les pertes historiques ne sont pas recalculées.

L'audit lecture seule inclut maintenant tous les cycles de position clôturés, l'attribution distincte du moteur d'ouverture et de clôture, le motif de sortie et les métriques par jour, ainsi que l'occupation de PostgreSQL si autorisée. La sauvegarde reste autonome, aucune migration destructrice ni suppression d'historique. La compression du snapshot complet et les quotas d'hébergement demeurent à surveiller. Les résultats passés ne valident pas économiquement les nouveaux seuils : tester chronologiquement et hors échantillon avant toute utilisation réelle.

Le cron reconnaît aussi APP_DATABASE_URL pour signaler correctement les échecs de persistance Aiven (HTTP 503) et authentifie les appels avant de charger le snapshot.
