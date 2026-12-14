<div align="center">

<img src="image/README/hero-banner.png" alt="Keyhide — локальный ИИ-прокси и защита API-ключей" width="100%" />

# Keyhide

**Локальный ИИ-ретранслятор, защищённое хранилище ключей и шлюз 4 протоколов**

Храните настоящие API-ключи отдельно от исходного кода и `.env`, распределяйте квоты между платформами с автоматическим переключением при сбоях и свободно работайте с OpenAI Chat, OpenAI Responses, Anthropic Messages и Google Gemini через `127.0.0.1`.

<p>
  <a href="https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview">
    <img src="https://img.shields.io/badge/release-v1.2.0--preview-7c3aed?style=for-the-badge" alt="Версия v1.2.0-preview" />
  </a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-0ea5e9?style=for-the-badge" alt="Windows x64" />
  <img src="https://img.shields.io/badge/Electron-45-47848f?style=for-the-badge&logo=electron&logoColor=white" alt="Electron 45" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-10b981?style=for-the-badge" alt="Лицензия MIT" />
  </a>
  <img src="https://img.shields.io/badge/languages-6%20UN%20Official-f59e0b?style=for-the-badge" alt="6 официальных языков ООН" />
</p>

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.es.md">Español</a> ·
  <strong>Русский</strong> ·
  <a href="README.ar.md">العربية</a>
</p>

<p>
  <a href="#зачем-нужен-keyhide">Преимущества</a> ·
  <a href="#двусторонний-мост-четырёх-протоколов">4 протокола</a> ·
  <a href="#умная-маршрутизация-и-управление-контекстом">Маршрутизация и контекст</a> ·
  <a href="#десктопный-интерфейс-светлая-и-тёмная-темы">Интерфейс</a> ·
  <a href="#быстрый-старт">Быстрый старт</a> ·
  <a href="#что-нового-в-v120-preview">v1.2.0-preview</a>
</p>

</div>

---

## Зачем нужен Keyhide

При разработке ИИ-приложений и использовании кодинг-агентов хранение настоящих API-ключей в `.env`, клиентских настройках или тестовых скриптах повышает риск утечки, а исчерпание лимита одного ключа останавливает работу. Keyhide запускает локальный настольный шлюз на `http://127.0.0.1:7860` и решает эти задачи комплексно:

| Основа | Что это даёт |
| :--- | :--- |
| **Локальная изоляция ключей** | Приложения видят только локальный маскированный ключ (`sk-keyhide-...`). Реальные ключи хранятся локально в зашифрованном виде и подставляются только при исходящем запросе. |
| **Мост 4 протоколов** | Предоставляет раздельные локальные точки входа для **OpenAI Chat**, **OpenAI Responses**, **Anthropic Messages** и **Gemini Native** с двусторонней трансляцией запросов, SSE-потоков, инструментов и блоков рассуждений. |
| **Отказоустойчивость нескольких ключей** | Привязывайте несколько ключей к платформе со стратегиями `round-robin`, `priority`, `weighted` или `random` и политиками ошибок `cooldown`, `ignore` или `disable`. |
| **Контроль контекста** | Задавайте `maxContextTokens` для моделей, выбирайте режимы `auto`, `by-model` или `by-path` и экспортируйте профили контекста Claude Code в один клик. |

<div align="center">
  <img src="image/README/architecture-flow.png" alt="Техническая архитектура Keyhide v1.2" width="100%" />
  <br />
  <sub><em>Ваши инструменты используют единый локальный псевдоключ; Keyhide берёт на себя трансляцию протоколов, маршрутизацию и зашифрованную подстановку ключей.</em></sub>
</div>

---

## Двусторонний мост четырёх протоколов

Keyhide разделяет клиентские протоколы на четыре независимые локальные точки входа, чтобы SDK и агенты не конфликтовали ни по путям, ни по форматам JSON.

<div align="center">
  <img src="image/README/protocol-matrix.png" alt="Единый IR-движок и матрица 4 протоколов Keyhide" width="100%" />
</div>

| Протокол клиента | Базовый URL для SDK | Полный путь эндпоинта | Подходящие клиенты |
| :--- | :--- | :--- | :--- |
| **OpenAI Chat Completions** | `http://127.0.0.1:7860/chat/v1` | `/chat/v1/chat/completions` | Стандартные OpenAI SDK, NextChat, Open WebUI |
| **OpenAI Responses** | `http://127.0.0.1:7860/responses/v1` | `/responses/v1/responses` | Codex CLI, Responses SDK *(CC Switch: режим Full URL)* |
| **Anthropic Messages** | `http://127.0.0.1:7860/claude` | `/claude/v1/messages` | Claude Code, Anthropic Python/TS SDK |
| **Gemini Native** | `http://127.0.0.1:7860/gemini` | `/gemini/v1beta/models/{model}:generateContent` | Google GenAI SDK, Gemini REST *(SSE через `:streamGenerateContent?alt=sse`)* |

> [!TIP]
> **Привязка к платформе и совместимость**: Добавьте префикс `/{platformId}/chat/...`, `/{platformId}/responses/...`, `/{platformId}/claude/...` или `/{platformId}/gemini/...` для принудительной маршрутизации на выбранную платформу. Прежние пути `/v1/...` и `/v1beta/...` сохраняют совместимость.

<details>
<summary><strong>Технические детали: IR-движок, нативный passthrough и границы совместимости</strong></summary>

- **Оптимизация нативного passthrough**: Когда входящий и исходящий протоколы совпадают, Keyhide пересылает запрос напрямую, переписывая только имя модели по UTF-8 байтовому диапазону без полной перекодировки JSON.
- **Двусторонняя трансляция через единое IR**: Межпротокольные пары преобразуются через промежуточное представление с поддержкой системных инструкций, многоходовых диалогов, изображений, схем/вызовов/результатов инструментов, сопоставления имён инструментов, блоков рассуждений и учёта токенов.
- **Выравнивание потокового и непотокового режимов**: Синтез SSE-фреймов из обычных ответов для потоковых клиентов, SSE keepalive при длительных рассуждениях, сохранение `thoughtSignature` в Gemini и инкрементальный разбор токенов из сжатых SSE-потоков.
- **Полная матрица аудита**: Известные ограничения (например, `previous_response_id` с состоянием при работе через безсостояний прокси) описаны в [docs/PROTOCOL-COMPATIBILITY-REVIEW.md](docs/PROTOCOL-COMPATIBILITY-REVIEW.md).

</details>

---

## Умная маршрутизация и управление контекстом

<div align="center">
  <img src="image/README/routing-context.png" alt="Маршрутизация псевдонимов, изоляция ошибок ключей и профиль контекста Keyhide" width="100%" />
</div>

- **Три режима маршрутизации**: Глобальное переключение между `auto` (приоритет владельца псевдонима с протокольным откатом), `by-model` (поиск модели/псевдонима по всем платформам) и `by-path` (строго по протоколу пути или префиксу `/{platformId}`), с корректной обработкой суффикса `[1m]`.
- **Точная изоляция ошибок ключей**: Отделяет сбои авторизации, квот и лимитов (`401`, `403`, `429` и др.) от клиентских ошибок валидации или переполнения контекста `400`, сохраняя работоспособные ключи активными. Настраиваются политики `cooldown`, `ignore` и `disable`.
- **Лимиты контекста и профили Claude Code**: Назначайте `maxContextTokens` (`1`–`100,000,000`) псевдонимам моделей (с выбором консервативного минимума среди кандидатов) и создавайте профили `settings.json` / PowerShell (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `CLAUDE_CODE_DISABLE_1M_CONTEXT`). Подробнее в [docs/CLAUDE-CODE-CONTEXT.md](docs/CLAUDE-CODE-CONTEXT.md).

---

## Десктопный интерфейс: светлая и тёмная темы

Keyhide поставляется как настольное приложение Electron со светлой, тёмной и системной темами (без мерцания при первом рендере), значком в системном трее, горячими клавишами (`Ctrl+K` для быстрого перехода, `Alt+1`–`Alt+6` для вкладок) и защитой от потери несохранённых изменений.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-light.png" alt="Панель управления Keyhide — Светлая тема" />
      <br />
      <sub><strong>Панель управления (Светлая)</strong> — Статус прокси, активные запросы, маскированный ключ и трафик</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-dark.png" alt="Панель управления Keyhide — Тёмная тема" />
      <br />
      <sub><strong>Панель управления (Тёмная)</strong> — Сводка по платформам, квотам и быстрым действиям</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-proxy-light.png" alt="Сервис прокси и конечные точки" />
      <br />
      <sub><strong>Прокси и эндпоинты</strong> — Карточки 4 протоколов, режимы маршрутизации и копирование в один клик</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-models-dark.png" alt="Каталог моделей и маршрутизация" />
      <br />
      <sub><strong>Каталог моделей</strong> — Псевдонимы, варианты `[1m]`, лимиты контекста и профиль Claude Code</sub>
    </td>
  </tr>
</table>

<div align="center">
  <img src="image/README/ui-logs-dark.png" alt="Журнал запросов Keyhide" width="82%" />
  <br />
  <sub><strong>Журнал запросов</strong> — Пара протоколов, выбранный маршрут, задержка, учёт токенов и диагностика ошибок (до 20 000 записей)</sub>
</div>

---

## Быстрый старт

### 1. Скачать готовую сборку (Windows x64)

Скачайте актуальную предварительную сборку на странице [GitHub Releases (`v1.2.0-preview`)](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview):

| Тип сборки | Файл | Размер | Назначение |
| :--- | :--- | :--- | :--- |
| **Установщик** | [`Keyhide-Setup-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Setup-1.2.0-preview.exe) | 118 МБ | Стандартная установка в Windows с ярлыками |
| **Портативная** | [`Keyhide-Portable-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Portable-1.2.0-preview.exe) | 153 МБ | Запуск напрямую без установки |

<details>
<summary><strong>Контрольные суммы SHA-256 (v1.2.0-preview)</strong></summary>

```text
5f05d33cfca2a75f3738d096dfef34a76fc066c881bcbc3c61df5587b694824a  Keyhide-Setup-1.2.0-preview.exe
e710be18979393aa399ef8047e681fa87fe736ba42b8fe90a450a29c7ea1df2f  Keyhide-Portable-1.2.0-preview.exe
```

</details>

### 2. Настройка и подключение клиентов

1. **Добавьте платформу**: В разделе **Платформы** укажите адрес провайдера и один или несколько API-ключей, выберите балансировку (`round-robin`, `priority`, `weighted`, `random`) и политику ошибок (`cooldown`, `ignore`, `disable`).
2. **Настройте модели**: Задайте публичные псевдонимы (включая `[1m]` и `maxContextTokens`) в разделе **Модели**.
3. **Запустите прокси**: Включите локальный сервер в **Прокси-сервис** (по умолчанию `127.0.0.1:7860`) и скопируйте локальный ключ `sk-keyhide-...`.
4. **Подключите SDK или агента**: Укажите соответствующий Base URL в приложении и используйте только маскированный ключ.

<details>
<summary><strong>Примеры для SDK и CLI (OpenAI Python, Anthropic Python, Responses API, Gemini Native)</strong></summary>

**OpenAI Chat Completions (Python SDK)**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:7860/chat/v1",
    api_key="sk-keyhide-your-local-access-key",
)

resp = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Привет из Keyhide!"}],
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
    messages=[{"role": "user", "content": "Опиши Keyhide в одной фразе."}],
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
    "input": "Назови 3 преимущества безопасности локального ИИ-прокси."
  }'
```

**Gemini Native (cURL)**

```bash
curl "http://127.0.0.1:7860/gemini/v1beta/models/gemini-2.5-pro:generateContent" \
  -H "x-goog-api-key: sk-keyhide-your-local-access-key" \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "Объясни трансляцию протоколов через единое IR."}]}]
  }'
```

</details>

### 3. Сборка из исходного кода

Требуются **Node.js 20+** и **npm**:

```bash
git clone https://github.com/relliex/Keyhide.git
cd Keyhide
npm install

# Запуск в режиме разработки (Vite + Electron)
npm run dev

# Проверка типов и сборка production-бандла
npm run build

# Запуск модульных и протокольных тестов backend
npm run test:backend

# Сборка установщика и портативной версии Windows x64 в release/
npm run build:win
```

---

## Что нового в v1.2.0-preview

- **Единый IR-движок для 4 протоколов и нативный passthrough**: Отдельные точки входа `/chat/v1`, `/responses/v1`, `/claude` и `/gemini`, точечная UTF-8 подстановка модели, двусторонняя трансляция инструментов и рассуждений, сохранение `thoughtSignature`, синтетический стриминг и SSE keepalive.
- **Умная маршрутизация и изоляция ключей**: Режимы `auto` / `by-model` / `by-path`, приоритет владельца псевдонима, суффикс `[1m]` и политики `cooldown` / `ignore` / `disable`, защищающие ключи от клиентских ошибок `400`.
- **Управление контекстом и профили Claude Code**: Ограничения `maxContextTokens`, консервативный расчёт среди кандидатов и генератор конфигураций JSON / PowerShell для Claude Code.
- **Обновлённый интерфейс и производительность**: Светлая/тёмная/системная темы без мерцания при старте, горячие клавиши `Ctrl+K` и `Alt+1..6`, ленивая загрузка Fastify, разбор токенов из сжатого SSE и пакетное сохранение данных.

Полный список изменений доступен на [GitHub Releases — v1.2.0-preview](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview).

---

## Безопасность и архитектура

- **Только локальный интерфейс по умолчанию**: Привязка к `127.0.0.1`, локальная проверка `/health`, сравнение локальных ключей за постоянное время и маскирование секретов в логах.
- **Локальное шифрование данных**: Конфигурации платформ и реальные API-ключи шифруются локально (`AES-256-GCM`) ключом, привязанным к машине. Не передавайте локальный каталог данных и незашифрованные экспорты третьим лицам.

<details>
<summary><strong>Структура проекта и стек технологий</strong></summary>

- **Стек**: Electron 45 · React 18 · TypeScript · Vite 8 · Fastify 5 · Tailwind CSS 3 · Zustand · Zod 4

```text
Keyhide/
├── electron/
│   ├── main/                 # Жизненный цикл, хранилище AES-256-GCM, Fastify-прокси
│   │   ├── protocols/        # Единое IR, трансляторы запросов/ответов/потоков, рассуждения
│   │   └── upstream/         # HTTP-клиент, менеджер ключей, изоляция ошибок, учёт SSE
│   ├── preload/              # Контекстный мост и предсинхронизация темы
│   └── shared/               # Версия, протокольные утилиты, маршрутизация, профили и типы
├── src/
│   ├── components/           # Сайдбар, детали подключения, профиль Claude Code, UI-элементы
│   ├── pages/                # Панель, Платформы, Модели, Прокси, Логи, Настройки
│   └── stores/               # Хранилище состояния Zustand
├── docs/                     # Матрица совместимости протоколов и руководство по Claude Code
└── tests/                    # Тесты протоколов, маршрутизации, хранилища и приёмки Windows
```

</details>

---

## Лицензия

Распространяется под лицензией [MIT](LICENSE). Автор и сопровождающий: [relliex](https://github.com/relliex).
