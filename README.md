<p align="center"><img src="build/icon.png" width="128" alt="AIClipper"></p>

<h1 align="center">AIClipper</h1>

<p align="center">Нарезка длинных видео в <b>YouTube Shorts</b>, <b>TikTok</b> и <b>Instagram Reels</b> с помощью ИИ.<br>
Приложение для macOS: находит лучшие моменты, делает вертикальный кадр 9:16, субтитры и заголовок.</p>

<p align="center"><a href="https://github.com/dissimilatee/AIClipper/releases/latest"><b>⬇︎ Скачать для macOS</b></a></p>

---

## Возможности

- **Любой источник.** Перетащите файл (MP4, MOV, MKV, WEBM) или вставьте ссылку на YouTube.
- **ИИ ищет моменты.** Claude читает транскрипт и выбирает фрагменты с сильным хуком в начале и законченной мыслью в конце. К каждому клипу пишет заголовок, описание, хэштеги и оценку вирусности.
- **Вертикальный кадр 9:16.** Обрезка с настройкой положения и масштаба или режим «размытый фон», где всё горизонтальное видео остаётся в кадре.
- **Субтитры как в TikTok.** Короткие фразы с подсветкой текущего слова. Шрифт, размер, цвета и положение настраиваются.
- **Заголовок-хук** на плашке в первые секунды клипа или на всём клипе.
- **Редактор.** Живое превью, таймлайн с ручками, исправление ошибок распознавания двойным кликом, зоны интерфейса платформ.
- **Экспорт.** MP4 1080×1920 с аппаратным кодированием и выравниванием громкости до −14 LUFS. Рядом с каждым клипом лежит `.txt` с текстом для публикации.
- **Приватность.** Речь распознаётся локально на вашем Mac (whisper.cpp). В облако уходит только текст транскрипта.

## Установка

1. Скачайте файл со [страницы релизов](https://github.com/dissimilatee/AIClipper/releases/latest):
   - **`AIClipper-…-arm64.dmg`** — для Mac на Apple Silicon (M1, M2, M3, M4);
   - **`AIClipper-…-x64.dmg`** — для Mac на Intel.

   Узнать процессор можно в меню  → «Об этом Mac».
2. Откройте DMG и перетащите **AIClipper** в «Программы».
3. **Первый запуск.** Приложение не подписано сертификатом Apple Developer, поэтому macOS его заблокирует. Чтобы открыть:
   - откройте AIClipper, закройте предупреждение, затем перейдите в **Системные настройки → Конфиденциальность и безопасность**, прокрутите вниз и нажмите **«Всё равно открыть»**;
   - или выполните в Терминале:
     ```bash
     xattr -dr com.apple.quarantine /Applications/AIClipper.app
     ```

## Первая настройка (один раз)

1. **Утилиты.** На главном экране нажмите **«Установить автоматически»**. Приложение поставит ffmpeg, yt-dlp и whisper.cpp через Homebrew. Если Homebrew нет, откроется Терминал с установкой: там нужно будет ввести пароль от Mac.
2. **API-ключ Claude.** Откройте **⚙︎ Настройки** и вставьте ключ с [console.anthropic.com](https://console.anthropic.com/) → API Keys. Ключ хранится в Связке ключей macOS.
3. **Модель распознавания речи.** В Настройках нажмите «Скачать» у *Large v3 Turbo (сжатая)* (547 МБ).

Готово: перетащите видео в окно.

## Стоимость

Распознавание речи и рендер работают локально и бесплатно. Платный только поиск моментов: один запрос к Claude API. Для часового видео это примерно **$0.10–0.15** на Claude Opus 5.5. В настройках можно выбрать Sonnet или Haiku, они дешевле.

## Где файлы

Проекты лежат в `~/Movies/AIClipper/` (папку можно сменить в настройках). Готовые клипы — в подпапке `exports/` каждого проекта.

## Сборка из исходников

```bash
brew install ffmpeg yt-dlp whisper-cpp node
git clone https://github.com/dissimilatee/AIClipper.git
cd AIClipper
npm install
npm start        # запуск в режиме разработки
npm run dist     # сборка DMG/ZIP в dist/
```

Если проект лежит в папке, которая синхронизируется с iCloud (например, «Рабочий стол»), подпись при сборке может упасть с ошибкой `resource fork … not allowed`. Тогда соберите в другую папку: `npx electron-builder --mac -c.directories.output=/tmp/aiclipper-dist`.

### Устройство кода

| Файл | Назначение |
|---|---|
| `src/main.js` | окно Electron, IPC, установка зависимостей |
| `src/lib/projects.js` | конвейер: загрузка → ffprobe → аудио → whisper → ИИ |
| `src/lib/ai.js` | запрос к Claude (структурированный ответ, серверный фолбэк при отказе) |
| `src/lib/exporter.js` | рендер через ffmpeg |
| `src/shared/layout.js` | геометрия кадра 9:16, общая для превью и экспорта |
| `src/renderer/render.js` | отрисовка субтитров и заголовка (одна функция для превью и экспорта) |

---

### English

**AIClipper** is a macOS app that turns long videos (files or YouTube links) into vertical clips for Shorts, TikTok and Reels. Speech is transcribed locally with whisper.cpp; Claude picks the best moments; the app renders 1080×1920 clips with animated captions and a hook title. Download the DMG from [Releases](https://github.com/dissimilatee/AIClipper/releases/latest). On first launch, allow the app in System Settings → Privacy & Security, then click «Установить автоматически» to install ffmpeg, yt-dlp and whisper.cpp, and add your Anthropic API key in Settings. The interface is in Russian.

## Лицензия

MIT
