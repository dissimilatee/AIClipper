<p align="center"><img src="build/icon.png" width="128" alt="AIClipper"></p>

<h1 align="center">AIClipper</h1>

<p align="center">Нарезка длинных видео в <b>YouTube Shorts</b>, <b>TikTok</b> и <b>Instagram Reels</b> с помощью ИИ.<br>
Приложение для macOS (Apple Silicon). Интерфейс на русском, украинском и английском.</p>

<p align="center"><a href="https://github.com/dissimilatee/AIClipper/releases/latest"><b>⬇︎ Скачать для macOS</b></a></p>

---

## Что умеет

**Поиск моментов**
- Файл с диска или ссылка на YouTube.
- Claude читает транскрипт и выбирает фрагменты с сильным хуком в начале и законченной мыслью в конце. Для каждого клипа даёт **3 варианта заголовка**, описание, хэштеги и оценку вирусности.
- ИИ-кнопки для отдельного клипа: «Новые заголовки», «Сократить до 30 с», «Сильнее начало».
- **Бесплатно по подписке Claude Pro:** ИИ работает через Claude Code с вашим аккаунтом, API-ключ не нужен. Для личного использования.

**Кадр 9:16**
- **Слежение за лицом** (распознавание лиц macOS): кадр плавно ведёт за говорящим и сразу перескакивает при смене плана.
- **Два спикера:** собеседники один над другим, для подкастов и интервью.
- **Стрим:** вебка на одной полосе, игра на другой — для стримов и летсплеев. Вебка находится по лицу.
- Обрезка вручную или **размытый фон**. Режим выбирается автоматически, кадр можно двигать мышью прямо на превью.

**Темп**
- **Вырезание пауз и слов-паразитов** («эээ», «ну,», «типа,»…), три уровня. Любое слово можно вырезать или вернуть ⌥-кликом.
- Слова привязаны к реальному звуку (whisper.cpp с DTW и анализом пауз), поэтому живая речь не теряется.

**Субтитры**
- 6 готовых шаблонов: Классика, Караоке, Минимал, Неон, Подкаст, Пульс. Можно сохранить свои.
- Подсветка текущего слова, **ключевые слова цветом**, **эмодзи**, анимация «прыжка» слова.
- Заголовок-хук на плашке. Субтитры и заголовок перетаскиваются мышью на превью.

**Редактор**
- Живое превью, которое совпадает с экспортом.
- Таймлайн со звуковой волной и словами, края клипа прилипают к словам.
- «Живые» миниатюры клипов, ⌘Z / ⌘⇧Z, горячие клавиши (нажмите «?»).
- Подсказки «?» и короткий тур при первом запуске.

**Экспорт и публикация**
- MP4 1080×1920 с аппаратным кодированием, громкость выравнивается до −14 LUFS. Очередь с прогрессом, оставшимся временем и отменой.
- Обработка идёт в фоне, по готовности приходит уведомление macOS, прогресс виден на иконке в Dock.
- Помощник публикации: текст под YouTube / TikTok / Instagram копируется в один клик, страница загрузки открывается сразу, у каждого клипа есть отметки «выложено».
- Приложение само сообщает о новых версиях.

## Установка

1. Скачайте **`AIClipper-…-arm64.dmg`** со [страницы релизов](https://github.com/dissimilatee/AIClipper/releases/latest). Нужен Mac на Apple Silicon (M1–M4).
2. Перетащите **AIClipper** в «Программы».
3. **Первый запуск.** Приложение не подписано сертификатом Apple, поэтому macOS его заблокирует. Откройте **Системные настройки → Конфиденциальность и безопасность → «Всё равно открыть»** или выполните в Терминале:
   ```bash
   xattr -dr com.apple.quarantine /Applications/AIClipper.app
   ```

## Первая настройка (один раз)

1. **Утилиты.** На главном экране нажмите **«Установить автоматически»**: поставятся ffmpeg, yt-dlp и whisper.cpp через Homebrew.
2. **Claude.** **⚙︎ Настройки → «Подключить Claude»**: откроется вход в браузере, войдите аккаунтом с подпиской Claude Pro или Max. Запросы идут в лимиты подписки, отдельно ничего не оплачивается. Вместо подписки можно указать API-ключ Anthropic (тогда оплата за токены).
3. **Модель распознавания речи.** В Настройках нажмите «Скачать» у *Large v3 Turbo (сжатая)* (547 МБ).

## Где файлы

Проекты лежат в `~/Movies/AIClipper/`. Готовые клипы — в подпапке `exports/` каждого проекта, рядом с каждым `.mp4` лежит `.txt` с текстом для публикации.

## Сборка из исходников

```bash
brew install ffmpeg yt-dlp whisper-cpp node
git clone https://github.com/dissimilatee/AIClipper.git
cd AIClipper
npm install
npm start        # запуск (собирает помощник распознавания лиц; нужны Xcode Command Line Tools)
npm run dist     # DMG/ZIP для Apple Silicon в dist/
```

Если папка проекта синхронизируется с iCloud (например, «Рабочий стол»), подпись при сборке может упасть с ошибкой `resource fork … not allowed`. Тогда соберите в другую папку: `npx electron-builder --mac --arm64 -c.directories.output=/tmp/aiclipper-dist`.

### Устройство кода

| Файл | Назначение |
|---|---|
| `src/main.js` | окно, меню, фоновые задачи, уведомления, обновления |
| `src/lib/projects.js` | конвейер: загрузка → ffprobe → аудио → whisper (DTW) → паузы и волна → ИИ → лица |
| `src/lib/ai.js` | Claude через подписку (Claude Code CLI) или API; поиск клипов и действия над клипом |
| `src/lib/exporter.js` | рендер ffmpeg: кадрирование, джамп-каты, наложение субтитров |
| `src/lib/faces.js`, `helper/facetrack.swift` | поиск лиц через Apple Vision |
| `src/shared/tracking.js` | слежение за лицом и раскладка «два спикера» |
| `src/shared/cuts.js` | вырезание пауз и слов-паразитов, перевод времени |
| `src/shared/layout.js` | геометрия кадра 9:16 |
| `src/shared/i18n.js` | переводы RU / UK / EN |
| `src/renderer/render.js` | отрисовка субтитров и заголовка: одна функция для превью и экспорта |

---

### English

**AIClipper** is a macOS app (Apple Silicon) that turns long videos into vertical clips for Shorts, TikTok and Reels.
- Speech is transcribed locally with whisper.cpp.
- Claude picks the best moments: through your Claude Pro subscription via Claude Code, or with an API key.
- The frame follows faces or stacks two speakers, and pauses and filler words are cut.
- Captions come from 6 templates with keyword colors and emoji.
- Export is 1080×1920, with a publishing helper for each platform.

The interface is available in English, Ukrainian and Russian. Download the DMG from [Releases](https://github.com/dissimilatee/AIClipper/releases/latest).

## Лицензия

MIT
