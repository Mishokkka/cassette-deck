# Архитектура модуля Cassette Deck (v2.0.0 / Foundry VTT v13)

Этот документ фиксирует архитектуру релиза **Cassette Deck v2.0.0**, границы ответственности слоёв, принятые инженерные решения и ограничения. Документ используется как опорный контракт при сопровождении модуля и автоматическом ревью PR (CodeRabbit).

---

## 1. Назначение, целевая среда и модель угроз

- **Платформа:** Foundry VTT `v13.351`, системно-независимый модуль (ES Modules `.mjs` + `ApplicationV2` + `HandlebarsApplicationMixin` + нативный DOM без jQuery).
- **Обязательная внешняя зависимость:** модуль `socketlib` (`v1.1.4+`).
  - Поле `"socket": true` в [`module.json`](module.json) **обязательно** сохраняется даже при отсутствии прямых `game.socket.emit(...)` вызовов, поскольку `socketlib` проверяет `module.socket` при регистрации канала и отказывается работать без него.
- **Модель угроз (дружеский доверительный стол):**
  - Игроки за столом не являются злоумышленниками; модулю нужна защита от **случайных ошибок, сетевых гонок, двойного срабатывания команд, утечки нераскрытых заметок/транскриптов и конфликтов одновременного редактирования**, а также чёткое разграничение прав GM и игроков.
  - **Намеренные отказы (не возвращать в код):** самописные сессионные токены поверх `socketlib`, WebCrypto-подписи, принудительный HTTPS/secure context, избыточные polling-циклы подтверждения БД на каждый клик.
- **Ключевые инварианты качества:**
  - Ни одна зависимость из `npm` в рантайме не требуется; синтаксис и unit-тесты проверяются командой `npm run check` (Node built-in `node --test`).
  - Исходная версия `v1.1.8` заморожена в ветке `deprecated-legacy`.

---

## 2. Структура каталогов и ответственности

```text
cassette-deck/
├── module.json                  # Манифест Foundry v13 (socket: true, зависимость socketlib)
├── package.json                 # Скрипты check:syntax, test, check
├── .coderabbit.yaml             # Правила и контекст ревью PR для CodeRabbit
├── ARCHITECTURE.md              # Этот документ (контракт архитектуры)
├── CHANGELOG.md                 # История релизов
├── README.md                    # Пользовательская документация и API
├── scripts/
│   ├── main.mjs                 # Точка входа: init (настройки, API, keybindings), socketlib.ready, ready
│   ├── hooks.mjs                # Регистрация и роутинг Foundry/модульных хуков (включая getSceneControlButtons)
│   ├── core/                    # Базовая инфраструктура, права, авторитет, сеть, миграции
│   │   ├── constants.mjs        # ID модуля, ключи настроек, имена сокетов/хуков, версии схем, дефолты
│   │   ├── settings.mjs         # Регистрация world/client настроек и сериализованная очередь widgetState
│   │   ├── authority.mjs        # Выбор единого активного authority-GM
│   │   ├── permissions.mjs      # Sparse-переопределения прав игроков + пресеты + проверки доступа
│   │   ├── socket.mjs           # Единый канал socketlib (RPC к authority-GM и broadcast клиентам)
│   │   ├── migration.mjs        # Идемпотентная возобновляемая миграция world/client настроек (v6)
│   │   ├── api.mjs              # Публичное API в game.cassetteDeck и module.api
│   │   ├── utils.mjs            # Утилиты чисел, путей (resolveFoundryAssetPath), getSharedNow() и codedError
│   │   ├── file-utils.mjs       # Безопасный экспорт JSON через Foundry saveDataToFile / Blob
│   │   └── logger.mjs           # Логгер модуля с учётом флага debug
│   ├── models/                  # Чистые доменные модели, валидаторы и таблицы пресетов
│   │   ├── cassette.mjs         # Нормализация кассет и дорожек (строгий normalizeDuration)
│   │   ├── deck-state.mjs       # Порядок команд, инварианты состояния, проекция offset, expectedEndAt
│   │   ├── effect-preset.mjs    # Иммутабельная null-prototype таблица пресетов деградации плёнки
│   │   └── validators.mjs       # Безопасная проверка локальных аудиопутей Foundry (UTF-8, %23, traversal)
│   ├── services/                # Бизнес-логика, аудиодвижок, синхронизация и предзагрузка
│   │   ├── deck-service.mjs     # Очередь мутаций транспорта (deckCommandQueue) и реконсиляция на authority-GM
│   │   ├── library-service.mjs  # Кеш библиотеки, проекции видимости, очередь записи authority, import/repair
│   │   ├── audio-engine.mjs     # Координация воспроизведения, порядка команд, fallback-идентичности, autoplay
│   │   ├── effects-service.mjs  # Параметры пресетов и буферизованные SFX кнопок с личным Mute/громкостью
│   │   ├── sync-service.mjs     # Периодический sync-pulse, стартовый sync и authority таймер конца трека
│   │   ├── preload-service.mjs  # Ограниченный LRU-кеш metadata длительности и приоритетный прогрев треков
│   │   ├── diagnostics-service.mjs # Сбор снимка состояния для окна диагностики и QA-проверок
│   │   └── audio/               # Низкоуровневая Web Audio и HTMLAudio обвязка
│   │       ├── shared-audio-context.mjs     # Единый AudioContext для основного звука, SFX и предпрослушки GM
│   │       ├── native-audio-handle.mjs      # 3 состояния вывода (direct/attached-dry/attached-dsp), DSP и fade
│   │       ├── library-preview-controller.mjs # Изолированная локальная предпрослушка GM в Библиотеке
│   │       ├── shuttle-preview.mjs          # Ускоренный слышимый скан при перемотке (REW/FWD/NEXT/PREV)
│   │       └── command-generation.mjs       # Определение mutating-команд и нормализация громкости
│   └── apps/                    # Окна ApplicationV2
│       ├── cassette-widget.mjs  # Главный виджет плеера (Patch vs Structural Render)
│       ├── cassette-library-app.mjs # Редактор библиотеки кассет (черновик + локальная предпрослушка GM)
│       ├── permissions-app.mjs  # Матрица прав игроков
│       ├── button-sfx-app.mjs   # Настройка звуков кнопок
│       ├── diagnostics-app.mjs  # Панель диагностики
│       └── widget/              # Декомпозированные контроллеры и контекст виджета
│           ├── widget-context.mjs
│           ├── widget-state.mjs
│           ├── widget-layout.mjs
│           ├── widget-volume.mjs
│           ├── widget-action-controller.mjs
│           ├── widget-drag-controller.mjs
│           ├── widget-resize-controller.mjs
│           ├── widget-volume-controller.mjs
│           └── widget-calibration-controller.mjs
├── templates/                   # Handlebars шаблоны (.hbs)
├── styles/                      # Модульные CSS, изолированные под .cassette-deck
├── assets/                      # Шрифты (digital-7.ttf, tektur.ttf + OFL) и WebP ассеты player-v2
├── tests/                       # Автотесты на node:test
└── tools/check-syntax.mjs       # Проверка синтаксиса всех .mjs
```

---

## 3. Сеть, авторитет и синхронизация (модель v2.0.0)

### 3.1. Выбор Authority-GM и единое время
- **Единый Authority-GM (`authority.mjs`):** опирается на встроенный в Foundry v13 `game.users.activeGM`. Для изолированных Node-тестов fallback сортирует активных GM строго по `(b.role - a.role) || String(a.id).localeCompare(String(b.id))` (что совпадает с приоритетом `GAMEMASTER > ASSISTANT` в ядре Foundry). Wall-clock аренда `AUTHORITY_LEASE_MS` удалена.
- **Единые часы:** вместо локального `Date.now()` разных ПК и самописных RTT-пингов используется встроенное в Foundry v13 серверное время `game.time.serverTime` через единый хелпер `getSharedNow()` (с fallback на `Date.now()` в тестах и на ранней инициализации). Это гарантирует одинаковую точку отсчёта при расхождении системных часов игроков и при передаче авторитета другому GM. Локальные UI-тайминги (длительность анимации перемотки) используют монотонный `performance.now()`.

### 3.2. Разделение состояния, транспорта и очереди команд
- **Персистентность (`SETTINGS.deckState`):** хранит только компактное состояние деки (`status`, `cassetteId`, `trackId`, `trackPath`, `duration`, `offset`, `startedAt`, `pausedAt`, `expectedEndAt`, `playbackRate`, `volume`, `lidOpen`, `seq`, `playbackSeq`, `authorityEpoch`, `authorityUserId`) **без вложенного поля `command`**. Служит для позднего входа в мир, перезагрузки страницы и добора пропущенных пакетов.
- **Мгновенный транспорт (`socketlib`):**
  - Клиент → GM: строго через `socket.executeAsUser(handler, authorityUserId, payload)` (никогда `executeAsGM`, так как на вторичном/ассистенте GM он выполняется локально!).
  - Обработчики регистрируются обычными `function` (без `.bind` и стрелок), чтобы `socketlib` сохранил `this.socketdata.userId` от сервера Foundry.
  - Все GM RPC-обработчики оборачиваются в `try { ... } catch (error) { return formatErrorResult(error); }`, чтобы коды вроде `PERMISSION_DENIED`, `THROTTLED`, `LIBRARY_CONFLICT` доходили до клиента, а не превращались в `SocketlibRemoteException`.
  - Клиентские fire-and-forget приёмники (`clientApplyTransport`, `clientApplySyncPulse`) оборачиваются в `try/catch` с логированием, поскольку `socketlib` не ждёт возвращаемые ими промисы.
  - После коммита состояния в `deckCommandQueue` authority-GM применяет команду **ровно один раз** локально через `AudioEngine.applyTransportCommand(command)` (вне очереди) и рассылает её остальным через `socket.executeForOthers(...)`. Вызовы `requestSync()` также обязаны применять полученную команду локально.
- **Сериализация `deckCommandQueue` (`deck-service.mjs`):**
  - В очередь оборачиваются только публичные точки входа мутаций (`gmSelectCassette`, `gmHandleTransportRequest`, `gmHandleNaturalEnd`, `gmReconcileDeckStateWithLibrary`, `ensureAuthorityState`).
  - Внутри задачи всегда заново читается `deckState` и перепроверяется авторитет; ошибки не ломают цепочку очереди; запуск аудио и сетевой broadcast выполняются **после** освобождения очереди.
- **Целостность длительности и таймеров:**
  - При любой смене `(cassetteId, trackId, normalizedTrackPath)` поля `duration` и `expectedEndAt` принудительно сбрасываются в `null` (наследование от предыдущего трека запрещено). Валидный `duration` из `loadedmetadata` (`PreloadService.recordDuration`) обновляет кеш и на authority-GM перепланирует `SyncService.#endTimer`.
  - В `SyncService.#scheduleNaturalEnd` и миграциях используется null-безопасная проверка (`normalizeTimestamp`: отвергает `null`, `undefined`, `""`, `<= 0`), чтобы `Number(null) === 0` не создавал 0-мс таймер.
  - `SyncService.#endTimer` перед принудительным переключением проверяет `AudioEngine.getRuntimeState()` на authority-GM: если локальный трек активно играет и осталось время `> 0` (при остатке `< 15 сек`, реальном движении `currentTime` и не более 2 отсрочек), таймер откладывается до реального окончания.

### 3.3. Синхронизация и восстановление пропусков
- **`buildCommandFromDeckState(deckState, { now })`:** единый конструктор команды из компактного `deckState` + текущей библиотеки и мировых настроек (`effectsEnabled`, `fadeMs`), восстанавливающий `nativeEffects`, стабильный `effectSeed`, `playbackRate` и `volumeMultiplier`. Используется для `gmSyncRequest` (чистый read-only RPC без записи в БД), эфемерных `sync`-пульсов и страховки от потерянных пакетов.
- **Единая проекция позиции `projectPlaybackOffset(command, now)`:** каждая команда задаёт `(offset, anchorAt, playbackRate, duration)`, где `anchorAt = issuedAt + (transportDelayMs || 0)`. Смещение рассчитывается **ровно один раз** (без двойной компенсации в `sync()` → `play()` и без искусственного ограничения в 10 секунд). `expectedEndAt` якорится от `Math.max(now, startedAt || now)`.
- **Fallback пропущенного транспорта (`1000 мс`):** `AudioEngine` отслеживает раздельно последний порядок команд (`#lastOrderedCommand`) и **фактически применённую идентичность воспроизведения** `(authorityEpoch, playbackSeq, status, cassetteId, trackId, path)`. Свёрнутый (`coalesced`) таймер на `HOOKS.deckStateChanged` (не на `isLocalAuthority`) перечитывает **свежий** `getDeckState()` и запускает реконсиляцию, если идентичность/статус/путь отстаёт от мира (исправляет сценарий пропуска `Play` перед приходом `Volume`).
- Защита `AudioEngine`: равнопорядковый `sync` не прерывает уже идущий запуск/перемотку, но способен починить упавший/заблокированный старт; смена `trackId` на том же аудиопути или смена `playbackSeq`/`authorityEpoch` всегда обновляет метаданные идентичности для события `ended`.

---

## 4. Аудио-архитектура и аналоговый DSP

### 4.1. Единый контекст и 3 состояния `NativeAudioHandle`
- **`shared-audio-context.mjs`:** один общий `AudioContext` на весь клиент (закрывается только при `AudioEngine.unload()`).
- **Три состояния вывода `NativeAudioHandle`:**
  1. `direct` — `HTMLAudioElement` играет напрямую, `MediaElementAudioSourceNode` не создавался.
  2. `attached-dry` — источник подключён к `AudioContext` и идёт по чистому пути `source -> dryGain -> masterGain` (без DSP-узлов).
  3. `attached-dsp` — источник подключён, сигнал идёт через аналоговую цепочку `source -> DSP -> wetGain -> masterGain` (`dryGain = 0`, `wetGain = 1`).
- Сухой путь `dryGain -> masterGain` собирается до вызова `createMediaElementSource(this.audio)`. Повторный `createMediaElementSource` на том же элементе никогда не делается; если контекст закрыт необратимо (`"closed"`), пересоздаётся элемент/хэндл.
- Все изменения громкости и fade сведены в единый `#setOutputGain(value, { rampMs = 0 } = {})`: в `attached-*` состояниях `this.audio.volume` жёстко равен `1`, а громкость, Mute и рампы идут через `#masterGain` (с обязательными `cancelScheduledValues(now)` + `setValueAtTime(current, now)` перед `linearRampToValueAtTime`). При привязанном графе контекст при запуске всегда переводится в `running` через `resume()`, даже на чистой кассете.

### 4.2. Сигнальный тракт и аналоговый DSP
```mermaid
flowchart LR
  SRC["HTMLMediaElement + MediaElementAudioSourceNode"] --> DRY["dryGain (bypass)"]
  SRC --> HP["highpass BiquadFilter"]
  HP --> LP["lowpass (HF-провалы при dropout)"]
  LP --> EQ["peaking (теплота головки)"]
  EQ --> DEL["DelayNode (двойной LFO: Wow + Flutter)"]
  DEL --> SAT["WaveShaper (saturation)"]
  SAT --> DROP["dropoutGain"]
  NOISE["BufferSource (розовое шипение + треск, 4с кроссфейд)"] --> NHP["noiseHighpass"] --> NLP["noiseLowpass"] --> NGAIN["noiseGain"] --> DROP
  DROP --> COMP["DynamicsCompressor"]
  COMP --> WET["wetGain"]
  DRY --> MASTER["masterGain"]
  WET --> MASTER
  HUM["Сетевой фон СССР 50/100 Гц"] --> HGAIN["humGain"] --> MASTER
  MASTER --> OUT["AudioContext.destination"]
```

- **Физический бюджет детонации Wow & Flutter:** вместо ступенчатого `setInterval(playbackRate)` применяются два непрерывных LFO (`Wow` ~0.55 Гц + `Flutter` ~6.8 Гц) на `DelayNode` (базовая задержка `0.020s`, `maxDelayTime: 0.05s`). Амплитуда `A` вычисляется раздельно по допустимому пиковому отклонению скорости $D$ через $A = D / (2\pi f)$ с общим предохранителем суммарной глубины `<= 0.015s`. Кривая `WaveShaperNode` строится по нечётному числу отсчётов (`2049`), гарантируя нулевое DC-смещение в центре (`curve[1024] === 0`).
- При активных эффектах включается `preservesPitch = false` (естественная просадка тона при замедлении ленты), а при отключении или на `clean` обязательно возвращается `preservesPitch = true`, чтобы `nudgeSync` (±3.5%) не расстраивал чистую музыку.
- Сетевой фон 50/100 Гц подключается **после** `dropoutGain` прямо в `#masterGain`, чтобы `noiseHighpass` не вырезал низкие частоты, а осыпание оксида на плёнке не глушило фон блока питания.
- При паузе, стопе или переключении в `clean` все LFO-осцилляторы останавливаются/отключаются, запланированные события `AudioParam` сбрасываются, а шум и фон глушатся до восстановления `#masterGain`.

### 4.3. Устойчивость воспроизведения и политика настроек
- **Фоновые вкладки:** fade не использует `requestAnimationFrame`. При `visibilitychange` (включая уход в фон посреди активного fade) прямые затухания финализируются сразу, промисы разрешаются чисто, а JS fade-out ожидания не задерживают `pause()`/`stop()`.
- **Гонки поколений `playToken`:** устаревший асинхронный `play()` ни при каких условиях не вызывает `this.audio.pause()` поверх нового `playToken`; владение проверяется после каждого `await`.
- **Autoplay-unlock:** синхронные `{ capture: true }` слушатели `pointerdown` / `keydown` инициируют `sharedContext.resume()` и `play()` внутри жеста, откладывая снятие при неактивационных клавишах (`Shift`/`Ctrl`) и гарантированно удаляясь при `stop`/`pause`/`eject`/`unload`.
- **Политика настроек:**
  - `effectsEnabled` и `fadeMs` — `scope: "world", restricted: true` (управляет только GM; игроки не могут отключить старение плёнки). При переходе с v1.1.8 старые клиентские значения не импортируются.
  - `personalVolume` и `personalMute` — `scope: "client"`, действуют на музыку, шум/фон, все SFX кнопок (`sfxPersonalGain` + реестр активных HTML fallback-элементов) и локальную предпрослушку GM.

---

## 5. Интерфейс, Foundry v13 и редактор библиотеки

- **Foundry v13 UI API:**
  - `ApplicationV2` + `HandlebarsApplicationMixin`, чистый нативный DOM.
  - Кнопка открытия/закрытия виджета на левой панели сцен (`Hooks.on("getSceneControlButtons")`, Record API `controls.tokens.tools.cassetteDeck`, при смене прав вызывается `ui.controls?.render?.({ reset: true })`) + горячая клавиша `game.keybindings.register` (в `init`).
  - Файл-пикер `foundry.applications.apps.FilePicker.implementation` и шрифты `foundry.applications.settings.menus.FontConfig`.
- **Виджет плеера (`CassetteWidget`):**
  - Ширина принадлежит только CSS-переменной `--cd-widget-width` (AppV2 остаётся на `width: "auto"`).
  - Тень `filter: drop-shadow(...)` расположена только на неподвижном `.cd-player-shell__cassette-base`, а не на контейнере вращающихся катушек.
  - Строгая граница **Patch (`#syncDomFromState`)** (статус, прогресс, кнопки, крышка, катушки без пересоздания `<img>`, кассета, бегущая строка, расшифровка, сторона полки) vs **Structural Render** (права, состав библиотеки, калибровка, выделенный хук `HOOKS.layoutOverrideChanged`).
  - Постоянно смонтированные слои кассеты/крышек (`hidden` + `.cd-widget [hidden] { display: none !important; }`) и полки (`.is-open` + `inert`), безопасные pointer-контроллеры (`.active`, `onInteractionEnd`, `detach()` в `attach()`), мгновенный `0ms` визуальный клик на `REW`/`FWD`, адаптивная сторона полки и переключатель `OPEN` (для `selectCassette` управляет общей крышкой, для чистого наблюдателя `browseUnlocked` без `selectCassette` открывает только локальный список кассет без остановки общей деки).
  - Ретро-СССР бегущая строка располагается строго **под** `.cd-player-shell`, не затрагивая калибровку `player-v2`. Расшифровка (`transcript`) рендерится строго как plain text, отображается только при непустом тексте и правах видимости кассеты, и автоматически открывается вверх (`.is-above`) у нижнего края экрана (или `.is-inset` на экстремально низком viewport). Единый стиль дисплея обеспечивают `Digital-7` (цифровые табло) и кириллический `Tektur` (`CassetteDeckDisplay`, SIL OFL v1.1).
- **GM-окна (`CassetteLibraryApp`, `CassettePermissionsApp`, `CassetteButtonSfxApp`, `DiagnosticsApp`):**
  - Все 4 окна поддерживают `window.resizable = true`, window-aware адаптивность через `@container (container-type: inline-size)`, синглтон-ярлыки `restricted: true` в Module Settings и игнорируют системные кнопки `.window-header` (`data-action="close"` и др.) в `#onActionClick`.
  - В `CassetteLibraryApp` используется явная модель черновика (`#draft` + неизменная `#draftBaseRevision` + отслеживание `#lastSelfSavedRevision` и окна эха), 12-колоночная сетка метаданных со слайдером силы эффекта, живой поиск с пустым состоянием, нумерация дорожек `#01`, сворачиваемые пустые заметки/транскрипты и изолированная локальная предпрослушка GM.

---

## 6. Ветвление и выпуск

- `main` — основная ветка релиза **`v2.0.0`** (тег `v2.0.0`).
- `deprecated-legacy` — замороженный архивный снимок версии `v1.1.8` (`2b00530`).
- Все изменения проходят обязательную проверку `npm run check` (`tools/check-syntax.mjs` + `node --test tests/*.test.mjs`).
