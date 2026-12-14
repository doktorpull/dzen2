# Dzen AI Studio — Конвейер контента и AI-агенты

Веб-приложение с защищённой админ-панелью по адресу `https://your-domain.com/dzen/` для автоматизации создания, «очеловечивания», проверки и подготовки статей для Дзена, а также работы AI-агентов с RSS-парсингом и автопубликацией в DataLife Engine (DLE 17.1).

## Возможности
- **Модуль 1 (Радар тем):** предустановленные ТОП-10 ниш (с ориентирами RPM и времени чтения) + свои ниши, быстрый запуск по теме/ссылке/фактуре и парсинг трендов (Google Trends RU / Google News RSS + Search Grounding) со скорингом.
- **Модуль 2 (7-этапный пайплайн и 10-пт Валидатор):** *Стратег → SEO-оптимизатор → Архитектор → Писатель → Детектор + Стилист (+ Humanizer) + Инжектор → Фактчекер → Редактор*, анализ интентов аудитории, библиотека стиля RAG, справочник CPA-офферов и детерминированный 10-пунктный чек-лист приёмки.
- **Модуль 3 (Визуал):** генерация не-стоковых обложек (`16:9`) и внутренних иллюстраций (`4:3`).
- **Модуль 4 (Выдача и публикация):** копирование с вёрсткой (HTML-буфер, `.docx`, `.md`, `.html`, `.zip`-архив картинок) и опциональная отправка в Telegram-канал для `@zen_sync_bot`.
- **AI-агенты и автопостинг:** создание агентов с текстовыми и `.md`-инструкциями, выбор модели из подключённых провайдеров, песочница (результат в **Предпросмотре**, **Markdown** и **полной HTML-вёрстке**), последовательная очередь заданий, RSS-парсер новостей и плагин автопубликации для **DLE 17.1**.
- **Мультипровайдерность и автопродолжение очереди:** WormSoft AI (с автопаузой и продолжением при обновлении лимитов), Gemini, Z.ai, Ollama, OpenRouter, DeepSeek, OpenAI, Groq, Qwen, Mistral, xAI Grok, Together AI, Anthropic Claude, YandexGPT, кастомные OpenAI-совместимые API и Kandinsky.

---

## 1. Загрузка проекта в GitHub (`https://github.com/doktorpull/dzen2.git`)

1. Скачайте архив проекта или используйте встроенный экспорт в GitHub.
2. Распакуйте проект локально и выполните в папке с проектом:

```bash
git init
git add .
git commit -m "Initial commit: Dzen AI Studio"
git branch -M main
git remote add origin https://github.com/doktorpull/dzen2.git
git push -u origin main
```

> Файлы `.env` и локальная папка `data/` уже добавлены в `.gitignore` и не попадут в репозиторий.

---

## 2. Установка и запуск на VPS (Docker + порт 8003)

### Требования на сервере
- Docker и Docker Compose (`docker compose version`)
- Nginx (для проксирования `https://your-domain.com/dzen/` на порт `8003`)

### Шаг 1. Клонирование репозитория на VPS

```bash
mkdir -p /opt/projects
cd /opt/projects
git clone https://github.com/doktorpull/dzen2.git
cd dzen2
```

### Шаг 2. Настройка переменных окружения `.env`

Скопируйте шаблон и заполните своими значениями:

```bash
cp .env.example .env
nano .env
```

Основные параметры в `.env`:
```env
PORT=8003
APP_URL="https://your-domain.com/dzen/"
DATA_DIR="/app/data"

ADMIN_USERNAME="admin"
ADMIN_PASSWORD="задайте_сложный_пароль"
SESSION_SECRET="сгенерируйте_случайную_строку_64_символа"

# Основной текстовый провайдер (или любой другой из .env.example):
WORMSOFT_API_KEY="ваш_ключ_wormsoft"
WORMSOFT_BASE_URL="https://ai.wormsoft.ru/api/gpt"

# Опционально для автопубликации в DLE 17.1:
# DLE_API_KEY="ваш_секретный_ключ_dle"
```

Сгенерировать надёжный `SESSION_SECRET` можно командой:
```bash
openssl rand -hex 32
```

### Шаг 3. Сборка и запуск Docker-контейнера

```bash
mkdir -p data/images
docker compose up -d --build
```

Проверка, что сервис запущен на порту `8003`:
```bash
docker compose ps
curl -s http://127.0.0.1:8003/api/health
# Ожидаемый ответ: {"ok":true,"service":"dzen-ai-studio"}
```

Просмотр логов при необходимости:
```bash
docker compose logs -f dzen-ai-studio
```

---

## 3. Настройка Nginx для `/dzen/`

Откройте конфигурацию виртуального хоста вашего домена (например, `/etc/nginx/sites-available/your-domain.com` или `/etc/nginx/conf.d/your-domain.com.conf`) и добавьте внутрь блока `server { ... }` содержимое файла `nginx.dzen.conf`:

```nginx
location = /dzen {
    return 301 /dzen/;
}

location /dzen/ {
    proxy_pass http://127.0.0.1:8003/dzen/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    # Важно для работы потокового отображения 7 этапов (SSE)
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
    client_max_body_size 20M;
}
```

Проверьте и перезапустите Nginx:
```bash
sudo nginx -t && sudo systemctl reload nginx
```

После этого админка откроется по адресу **`https://your-domain.com/dzen/`**.

---

## 4. Обновление проекта на VPS

База данных `./data/dzen.db`, настройки и сгенерированные изображения хранятся в томе `./data` и **не удаляются** при обновлении. Новые таблицы и колонки БД создаются автоматически при первом запуске новой версии.

### Вариант А: обновление в Docker (рекомендуется)

1. **Убедитесь, что новый код загружен в ваш GitHub-репозиторий** (`https://github.com/doktorpull/dzen2.git`).
   > Изменения из AI Studio не отправляются в GitHub автоматически — перед обновлением VPS сначала скачайте/экспортируйте свежую версию проекта и сделайте `git push` в ветку `main`.

2. Перейдите в папку проекта на VPS и сделайте резервную копию базы данных:
```bash
cd /opt/projects/dzen2
mkdir -p backups
cp data/dzen.db "backups/dzen_$(date +%Y%m%d_%H%M%S).db"
```

3. Заберите свежий код из Git и убедитесь, что новые файлы появились:
```bash
git pull origin main
git log -n 1 --oneline
ls -la server/dle.ts src/components/AgentTasksPanel.tsx src/utils/markdownHtml.ts
```
*(Если `git pull` пишет `Already up to date`, а этих файлов нет — значит свежий код ещё не был отправлен в GitHub. Если на сервере были локальные изменения в отслеживаемых файлах, предварительно сохраните их через `git stash` или откатите через `git checkout -- .`.)*

4. Сверьте новые переменные окружения:
```bash
diff -u .env.example .env || true
```
Если в `.env.example` появились новые переменные (например, `WORMSOFT_API_KEY`, `DLE_API_KEY`), добавьте их в `.env`:
```bash
nano .env
```

5. Пересоберите образ **без кэша** и принудительно пересоздайте контейнер:
```bash
docker compose build --no-cache && docker compose up -d --force-recreate
```

6. Проверьте, что запустилась именно новая сборка:
```bash
curl -s http://127.0.0.1:8003/api/health
# Ожидается version: "2.2.0" и список features с agent-tasks-rss, dle-17.1, html-tab
docker compose logs --tail=50 dzen-ai-studio
```

7. Откройте админку в браузере и выполните жёсткое обновление страницы (**`Ctrl + F5`** или `Cmd + Shift + R`), чтобы сбросить локальный кэш браузера.

8. При необходимости очистите старые неиспользуемые Docker-образы, чтобы освободить место на диске:
```bash
docker image prune -f
```

### Вариант Б: обновление без Docker (Node.js / PM2 / systemd)

```bash
cd /opt/projects/dzen2
cp data/dzen.db "backups/dzen_$(date +%Y%m%d_%H%M%S).db"
git pull origin main
npm install
npm run build
# Перезапустите ваш сервис, например:
# pm2 restart dzen-ai-studio
# или: sudo systemctl restart dzen-ai-studio
```

### Откат в случае сбоя

```bash
cd /opt/projects/dzen2
git log -n 5 --oneline
git checkout <предыдущий_хэш_коммита>
cp backups/dzen_<нужная_дата>.db data/dzen.db
docker compose up -d --build
```
