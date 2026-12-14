<div align="center">

<img src="image/README/hero-banner.png" alt="Keyhide — Proxy IA local y protección de claves API" width="100%" />

# Keyhide

**Proxy de retransmisión IA local, bóveda multiplataforma y puente de 4 protocolos**

Mantén tus claves API reales fuera del código y archivos `.env`, equilibra cuotas entre múltiples plataformas con conmutación automática ante fallos y alterna sin fricciones entre OpenAI Chat, OpenAI Responses, Anthropic Messages y Google Gemini desde `127.0.0.1`.

<p>
  <a href="https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview">
    <img src="https://img.shields.io/badge/release-v1.2.0--preview-7c3aed?style=for-the-badge" alt="Versión v1.2.0-preview" />
  </a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-0ea5e9?style=for-the-badge" alt="Windows x64" />
  <img src="https://img.shields.io/badge/Electron-45-47848f?style=for-the-badge&logo=electron&logoColor=white" alt="Electron 45" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-10b981?style=for-the-badge" alt="Licencia MIT" />
  </a>
  <img src="https://img.shields.io/badge/languages-6%20UN%20Official-f59e0b?style=for-the-badge" alt="6 idiomas oficiales de la ONU" />
</p>

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.fr.md">Français</a> ·
  <strong>Español</strong> ·
  <a href="README.ru.md">Русский</a> ·
  <a href="README.ar.md">العربية</a>
</p>

<p>
  <a href="#por-qué-keyhide">Por qué Keyhide</a> ·
  <a href="#puente-bidireccional-de-cuatro-protocolos">4 Protocolos</a> ·
  <a href="#enrutamiento-inteligente-y-control-de-contexto">Enrutamiento y Contexto</a> ·
  <a href="#experiencia-de-escritorio-claro-y-oscuro">Interfaz</a> ·
  <a href="#inicio-rápido">Inicio rápido</a> ·
  <a href="#novedades-en-v120-preview">v1.2.0-preview</a>
</p>

</div>

---

## Por qué Keyhide

Al desarrollar aplicaciones de IA o ejecutar agentes de programación, repartir claves API reales por archivos `.env`, configuraciones de cliente o scripts de prueba multiplica el riesgo de filtración y convierte cada límite de cuota en un bloqueo. Keyhide ejecuta un proxy local en `http://127.0.0.1:7860` para unificarlo todo:

| Pilar | Qué aporta |
| :--- | :--- |
| **Aislamiento local de claves** | Tus apps solo ven una clave local enmascarada (`sk-keyhide-...`). Las claves reales permanecen cifradas en tu equipo y solo se inyectan en la petición saliente. |
| **Puente de 4 protocolos** | Expone entradas locales dedicadas para **OpenAI Chat**, **OpenAI Responses**, **Anthropic Messages** y **Gemini Native**, traduciendo peticiones, flujos SSE, herramientas y bloques de razonamiento. |
| **Conmutación multi-clave** | Vincula múltiples claves por plataforma con balanceo `round-robin`, `priority`, `weighted` o `random` y políticas ante errores `cooldown`, `ignore` o `disable`. |
| **Control de contexto** | Configura `maxContextTokens` por modelo, elige enrutamiento `auto`, `by-model` o `by-path` y genera perfiles de contexto para Claude Code con un clic. |

<div align="center">
  <img src="image/README/architecture-flow.png" alt="Arquitectura técnica Keyhide v1.2" width="100%" />
  <br />
  <sub><em>Tus herramientas se autentican con una sola clave local enmascarada; Keyhide gestiona la traducción de protocolos, el enrutamiento y la inyección cifrada.</em></sub>
</div>

---

## Puente bidireccional de cuatro protocolos

Keyhide separa los protocolos entrantes en cuatro rutas locales dedicadas para que los SDK y agentes nunca colisionen en rutas ni esquemas de carga útil.

<div align="center">
  <img src="image/README/protocol-matrix.png" alt="Matriz IR unificada y 4 protocolos de Keyhide" width="100%" />
</div>

| Protocolo de cliente | Base URL del SDK | Ruta completa del endpoint | Clientes recomendados |
| :--- | :--- | :--- | :--- |
| **OpenAI Chat Completions** | `http://127.0.0.1:7860/chat/v1` | `/chat/v1/chat/completions` | SDKs estándar de OpenAI, NextChat, Open WebUI |
| **OpenAI Responses** | `http://127.0.0.1:7860/responses/v1` | `/responses/v1/responses` | Codex CLI, SDKs Responses *(CC Switch: modo Full URL)* |
| **Anthropic Messages** | `http://127.0.0.1:7860/claude` | `/claude/v1/messages` | Claude Code, SDKs de Anthropic Python/TS |
| **Gemini Native** | `http://127.0.0.1:7860/gemini` | `/gemini/v1beta/models/{model}:generateContent` | Google GenAI SDK, clientes REST Gemini *(streaming vía `:streamGenerateContent?alt=sse`)* |

> [!TIP]
> **Rutas fijadas por plataforma y compatibilidad previa**: Antepón `/{platformId}/chat/...`, `/{platformId}/responses/...`, `/{platformId}/claude/...` o `/{platformId}/gemini/...` para dirigir la petición a una plataforma concreta. Las rutas heredadas `/v1/...` y `/v1beta/...` siguen siendo compatibles.

<details>
<summary><strong>Detalles técnicos: motor IR, passthrough nativo y límites de compatibilidad</strong></summary>

- **Optimización por passthrough nativo**: Cuando el protocolo entrante y el de salida coinciden, Keyhide reenvía la carga de forma nativa reescribiendo el modelo mediante rangos de bytes UTF-8 sin volver a serializar todo el cuerpo JSON.
- **Traducción bidireccional mediante IR unificada**: Las combinaciones entre protocolos pasan por una Representación Intermedia común que cubre instrucciones de sistema, turnos múltiples, imágenes multimodales, esquemas/llamadas/resultados de herramientas, mapeo de nombres de herramientas, bloques de pensamiento y contadores de tokens.
- **Alineación de streaming y no-streaming**: Incluye síntesis de tramas SSE para respuestas no continuas cuando el cliente espera streaming, latidos SSE keepalive durante fases largas de razonamiento, preservación de `thoughtSignature` en Gemini y extracción incremental de uso en SSE comprimidos.
- **Matriz completa de auditoría**: Las diferencias conocidas (como `previous_response_id` con estado frente a proxies sin estado) están documentadas en [docs/PROTOCOL-COMPATIBILITY-REVIEW.md](docs/PROTOCOL-COMPATIBILITY-REVIEW.md).

</details>

---

## Enrutamiento inteligente y control de contexto

<div align="center">
  <img src="image/README/routing-context.png" alt="Enrutamiento por alias, aislamiento de claves y contexto en Keyhide" width="100%" />
</div>

- **Tres modos de enrutamiento**: Alterna globalmente entre `auto` (prioridad del propietario del alias con respaldo consciente del protocolo), `by-model` (coincidencia por ID o alias entre plataformas) y `by-path` (estrictamente según el protocolo de entrada o prefijo `/{platformId}`), con soporte limpio para el sufijo `[1m]`.
- **Aislamiento granular de errores de clave**: Separa fallos de autenticación, cuota o tasa (`401`, `403`, `429`, etc.) de errores `400` de validación o desbordamiento de contexto del cliente, manteniendo sanas las claves válidas. Elige `cooldown`, `ignore` o `disable` por plataforma.
- **Límites de contexto y perfiles Claude Code**: Asigna `maxContextTokens` (`1`–`100,000,000`) a alias de modelos (tomando el mínimo conservador entre candidatos) y genera perfiles `settings.json` / PowerShell (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `CLAUDE_CODE_DISABLE_1M_CONTEXT`). Consulta [docs/CLAUDE-CODE-CONTEXT.md](docs/CLAUDE-CODE-CONTEXT.md).

---

## Experiencia de escritorio claro y oscuro

Keyhide ofrece una consola Electron con temas claro, oscuro y automático del sistema (sincronizados antes del primer pintado para evitar parpadeos), bandeja del sistema, atajos de teclado (`Ctrl+K` salto rápido, `Alt+1`–`Alt+6` pestañas) y protección frente a cambios sin guardar.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-light.png" alt="Panel principal Keyhide — Tema claro" />
      <br />
      <sub><strong>Panel principal (Claro)</strong> — Salud del proxy, peticiones activas, clave enmascarada y tráfico</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-dark.png" alt="Panel principal Keyhide — Tema oscuro" />
      <br />
      <sub><strong>Panel principal (Oscuro)</strong> — Inventario de plataformas, estado de cuotas y accesos rápidos</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-proxy-light.png" alt="Servicio proxy y rutas de protocolo" />
      <br />
      <sub><strong>Proxy y Rutas</strong> — Tarjetas de los 4 protocolos, modos de enrutamiento y copia en un clic</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-models-dark.png" alt="Catálogo de modelos y alias" />
      <br />
      <sub><strong>Catálogo de modelos</strong> — Alias, variantes `[1m]`, límites de contexto y perfil Claude Code</sub>
    </td>
  </tr>
</table>

<div align="center">
  <img src="image/README/ui-logs-dark.png" alt="Registros de peticiones de Keyhide" width="82%" />
  <br />
  <sub><strong>Registros de peticiones</strong> — Par de protocolos, ruta seleccionada, duración, tokens y diagnóstico de errores (hasta 20,000 registros)</sub>
</div>

---

## Inicio rápido

### 1. Descargar compilación binaria (Windows x64)

Descarga la última versión preliminar desde [GitHub Releases (`v1.2.0-preview`)](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview):

| Paquete | Archivo | Tamaño | Recomendado para |
| :--- | :--- | :--- | :--- |
| **Instalador** | [`Keyhide-Setup-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Setup-1.2.0-preview.exe) | 118 MB | Instalación estándar en Windows con accesos directos |
| **Portátil** | [`Keyhide-Portable-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Portable-1.2.0-preview.exe) | 153 MB | Ejecución directa sin instalar |

<details>
<summary><strong>Sumas de verificación SHA-256 (v1.2.0-preview)</strong></summary>

```text
5f05d33cfca2a75f3738d096dfef34a76fc066c881bcbc3c61df5587b694824a  Keyhide-Setup-1.2.0-preview.exe
e710be18979393aa399ef8047e681fa87fe736ba42b8fe90a450a29c7ea1df2f  Keyhide-Portable-1.2.0-preview.exe
```

</details>

### 2. Configurar y conectar tus aplicaciones

1. **Añade una plataforma**: En **Plataformas**, registra el endpoint de destino y una o más claves API, seleccionando estrategia de balanceo (`round-robin`, `priority`, `weighted`, `random`) y política de error (`cooldown`, `ignore`, `disable`).
2. **Define modelos y alias**: Configura nombres públicos (incluidas variantes `[1m]` y `maxContextTokens`) en **Modelos**.
3. **Inicia el proxy**: Activa el servidor en **Servicio Proxy** (`127.0.0.1:7860` por defecto) y copia tu clave local `sk-keyhide-...`.
4. **Conecta tus SDKs o agentes**: Apunta la URL base al protocolo correspondiente sin volver a exponer tus claves reales.

<details>
<summary><strong>Ejemplos rápidos SDK y CLI (OpenAI Python, Anthropic Python, Responses API, Gemini Native)</strong></summary>

**OpenAI Chat Completions (Python SDK)**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:7860/chat/v1",
    api_key="sk-keyhide-your-local-access-key",
)

resp = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "¡Hola desde Keyhide!"}],
)
print(resp.choices[0].message.content)
```

**Anthropic Messages (Python SDK)**

```python
import anthropic

client = anthropic.Anthropic(
    base_url="http://127.0.0.1:7860/claude",
    api_key="sk-keyhide-your-local-access-key",
)

msg = client.messages.create(
    model="claude-sonnet-4-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Resume Keyhide en una línea."}],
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
    "input": "Enumera 3 beneficios de seguridad de un proxy IA local."
  }'
```

**Gemini Native (cURL)**

```bash
curl "http://127.0.0.1:7860/gemini/v1beta/models/gemini-2.5-pro:generateContent" \
  -H "x-goog-api-key: sk-keyhide-your-local-access-key" \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "Explica la traducción mediante IR unificada."}]}]
  }'
```

</details>

### 3. Compilar desde el código fuente

Requiere **Node.js 20+** y **npm**:

```bash
git clone https://github.com/relliex/Keyhide.git
cd Keyhide
npm install

# Ejecutar en modo desarrollo (Vite + Electron)
npm run dev

# Comprobación de tipos y compilación de producción
npm run build

# Ejecutar pruebas unitarias del backend y protocolos
npm run test:backend

# Empaquetar instalador y portátil Windows x64 en release/
npm run build:win
```

---

## Novedades en v1.2.0-preview

- **IR unificada de 4 protocolos y passthrough nativo**: Entradas separadas `/chat/v1`, `/responses/v1`, `/claude` y `/gemini`, reescritura por bytes UTF-8, traducción bidireccional de herramientas y razonamiento, conservación de `thoughtSignature`, streaming sintético y keepalives SSE.
- **Enrutamiento avanzado y aislamiento de claves**: Modos `auto` / `by-model` / `by-path`, precedencia del propietario de alias, manejo de `[1m]` y políticas `cooldown` / `ignore` / `disable` que evitan penalizar claves ante errores `400`.
- **Control de contexto y perfiles Claude Code**: Límites `maxContextTokens`, cálculo conservador entre candidatos y generador JSON / PowerShell para Claude Code.
- **UI modernizada y rendimiento**: Temas claro/oscuro/sistema sincronizados sin parpadeo, atajos `Ctrl+K` y `Alt+1..6`, carga diferida de Fastify, seguimiento incremental de uso SSE comprimido y escrituras agrupadas.

Consulta las notas completas en [GitHub Releases — v1.2.0-preview](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview).

---

## Seguridad y arquitectura

- **Superficie solo local por defecto**: Vinculado a `127.0.0.1`, expone `/health` para comprobaciones locales, valida claves locales en tiempo constante y oculta secretos en los registros.
- **Almacenamiento local cifrado**: Las plataformas y claves API se cifran localmente (`AES-256-GCM`) con una clave vinculada al equipo. No compartas tu carpeta de datos ni exportaciones sin cifrar.

<details>
<summary><strong>Estructura del proyecto y stack tecnológico</strong></summary>

- **Stack técnico**: Electron 45 · React 18 · TypeScript · Vite 8 · Fastify 5 · Tailwind CSS 3 · Zustand · Zod 4

```text
Keyhide/
├── electron/
│   ├── main/                 # Ciclo de vida, almacenamiento AES-256-GCM y proxy Fastify
│   │   ├── protocols/        # IR unificada, traductores de petición/respuesta/stream y razonamiento
│   │   └── upstream/         # Cliente HTTP saliente, gestor de claves, aislamiento y uso SSE
│   ├── preload/              # Context bridge y sincronización previa del tema
│   └── shared/               # Versión, utilidades de protocolo, enrutamiento, perfiles y tipos
├── src/
│   ├── components/           # Barra lateral, detalles de conexión, perfil Claude Code, componentes UI
│   ├── pages/                # Panel, Plataformas, Modelos, Proxy, Registros, Configuración
│   └── stores/               # Estado de aplicación con Zustand
├── docs/                     # Matriz de compatibilidad de protocolos y guía de contexto Claude Code
└── tests/                    # Pruebas de matriz de protocolos, enrutamiento, almacenamiento y Windows
```

</details>

---

## Licencia

Publicado bajo la [Licencia MIT](LICENSE). Mantenido por [relliex](https://github.com/relliex).
