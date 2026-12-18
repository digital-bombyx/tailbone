<div align="center">

<img src="assets/tailbone.png" alt="tailbone" width="160">

# tailbone

Деобфускация и разбор JS-бандлов одной командой.

[English](README.md) · **Русский**

</div>

```
decode → webcrack → wakaru → humanify (--ai)
```

| Этап | Что делает |
|---|---|
| decode | расшифровывает «массив строк» obfuscator.io: исполняет в `vm` только массив, расшифровщик и IIFE вращения, подставляет строки через AST. Работает и на коде с JSX |
| webcrack | остальная деобфускация и чистка (npm `webcrack`) |
| wakaru | современный синтаксис, `--unpack` раскладывает бандл на модули (npm `wakaru`) |
| humanify | переименование переменных локальной моделью (`bin/humanify.exe`, собран из исходников humanify v3) |

## Установка

Нужен Node.js 20+.

**Из релиза** (Rust не нужен): скачай архив для своей ОС из
[Releases](https://github.com/digital-bombyx/tailbone/releases), распакуй и выполни
`npm install`. `bin/humanify` в нём уже собран.

**Из исходников:** для `--ai` ещё нужен Rust (cargo) — чтобы собрать humanify.

```
git clone https://github.com/digital-bombyx/tailbone
cd tailbone
npm install
npm run build        # только для --ai: собирает vendor/humanify в bin/
```

## Запуск

```
node src/cli.js <input.js> [опции]
tailbone.cmd <input.js> [опции]
```

### Глобальная команда

Чтобы запускать `tailbone` из любой папки, выбери один из вариантов.

**npm link** (рекомендуется): npm создаст глобальную команду по полю `bin` из `package.json`.

```
cd tailbone
npm link
```

Убрать: `npm unlink -g tailbone`.

**Папка в PATH**: в PATH попадёт `tailbone.cmd`.

```powershell
[Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';C:\path\to\tailbone', 'User')
```

После любого из вариантов перезапусти терминал, затем проверь: `tailbone --help`.

### Опции

- `-o <путь>` — результат (по умолчанию `<имя>.tb.js`, с `--unpack` — папка `<имя>.tb/`)
- `-u, --unpack` — разложить бандл на модули
- `--ai` — переименовать переменные моделью, `--dry-run` — только показать команду humanify
- `--level minimal|standard|aggressive` — уровень wakaru
- `--keep` — оставить промежуточные файлы этапов
- `--no-decode`, `--no-webcrack`, `--no-wakaru` — пропустить этап

## Модель (`--ai`)

Скопируй `tailbone.config.example.json` в `tailbone.config.json` и впиши свою модель
(`tailbone.config.json` не попадает в git). humanify ходит в OpenAI-совместимый сервер по `llm.url`.

- Если сервер уже запущен (llama.cpp `llama-server`, Jan Local API Server и т.п.) — достаточно поправить `url` и `model`.
- Если задать `llm.server` (путь к `llama-server.exe`), tailbone сам запустит его с `llm.modelPath` и остановит после работы.

Модель должна уметь выключать рассуждения через шаблон чата (`enable_thinking`).
Проверено на `DeepSeek-V4-Pro-Qwen3.5-4B` (Q4_K_M). У некоторых сборок Qwen3.5 рассуждения
в шаблоне включены жёстко, и с ними всё заметно медленнее.

Рассуждения модели выключены (`llm.think: false`): tailbone добавляет в каждый запрос
`chat_template_kwargs: {"enable_thinking": false}`. Иначе «думающая» модель вроде Qwen3
пишет сотни токенов ради одного имени. Любые другие поля запроса можно задать в
`llm.extraBody`, например `{"temperature": 0.2}`.

humanify делает один запрос к модели на каждую переменную, поэтому большие бандлы
лучше обрабатывать с `--ai` по модулям после `-u`.

## humanify

Исходники humanify v3.1.1 лежат в `vendor/humanify` с правками для tailbone
(подробно — `vendor/humanify/TAILBONE_CHANGES.md`):

- `src/rename/walker.rs` — парсер понимает JSX, а переменные, используемые как JSX-тег
  (`<Foo />`), всегда переименовываются с заглавной буквы;
- `src/llm/http.rs` — поля из переменной окружения `HUMANIFY_EXTRA_BODY` (JSON-объект)
  добавляются в каждый запрос к модели;
- `src/llm/renamer.rs` — для сгенерированных имён (`_0x4b9e46`, `a0_0x2d50db`, `e`, `t1`) из промпта
  убрано «верни имя без изменений, если оно осмысленное»: маленькие модели иначе
  просто возвращают `_0x…` обратно. Если модель всё же вернула то же имя, делается
  один повторный запрос.

Сборка: `npm run build` (cargo, 4 потока) — бинарник появится в `bin/`.

## Благодарности и лицензии

tailbone — MIT (см. `LICENSE`). Он стоит на плечах:

- [webcrack](https://github.com/j4k0xb/webcrack) — MIT, npm-зависимость;
- [wakaru](https://github.com/pionxzh/wakaru) — Apache-2.0, npm-зависимость;
- [humanify](https://github.com/jehna/humanify) — MIT, изменённая копия в `vendor/humanify`
  (лицензия — `vendor/humanify/LICENSE`, изменения — `vendor/humanify/TAILBONE_CHANGES.md`).
