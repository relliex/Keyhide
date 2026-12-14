<div align="center">

<img src="image/README/hero-banner.png" alt="Keyhide — Relais IA local et protection des clés API" width="100%" />

# Keyhide

**Relais IA local, coffre-fort multi-plateforme et passerelle 4 protocoles**

Isolez vos véritables clés API hors de vos projets, répartissez les quotas sur plusieurs plateformes avec basculement automatique et naviguez sans friction entre OpenAI Chat, OpenAI Responses, Anthropic Messages et Google Gemini depuis `127.0.0.1`.

<p>
  <a href="https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview">
    <img src="https://img.shields.io/badge/release-v1.2.0--preview-7c3aed?style=for-the-badge" alt="Version v1.2.0-preview" />
  </a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-0ea5e9?style=for-the-badge" alt="Windows x64" />
  <img src="https://img.shields.io/badge/Electron-45-47848f?style=for-the-badge&logo=electron&logoColor=white" alt="Electron 45" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-10b981?style=for-the-badge" alt="Licence MIT" />
  </a>
  <img src="https://img.shields.io/badge/languages-6%20UN%20Official-f59e0b?style=for-the-badge" alt="6 langues officielles de l'ONU" />
</p>

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <strong>Français</strong> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.ru.md">Русский</a> ·
  <a href="README.ar.md">العربية</a>
</p>

<p>
  <a href="#pourquoi-keyhide">Présentation</a> ·
  <a href="#pont-bidirectionnel-à-quatre-protocoles">4 Protocoles</a> ·
  <a href="#routage-intelligent-et-contrôle-du-contexte">Routage et Contexte</a> ·
  <a href="#interface-bureau-clair-et-sombre">Aperçu UI</a> ·
  <a href="#démarrage-rapide">Démarrage rapide</a> ·
  <a href="#nouveautés-de-la-version-v120-preview">v1.2.0-preview</a>
</p>

</div>

---

## Pourquoi Keyhide

Lorsque vous développez des applications IA ou utilisez des agents de code, disperser vos clés API dans des fichiers `.env`, des scripts de test ou des clients tiers augmente les risques de fuite et rend chaque dépassement de quota bloquant. Keyhide exécute une passerelle locale sur `http://127.0.0.1:7860` pour tout centraliser :

| Pilier | Bénéfice concret |
| :--- | :--- |
| **Isolation locale des clés** | Vos applications n'utilisent qu'une clé locale masquée (`sk-keyhide-...`). Les véritables clés restent chiffrées localement et ne sont injectées qu'au moment de l'appel sortant. |
| **Pont 4 protocoles** | Expose quatre points d'entrée dédiés (**OpenAI Chat**, **OpenAI Responses**, **Anthropic Messages**, **Gemini Native**) avec traduction bidirectionnelle des requêtes, flux SSE, outils et blocs de raisonnement. |
| **Basculement multi-clés** | Associez plusieurs clés par plateforme avec sélection `round-robin`, `priority`, `weighted` ou `random`, et politiques d'erreur `cooldown`, `ignore` ou `disable`. |
| **Garde-fous de contexte** | Définissez `maxContextTokens` par modèle, basculez entre `auto`, `by-model` et `by-path`, et générez en un clic des profils de contexte pour Claude Code. |

<div align="center">
  <img src="image/README/architecture-flow.png" alt="Architecture technique Keyhide v1.2" width="100%" />
  <br />
  <sub><em>Vos outils s'authentifient avec une unique clé locale masquée ; Keyhide gère la traduction protocolaire, le routage et l'injection chiffrée des clés amont.</em></sub>
</div>

---

## Pont bidirectionnel à quatre protocoles

Keyhide sépare chaque protocole client sur sa propre route locale afin d'éviter toute collision de chemins ou de schémas entre SDK et agents.

<div align="center">
  <img src="image/README/protocol-matrix.png" alt="Matrice IR unifiée et 4 protocoles Keyhide" width="100%" />
</div>

| Protocole client | URL de base SDK | Point de terminaison complet | Clients recommandés |
| :--- | :--- | :--- | :--- |
| **OpenAI Chat Completions** | `http://127.0.0.1:7860/chat/v1` | `/chat/v1/chat/completions` | SDK OpenAI standards, NextChat, Open WebUI |
| **OpenAI Responses** | `http://127.0.0.1:7860/responses/v1` | `/responses/v1/responses` | Codex CLI, SDK Responses *(CC Switch : mode URL complète)* |
| **Anthropic Messages** | `http://127.0.0.1:7860/claude` | `/claude/v1/messages` | Claude Code, SDK Anthropic Python/TS |
| **Gemini Native** | `http://127.0.0.1:7860/gemini` | `/gemini/v1beta/models/{model}:generateContent` | SDK Google GenAI, REST Gemini *(SSE via `:streamGenerateContent?alt=sse`)* |

> [!TIP]
> **Routes ciblées par plateforme et rétrocompatibilité** : Préfixez n'importe quel chemin avec `/{platformId}/chat/...`, `/{platformId}/responses/...`, `/{platformId}/claude/...` ou `/{platformId}/gemini/...` pour forcer une plateforme précise. Les anciens préfixes `/v1/...` et `/v1beta/...` restent pris en charge.

<details>
<summary><strong>Détails techniques : moteur IR, passthrough natif et limites de compatibilité</strong></summary>

- **Optimisation par passthrough natif** : Lorsque le protocole entrant et le protocole cible concordent, Keyhide réécrit uniquement le champ `model` par tranche d'octets UTF-8 sans ré-encoder l'ensemble de la requête.
- **Traduction bidirectionnelle via IR unifiée** : Les paires inter-protocoles passent par une représentation intermédiaire couvrant instructions système, historique multi-tours, images multimodales, définitions/appels/résultats d'outils, correspondance des noms d'outils, blocs de réflexion et compteurs de tokens.
- **Alignement flux / non-flux** : Synthèse de trames SSE pour réponses non-streamées lorsque le client attend du streaming, signaux SSE keepalive pendant les phases de raisonnement longues, conservation de `thoughtSignature` pour Gemini et extraction incrémentale de l'usage sur flux SSE compressés.
- **Matrice d'audit complète** : Les différences connues de protocole (comme `previous_response_id` avec état) sont détaillées dans [docs/PROTOCOL-COMPATIBILITY-REVIEW.md](docs/PROTOCOL-COMPATIBILITY-REVIEW.md).

</details>

---

## Routage intelligent et contrôle du contexte

<div align="center">
  <img src="image/README/routing-context.png" alt="Routage par alias, isolation d'erreurs et profils de contexte Keyhide" width="100%" />
</div>

- **Trois modes de routage** : Choisissez entre `auto` (priorité à la plateforme propriétaire de l'alias avec repli protocolaire), `by-model` (correspondance multi-plateformes par nom ou alias) et `by-path` (correspondance stricte selon l'entrée protocolaire ou le préfixe `/{platformId}`), avec prise en charge native du suffixe `[1m]`.
- **Isolation fine des erreurs de clés** : Distingue les pannes d'authentification, de quota ou de limite de débit (`401`, `403`, `429`, etc.) des erreurs `400` liées à la requête ou au contexte afin de ne pas pénaliser une clé saine. Configurez `cooldown`, `ignore` ou `disable` par plateforme.
- **Limites de contexte et profils Claude Code** : Attribuez `maxContextTokens` (`1`–`100 000 000`) aux alias de modèles (calcul conservateur sur le minimum des candidats) et exportez des profils `settings.json` ou PowerShell (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `CLAUDE_CODE_DISABLE_1M_CONTEXT`). Voir [docs/CLAUDE-CODE-CONTEXT.md](docs/CLAUDE-CODE-CONTEXT.md).

---

## Interface bureau clair et sombre

Keyhide est livré comme console Electron compatible thèmes système, clair et sombre (synchronisés dès le premier affichage sans scintillement), icône de zone de notification, raccourcis clavier (`Ctrl+K` accès rapide, `Alt+1`–`Alt+6` onglets) et protection contre la perte de modifications non enregistrées.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-light.png" alt="Tableau de bord Keyhide — Thème clair" />
      <br />
      <sub><strong>Tableau de bord (Clair)</strong> — État du relais, requêtes actives, clé masquée et trafic</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-dark.png" alt="Tableau de bord Keyhide — Thème sombre" />
      <br />
      <sub><strong>Tableau de bord (Sombre)</strong> — Inventaire des plateformes, état des quotas et actions rapides</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-proxy-light.png" alt="Service proxy et points d'entrée" />
      <br />
      <sub><strong>Proxy et Points d'entrée</strong> — Cartes des 4 protocoles, modes de routage et copie en un clic</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-models-dark.png" alt="Catalogue des modèles et routage" />
      <br />
      <sub><strong>Catalogue des modèles</strong> — Alias, variantes `[1m]`, limites de contexte et profil Claude Code</sub>
    </td>
  </tr>
</table>

<div align="center">
  <img src="image/README/ui-logs-dark.png" alt="Journaux de requêtes Keyhide" width="82%" />
  <br />
  <sub><strong>Journaux de requêtes</strong> — Paire protocolaire, route retenue, durée, comptabilisation des tokens et erreurs (jusqu'à 20 000 entrées)</sub>
</div>

---

## Démarrage rapide

### 1. Télécharger la version binaire (Windows x64)

Téléchargez la dernière pré-version depuis [GitHub Releases (`v1.2.0-preview`)](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview) :

| Format | Nom du fichier | Taille | Usage conseillé |
| :--- | :--- | :--- | :--- |
| **Installateur** | [`Keyhide-Setup-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Setup-1.2.0-preview.exe) | 118 Mo | Installation Windows classique avec raccourcis |
| **Version portable** | [`Keyhide-Portable-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Portable-1.2.0-preview.exe) | 153 Mo | Exécution directe sans installation |

<details>
<summary><strong>Sommes de contrôle SHA-256 (v1.2.0-preview)</strong></summary>

```text
5f05d33cfca2a75f3738d096dfef34a76fc066c881bcbc3c61df5587b694824a  Keyhide-Setup-1.2.0-preview.exe
e710be18979393aa399ef8047e681fa87fe736ba42b8fe90a450a29c7ea1df2f  Keyhide-Portable-1.2.0-preview.exe
```

</details>

### 2. Configurer et connecter vos applications

1. **Ajouter une plateforme** : Ouvrez **Plateformes**, renseignez l'URL amont et une ou plusieurs clés API, puis choisissez la stratégie d'équilibrage (`round-robin`, `priority`, `weighted`, `random`) et la politique d'erreur (`cooldown`, `ignore`, `disable`).
2. **Configurer les modèles** : Associez vos alias publics (y compris variantes `[1m]` et `maxContextTokens`) dans **Modèles**.
3. **Démarrer le proxy** : Activez le serveur dans **Service Proxy** (`127.0.0.1:7860` par défaut) et copiez votre clé locale `sk-keyhide-...`.
4. **Pointer vos SDK ou agents** : Utilisez l'URL de base correspondant au protocole souhaité sans jamais exposer vos vraies clés.

<details>
<summary><strong>Exemples rapides SDK et CLI (OpenAI Python, Anthropic Python, Responses API, Gemini Native)</strong></summary>

**OpenAI Chat Completions (SDK Python)**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:7860/chat/v1",
    api_key="sk-keyhide-your-local-access-key",
)

resp = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Bonjour depuis Keyhide !"}],
)
print(resp.choices[0].message.content)
```

**Anthropic Messages (SDK Python)**

```python
import anthropic

client = anthropic.Anthropic(
    base_url="http://127.0.0.1:7860/claude",
    api_key="sk-keyhide-your-local-access-key",
)

msg = client.messages.create(
    model="claude-sonnet-4-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Résume Keyhide en une phrase."}],
)
print(msg.content[0].text)
```

**OpenAI Responses API (cURL)**

```bash
curl http://127.0.0.1:7860/responses/v1/responses \
  -H "Authorization: Bearer sk-keyhide-your-local-access-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4.1",
    "input": "Cite 3 avantages sécurité d un relais IA local."
  }'
```

**Gemini Native (cURL)**

```bash
curl "http://127.0.0.1:7860/gemini/v1beta/models/gemini-2.5-pro:generateContent" \
  -H "x-goog-api-key: sk-keyhide-your-local-access-key" \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "Explique la traduction par IR unifiée."}]}]
  }'
```

</details>

### 3. Compiler depuis les sources

Prérequis : **Node.js 20+** et **npm** :

```bash
git clone https://github.com/relliex/Keyhide.git
cd Keyhide
npm install

# Mode développement (Vite + Electron)
npm run dev

# Vérification TypeScript et build de production
npm run build

# Exécuter les tests backend et protocoles
npm run test:backend

# Générer installateur et version portable Windows x64 dans release/
npm run build:win
```

---

## Nouveautés de la version v1.2.0-preview

- **Moteur IR unifié à 4 protocoles et passthrough natif** : Entrées dédiées `/chat/v1`, `/responses/v1`, `/claude` et `/gemini`, réécriture UTF-8 ciblée du champ modèle, traduction outils/raisonnement, suivi `thoughtSignature`, streaming synthétique et keepalives SSE.
- **Routage avancé et isolation des clés** : Modes `auto` / `by-model` / `by-path`, priorité au propriétaire d'alias, gestion `[1m]` et isolation `cooldown` / `ignore` / `disable` protégeant les clés contre les erreurs `400`.
- **Contrôle du contexte et profils Claude Code** : `maxContextTokens` par modèle, calcul conservateur entre candidats et générateur JSON / PowerShell pour Claude Code.
- **Interface modernisée et performances** : Thèmes clair/sombre/système synchronisés avant premier rendu, raccourcis `Ctrl+K` et `Alt+1..6`, chargement paresseux de Fastify, lecture d'usage SSE compressé et écritures groupées.

Notes de version complètes : [GitHub Releases — v1.2.0-preview](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview).

---

## Sécurité et architecture

- **Surface strictement locale par défaut** : Écoute sur `127.0.0.1`, sonde `/health` locale, vérification en temps constant des clés locales et masquage automatique des secrets dans les journaux.
- **Stockage local chiffré** : Les configurations et clés amont sont chiffrées localement (`AES-256-GCM`) via une clé liée à la machine. Ne partagez jamais votre répertoire de données local ni d'exports non chiffrés.

<details>
<summary><strong>Structure du projet et pile technique</strong></summary>

- **Pile technique** : Electron 45 · React 18 · TypeScript · Vite 8 · Fastify 5 · Tailwind CSS 3 · Zustand · Zod 4

```text
Keyhide/
├── electron/
│   ├── main/                 # Cycle de vie Electron, stockage AES-256-GCM, serveur Fastify
│   │   ├── protocols/        # IR unifiée, traducteurs requêtes/réponses/flux, état de raisonnement
│   │   └── upstream/         # Client HTTP amont, gestionnaire de clés, isolation d'erreurs, usage SSE
│   ├── preload/              # Pont sécurisé et synchronisation de thème pré-affichage
│   └── shared/               # Version, aides protocolaires, routage, profils de contexte, types
├── src/
│   ├── components/           # Barre latérale, détails de connexion, profil Claude Code, composants UI
│   ├── pages/                # Tableau de bord, Plateformes, Modèles, Proxy, Journaux, Paramètres
│   └── stores/               # État applicatif Zustand
├── docs/                     # Matrice de compatibilité protocolaire et guide Claude Code
└── tests/                    # Suites de tests protocoles, routage, stockage et acceptation Windows
```

</details>

---

## Licence

Distribué sous licence [MIT](LICENSE). Maintenu par [relliex](https://github.com/relliex).
