<div align="center">

<img src="image/README/hero-banner.png" alt="Keyhide — وكيل ذكاء اصطناعي محلي وحماية مفاتيح API" width="100%" />

# Keyhide

**وكيل بث محلي للذكاء الاصطناعي، خزينة مفاتيح متعددة المنصات، وجسر لأربعة بروتوكولات**

احفظ مفاتيح API الحقيقية بعيداً عن شيفراتك وملفات `.env`، ووازن الحصص عبر عدة منصات مع التبديل التلقائي عند الفشل، وتنقّل بسلاسة بين OpenAI Chat وOpenAI Responses وAnthropic Messages وGoogle Gemini عبر `127.0.0.1`.

<p>
  <a href="https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview">
    <img src="https://img.shields.io/badge/release-v1.2.0--preview-7c3aed?style=for-the-badge" alt="الإصدار v1.2.0-preview" />
  </a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-0ea5e9?style=for-the-badge" alt="Windows x64" />
  <img src="https://img.shields.io/badge/Electron-45-47848f?style=for-the-badge&logo=electron&logoColor=white" alt="Electron 45" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-10b981?style=for-the-badge" alt="رخصة MIT" />
  </a>
  <img src="https://img.shields.io/badge/languages-6%20UN%20Official-f59e0b?style=for-the-badge" alt="6 لغات رسمية للأمم المتحدة" />
</p>

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.ru.md">Русский</a> ·
  <strong>العربية</strong>
</p>

<p>
  <a href="#لماذا-keyhide">لماذا Keyhide</a> ·
  <a href="#جسر-ثنائي-الاتجاه-لأربعة-بروتوكولات">البروتوكولات الأربعة</a> ·
  <a href="#التوجيه-الذكي-والتحكم-في-السياق">التوجيه والسياق</a> ·
  <a href="#تجربة-سطح-المكتب-المظهر-الفاتح-والداكن">واجهة التطبيق</a> ·
  <a href="#البدء-السريع">البدء السريع</a> ·
  <a href="#الجديد-في-v120-preview">v1.2.0-preview</a>
</p>

</div>

---

<div dir="rtl">

## لماذا Keyhide

عند تطوير تطبيقات الذكاء الاصطناعي أو تشغيل وكلاء البرمجة، يؤدي توزيع مفاتيح API الأصلية داخل ملفات `.env` وإعدادات العملاء ونصوص الاختبار إلى رفع خطر التسريب وتوقف العمل فور نفاد حصة مفتاح واحد. يشغّل **Keyhide** وكيلاً محلياً لسطح المكتب على `http://127.0.0.1:7860` لحل ذلك بشكل موحد:

</div>

| الركيزة | الفائدة العملية |
| :--- | :--- |
| **عزل محلي للمفاتيح** | لا ترى التطبيقات سوى مفتاح وصول محلي مقنّع (`sk-keyhide-...`). تبقى مفاتيح المزوّدين مشفرة محلياً ولا تُحقن إلا عند الطلب الصادر للمنبع. |
| **جسر 4 بروتوكولات** | نقاط دخول محلية مخصصة لبروتوكولات **OpenAI Chat** و**OpenAI Responses** و**Anthropic Messages** و**Gemini Native** مع ترجمة ثنائية الاتجاه للطلبات وتدفقات SSE والأدوات وكتل التفكير. |
| **تحمل أخطاء متعدد المفاتيح** | اربط عدة مفاتيح لكل منصة مع استراتيجيات `round-robin` أو `priority` أو `weighted` أو `random`، وسياسات أخطاء `cooldown` أو `ignore` أو `disable`. |
| **حدود السياق ووكلاء البرمجة** | اضبط `maxContextTokens` لكل نموذج، واختر أوضاع التوجيه `auto` أو `by-model` أو `by-path`، وصدّر ملفات تعريف السياق لـ Claude Code بنقرة واحدة. |

<div align="center">
  <img src="image/README/architecture-flow.png" alt="البنية التقنية لـ Keyhide v1.2" width="100%" />
  <br />
  <sub><em>تتصل أدواتك بمفتاح محلي مقنّع واحد؛ ويتولى Keyhide ترجمة البروتوكول والتوجيه وحقن المفاتيح المشفرة.</em></sub>
</div>

---

<div dir="rtl">

## جسر ثنائي الاتجاه لأربعة بروتوكولات

يفصل Keyhide البروتوكولات الواردة إلى أربعة مسارات محلية مستقلة حتى لا تتعارض حزم SDK أو وكلاء البرمجة في المسارات أو بنية الحقول.

</div>

<div align="center">
  <img src="image/README/protocol-matrix.png" alt="مصفوفة IR الموحدة والبروتوكولات الأربعة في Keyhide" width="100%" />
</div>

| بروتوكول العميل | عنوان الأساس SDK Base URL | مسار نقطة النهاية الكامل | العملاء الأنسب |
| :--- | :--- | :--- | :--- |
| **OpenAI Chat Completions** | `http://127.0.0.1:7860/chat/v1` | `/chat/v1/chat/completions` | حزم OpenAI القياسية، NextChat، Open WebUI |
| **OpenAI Responses** | `http://127.0.0.1:7860/responses/v1` | `/responses/v1/responses` | Codex CLI، حزم Responses *(CC Switch: وضع Full URL)* |
| **Anthropic Messages** | `http://127.0.0.1:7860/claude` | `/claude/v1/messages` | Claude Code، حزم Anthropic Python/TS |
| **Gemini Native** | `http://127.0.0.1:7860/gemini` | `/gemini/v1beta/models/{model}:generateContent` | Google GenAI SDK، عملاء Gemini REST *(البث عبر `:streamGenerateContent?alt=sse`)* |

> [!TIP]
> **توجيه مخصص لمنصة محددة والتوافق السابق**: أضف البادئة `/{platformId}/chat/...` أو `/{platformId}/responses/...` أو `/{platformId}/claude/...` أو `/{platformId}/gemini/...` لفرض التوجيه إلى منصة معينة. المسارات القديمة `/v1/...` و`/v1beta/...` ما زالت مدعومة.

<details>
<summary><strong>تفاصيل تقنية: محرك IR، التمرير المباشر الأصلي، وحدود التوافق</strong></summary>

- **تحسين التمرير المباشر (Native Passthrough)**: عندما يتطابق بروتوكول العميل مع بروتوكول المنبع، يعيد Keyhide توجيه الطلب مباشرة عبر استبدال اسم النموذج بنطاق بايتات UTF-8 دون إعادة ترميز بقية حمولة JSON.
- **الترجمة ثنائية الاتجاه عبر التمثيل الوسيط الموحد (IR)**: تمر جميع التحويلات عبر تمثيل موحد يشمل تعليمات النظام، المحادثات متعددة الأدوار، الصور متعددة الوسائط، تعريفات واستدعاءات ونتائج الأدوات، مواءمة أسماء الأدوات، مقاطع التفكير، وإحصاءات الرموز.
- **مواءمة البث المباشر وغير المباشر**: يتضمن توليد إطارات SSE اصطناعية عند الحاجة إلى بث لردود غير متدفقة، وإشارات SSE keepalive أثناء مراحل التفكير الطويلة، وحفظ `thoughtSignature` لـ Gemini، واستخلاص الاستهلاك تدريجياً من تدفقات SSE المضغوطة.
- **مصفوفة المراجعة الكاملة**: الفروقات المعروفة مثل `previous_response_id` ذي الحالة موثقة في [docs/PROTOCOL-COMPATIBILITY-REVIEW.md](docs/PROTOCOL-COMPATIBILITY-REVIEW.md).

</details>

---

<div dir="rtl">

## التوجيه الذكي والتحكم في السياق

</div>

<div align="center">
  <img src="image/README/routing-context.png" alt="التوجيه بالأسماء المستعارة، عزل أخطاء المفاتيح، وملف السياق في Keyhide" width="100%" />
</div>

<div dir="rtl">

- **ثلاثة أوضاع للتوجيه**: بدّل عالمياً بين `auto` (أولوية مالك الاسم المستعار مع تراجع واعٍ بالبروتوكول)، و`by-model` (مطابقة اسم النموذج أو الاسم المستعار عبر المنصات)، و`by-path` (مطابقة صارمة وفق بروتوكول المسار أو البادئة `/{platformId}`), مع معالجة سلسة للاحقة `[1m]`.
- **عزل دقيق لأخطاء المفاتيح**: يفصل بين أعطال المصادقة والحصة والحدود (`401`، `403`، `429` وغيرها) وأخطاء التحقق أو تجاوز السياق من جهة العميل (`400`) حتى تبقى المفاتيح السليمة نشطة، مع خيارات `cooldown` و`ignore` و`disable` لكل منصة.
- **حدود السياق وملفات Claude Code**: حدد `maxContextTokens` (`1`–`100,000,000`) للأسماء المستعارة (باستخدام الحد الأدنى المحافظ بين المرشحين) وولّد ملفات `settings.json` وPowerShell (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`، `CLAUDE_CODE_AUTO_COMPACT_WINDOW`، `CLAUDE_CODE_MAX_OUTPUT_TOKENS`، `CLAUDE_CODE_DISABLE_1M_CONTEXT`). راجع [docs/CLAUDE-CODE-CONTEXT.md](docs/CLAUDE-CODE-CONTEXT.md).

---

## تجربة سطح المكتب: المظهر الفاتح والداكن

يأتي Keyhide كواجهة سطح مكتب مبنية على Electron تدعم المظهر الفاتح والداكن ومظهر النظام (مع مزامنة فورية قبل الرسم الأول لمنع الوميض)، وشريط النظام، واختصارات لوحة المفاتيح (`Ctrl+K` للانتقال السريع و`Alt+1`–`Alt+6` للتبويبات)، وحماية التغييرات غير المحفوظة.

</div>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-light.png" alt="لوحة تحكم Keyhide — المظهر الفاتح" />
      <br />
      <sub><strong>لوحة التحكم (فاتح)</strong> — حالة الوكيل، الطلبات النشطة، المفتاح المقنّع، وحركة البيانات</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-dashboard-dark.png" alt="لوحة تحكم Keyhide — المظهر الداكن" />
      <br />
      <sub><strong>لوحة التحكم (داكن)</strong> — جرد المنصات، جاهزية المفاتيح، وإجراءات الوصول السريع</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="image/README/ui-proxy-light.png" alt="خدمة الوكيل ونقاط البروتوكولات" />
      <br />
      <sub><strong>الوكيل ونقاط الاتصال</strong> — بطاقات البروتوكولات الأربعة، أوضاع التوجيه، والنسخ بنقرة واحدة</sub>
    </td>
    <td width="50%" align="center">
      <img src="image/README/ui-models-dark.png" alt="دليل النماذج والتوجيه" />
      <br />
      <sub><strong>دليل النماذج</strong> — الأسماء المستعارة، لاحقة `[1m]`، حدود السياق، وملف Claude Code</sub>
    </td>
  </tr>
</table>

<div align="center">
  <img src="image/README/ui-logs-dark.png" alt="سجل طلبات Keyhide" width="82%" />
  <br />
  <sub><strong>سجل الطلبات</strong> — زوج البروتوكول، المسار المطابق، المدة، احتساب الرموز، وفحص الأخطاء (حتى 20,000 سجل)</sub>
</div>

---

<div dir="rtl">

## البدء السريع

### 1. تنزيل الإصدار الجاهز (Windows x64)

نزّل أحدث إصدار تجريبي من [GitHub Releases (`v1.2.0-preview`)](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview):

</div>

| الحزمة | اسم الملف | الحجم | الأنسب لـ |
| :--- | :--- | :--- | :--- |
| **برنامج التثبيت** | [`Keyhide-Setup-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Setup-1.2.0-preview.exe) | 118 MB | تثبيت Windows القياسي مع اختصارات قائمة ابدأ |
| **النسخة المحمولة** | [`Keyhide-Portable-1.2.0-preview.exe`](https://github.com/relliex/Keyhide/releases/download/v1.2.0-preview/Keyhide-Portable-1.2.0-preview.exe) | 153 MB | تشغيل مباشر بدون تثبيت |

<details>
<summary><strong>بصمات التحقق SHA-256 (v1.2.0-preview)</strong></summary>

```text
5f05d33cfca2a75f3738d096dfef34a76fc066c881bcbc3c61df5587b694824a  Keyhide-Setup-1.2.0-preview.exe
e710be18979393aa399ef8047e681fa87fe736ba42b8fe90a450a29c7ea1df2f  Keyhide-Portable-1.2.0-preview.exe
```

</details>

<div dir="rtl">

### 2. إعداد المنصات وربط تطبيقاتك

1. **إضافة منصة**: افتح **Platforms**، وأدخل عنوان المزود ومفتاح API واحداً أو أكثر، واختر استراتيجية التوزيع (`round-robin`، `priority`، `weighted`، `random`) وسياسة الأخطاء (`cooldown`، `ignore`، `disable`).
2. **تحديد النماذج والأسماء المستعارة**: عيّن أسماء النماذج العامة (بما فيها `[1m]` و`maxContextTokens`) في **Models**.
3. **تشغيل الوكيل**: فعّل الخادم في **Proxy Service** (افتراضياً `127.0.0.1:7860`) وانسخ مفتاح الوصول المحلي `sk-keyhide-...`.
4. **ربط SDK أو الوكيل البرمجي**: وجّه عنوان Base URL نحو البروتوكول المطلوب دون تعريض مفاتيحك الحقيقية في الشيفرة.

</div>

<details>
<summary><strong>أمثلة سريعة لـ SDK وCLI (OpenAI Python وAnthropic Python وResponses API وGemini Native)</strong></summary>

**OpenAI Chat Completions (Python SDK)**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:7860/chat/v1",
    api_key="sk-keyhide-your-local-access-key",
)

resp = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Hello from Keyhide!"}],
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
    messages=[{"role": "user", "content": "Summarize Keyhide in one line."}],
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
    "input": "List 3 security benefits of a local AI proxy."
  }'
```

**Gemini Native (cURL)**

```bash
curl "http://127.0.0.1:7860/gemini/v1beta/models/gemini-2.5-pro:generateContent" \
  -H "x-goog-api-key: sk-keyhide-your-local-access-key" \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "Explain protocol IR translation."}]}]
  }'
```

</details>

<div dir="rtl">

### 3. البناء من الشيفرة المصدرية

يتطلب **Node.js 20+** و**npm**:

</div>

```bash
git clone https://github.com/relliex/Keyhide.git
cd Keyhide
npm install

# التشغيل في وضع التطوير (Vite + Electron)
npm run dev

# فحص الأنواع وبناء حزم الإنتاج
npm run build

# تشغيل اختبارات الخلفية وتحويل البروتوكولات
npm run test:backend

# حزم نسختي التثبيت والمحمولة لـ Windows x64 في release/
npm run build:win
```

---

<div dir="rtl">

## الجديد في v1.2.0-preview

- **محرك IR موحد لـ 4 بروتوكولات والتمرير المباشر**: مسارات مخصصة `/chat/v1` و`/responses/v1` و`/claude` و`/gemini` مع إعادة توجيه النموذج بنطاق بايتات UTF-8، وترجمة ثنائية الاتجاه للأدوات والتفكير، وحفظ `thoughtSignature`، والبث الاصطناعي، وإشارات SSE keepalive.
- **توجيه ذكي وعزل المفاتيح**: أوضاع `auto` / `by-model` / `by-path`، وأولوية مالك الاسم المستعار، ومعالجة `[1m]`، وسياسات `cooldown` / `ignore` / `disable` لحماية المفاتيح من أخطاء `400`.
- **التحكم في السياق وملفات Claude Code**: حدود `maxContextTokens`، والاحتساب المحافظ بين المرشحين، ومولّد إعدادات JSON / PowerShell لـ Claude Code.
- **واجهة حديثة وأداء محسّن**: مظاهر فاتح/داكن/النظام دون وميض، واختصارات `Ctrl+K` و`Alt+1..6`، والتحميل الكسول لـ Fastify، وقراءة استهلاك SSE المضغوط، والكتابة المجمّعة للتخزين.

اطّلع على ملاحظات الإصدار الكاملة في [GitHub Releases — v1.2.0-preview](https://github.com/relliex/Keyhide/releases/tag/v1.2.0-preview).

---

## الأمان والبنية

- **الاستماع المحلي افتراضياً**: يرتبط بـ `127.0.0.1` فقط، ويوفر نقطة فحص `/health` محلية، ويستخدم مقارنة ثابتة الزمن لمفاتيح الوصول مع حجب الأسرار في السجلات.
- **تخزين محلي مشفّر**: تُشفّر إعدادات المنصات ومفاتيح API محلياً بخوارزمية `AES-256-GCM` ومفتاح مرتبط بالجهاز. لا تشارك مجلد البيانات المحلي أو ملفات التصدير غير المشفرة.

</div>

<details>
<summary><strong>بنية المشروع والمكونات التقنية</strong></summary>

- **التقنيات المستخدمة**: Electron 45 · React 18 · TypeScript · Vite 8 · Fastify 5 · Tailwind CSS 3 · Zustand · Zod 4

```text
Keyhide/
├── electron/
│   ├── main/                 # دورة حياة التطبيق، تخزين AES-256-GCM، وخادم Fastify
│   │   ├── protocols/        # التمثيل الوسيط الموحد، محولات الطلب/الرد/البث، وحالة التفكير
│   │   └── upstream/         # عميل HTTP، مدير المفاتيح، عزل الأخطاء، وتتبع SSE
│   ├── preload/              # جسر السياق ومزامنة المظهر قبل الرسم الأول
│   └── shared/               # رقم الإصدار، أدوات البروتوكول، التوجيه، ملفات السياق، والأنواع
├── src/
│   ├── components/           # الشريط الجانبي، تفاصيل الاتصال، ملف Claude Code، وعناصر الواجهة
│   ├── pages/                # لوحة التحكم، المنصات، النماذج، الوكيل، السجلات، الإعدادات
│   └── stores/               # إدارة الحالة عبر Zustand
├── docs/                     # مصفوفة توافق البروتوكولات ودليل سياق Claude Code
└── tests/                    # اختبارات البروتوكولات والتوجيه والتخزين واعتماد حزم Windows
```

</details>

---

<div dir="rtl">

## الرخصة

مرخّص بموجب [رخصة MIT](LICENSE). تم التطوير والصيانة بواسطة [relliex](https://github.com/relliex).

</div>
