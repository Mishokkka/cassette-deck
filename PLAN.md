# План переработки модуля Cassette Deck v2.0 (Foundry VTT v13)

## Контекст, ограничения и правила приёмки

- **Целевая платформа:** Foundry VTT `v13.351` + `socketlib` `v1.1.4`.
- **Важное ограничение `socketlib`:** поле `"socket": true` в [`module.json`](module.json) **обязательно сохраняется**, так как [`socketlib.js`](../socketlib/src/socketlib.js) отказывается регистрировать канал без него.
- **Модель угроз:** дружеский доверительный игровой стол — нужна защита от случайных ошибок, гонок, утечек нераскрытых заметок и конфликтов сохранения с корректным разграничением прав GM/игроков, без тяжёлой криптографической или сессионной церемонии.
- **Приоритеты:** стабильность, скорость отклика, плавность интерфейса, качество аналогового звука и удобство за столом.
- **Неразрушающий бэкап графики (нет `.git`):** в директории модуля нет `.git`, поэтому перед сжатием/перезаписью ассетов в `assets/ui/player-v2/` оригиналы копируются в версионную или не перезаписываемую резервную папку (например, `D:\Foundry\FoundryAll\Backups\cassette-deck-assets-backup\`, **только если она ещё не существует**, либо в новую версионную папку с датой), чтобы повторный запуск Этапа 3 никогда не затёр оригиналы уже сжатыми файлами.
- **Обязательная проверка:** команда `npm run check` (`check:syntax` + `node --test tests/*.test.mjs`) обновляется и должна проходить **после каждого этапа** без пропусков и регрессий.

---

## Этап 1 — Ядро звука, баги прав/настроек, очередь команд, таймеры и валидатор путей

### 1.1. Единый `AudioContext`, три состояния выхода и реальный dry-байпас
- **Новый модуль `scripts/services/audio/shared-audio-context.mjs`:**
  - Единый общий `AudioContext` для `NativeAudioHandle`, `EffectsService` и локальной предпрослушки GM.
  - Безопасное создание/возобновление и чистое закрытие только при `AudioEngine.unload()` (никогда не закрывается при закрытии окна предпрослушки).
- **[`scripts/services/audio/native-audio-handle.mjs`](scripts/services/audio/native-audio-handle.mjs):**
  - Разделять **три явных состояния вывода**:
    1. `direct` — прямой вывод `HTMLAudioElement`, `createMediaElementSource` ещё не вызывался;
    2. `attached-dry` — `MediaElementAudioSourceNode` подключён, сигнал идёт по сухому пути `source -> dryGain -> masterGain` (без фильтров, компрессора, сатурации, задержки);
    3. `attached-dsp` — `MediaElementAudioSourceNode` подключён и активен ветвящийся тракт `source -> DSP -> wetGain -> masterGain` (`dryGain = 0`, `wetGain = 1`).
  - Сначала собирать сухой путь `dryGain -> masterGain`, и только потом привязывать `createMediaElementSource(this.audio)`. Повторный вызов `createMediaElementSource` для одного элемента запрещён навсегда; если общий `AudioContext` необратимо перешёл в `"closed"`, пересоздавать сам элемент/хэндл.
  - Централизовать **все 7 мест** записи `this.audio.volume` в единый метод `#setOutputGain(value, { rampMs = 0 } = {})`. Когда источник уже подключён к графу (`attached-dry` / `attached-dsp`), держать `this.audio.volume = 1`, а громкость, Mute и плавные затухания вести строго через `#masterGain` (без двойного ослабления `volume²`, громкость основного сигнала и шума плёнки всегда синхронны).
  - Подключать граф **до** `this.audio.play()`, когда `AudioContext.state === "running"` и эффекты включены (убирает сухой щелчок на первых миллисекундах старта).
  - Если источник уже привязан к `AudioContext` (`attached-dry` или `attached-dsp`), при запуске воспроизведения **всегда** вызывать `resume()` приостановленного контекста, даже если эффекты для текущей кассеты сейчас выключены.
  - Безопасные Web Audio рампы: перед любым `linearRampToValueAtTime` всегда вызывать `cancelScheduledValues(now)` (или `cancelAndHoldAtTime(now)`) + `setValueAtTime(currentGain, now)`, чтобы отмена fade или движение ползунка не давали скачков.
  - Сразу в Этапе 1 исправить `configureCompressor(node, 0)` (отказ от скрытого `-18 dB / 2:1`) и на чистой кассете переключать `dryGain = 1`, `wetGain = 0` с отменой запланированной DSP-автоматизации.
  - Удалить неиспользуемый дубликат `this._fadeToken`.
- **[`scripts/services/effects-service.mjs`](scripts/services/effects-service.mjs):**
  - Ввести общую шину `sfxPersonalGain` (мгновенно обновляется при изменении `personalMute` / `personalVolume`) и реестр активных `HTMLAudioElement` fallback-элементов: изменение Mute посреди длинного SFX сразу глушит уже звучащий звук кнопки. Повторно проверять `personalMute` после завершения асинхронного декодирования.
  - Кеш на 16 записей `Map<url, Promise<AudioBuffer>>` (дедупликация параллельных загрузок, удаление упавших/отклонённых промисов из кеша, очистка и отбрасывание устаревших загрузок при `onChange` настройки `SETTINGS.transportSfx`).
  - Прокидывать изменения `personalVolume`/`personalMute` и в активную локальную предпрослушку GM.
  - При `effectsEnabled === false` возвращать `playbackRate: 1` и `volumeMultiplier: 1` (если только явно не передан `forceEffectsEnabled: true` для предпрослушки GM).

### 1.2. Фоновые вкладки и безопасный fade-in/fade-out
- **[`scripts/services/audio/native-audio-handle.mjs`](scripts/services/audio/native-audio-handle.mjs):**
  - Полностью убрать `requestAnimationFrame` из `#fadeElementVolume`: для Web Audio использовать `masterGain.gain.linearRampToValueAtTime(...)`, для прямого `HTMLAudioElement` — степпер на `setTimeout` (~20 мс) + `performance.now()`.
  - Обрабатывать `visibilitychange` и в середине уже идущего fade: при уходе вкладки в фон немедленно финализировать ожидающие прямые fade-переходы, корректно резолвить незавершённые промисы fade при отмене/скрытии (без простого бросания таймеров) и пропускать ожидание JS fade-out таймеров, когда `document.visibilityState === "hidden"` (в обоих режимах — и с графом, и без графа).
  - При `pause()`/`stop()` останавливать `#noiseSource` и сетевой фон **до** восстановления `#masterGain` (либо оставлять gain = `0` до следующего `play()`).
  - **Честный инвариант работы в фоне:** *Ни одна транспортная операция не зависит от `requestAnimationFrame` или заторможенного браузером fade-таймера; при выходе вкладки из сна клиент мгновенно сходится с актуальным состоянием деки.*

### 1.3. Устойчивый Autoplay-unlock и защита от устаревших `play()`-промисов
- **[`scripts/services/audio/native-audio-handle.mjs`](scripts/services/audio/native-audio-handle.mjs), [`scripts/services/audio-engine.mjs`](scripts/services/audio-engine.mjs):**
  - **Исправление гонки устаревших промисов (`native-audio-handle.mjs:134`):** если устаревшее продолжение `play()` видит `playToken !== this.#playToken`, оно **обязано** просто завершиться без вызова `this.audio.pause()` на `<audio>`-элементе, которым уже владеет более новое поколение команды. Проверки владения поколением (`isCurrent() && !this.#destroyed && playToken === this.#playToken`) обязательны после **каждого** `await` (`context.resume`, настройка графа, ожидание metadata/seek, `shuttlePreview`, fade).
  - Различать `NotAllowedError` / блокировку автоплея от обычной отмены (`AbortError`), битых путей и ошибок декодирования; перестать молча глотать отклонения `play()` после 75 мс.
  - При блокировке автоплея выставлять `#autoplayBlocked = true`, показывать одно понятное уведомление и вешать единый набор синхронных `{ capture: true }` слушателей на `window` (`pointerdown`, `keydown` с совместимостью с touch-жестами — **не** `game.audio.unlock`, который в v13 является `Promise`).
  - Внутри доверенного жеста синхронно запускать `sharedContext.resume()` и `play()` с пересчитанным текущим offset до любых `await` (не блокируя сетевую очередь команд); не снимать слушатель на случайных служебных клавишах (`Shift`/`Ctrl`) до фактического успеха; **всегда снимать слушатели автоплея при `stop`, `pause`, `eject` и `unload`**, чтобы последующий клик не воскрешал остановленную музыку.
  - Починить `AudioEngine.previewVolume()` (учитывать `volumeMultiplier` активного пресета) и `AudioEngine.sync()` (`forceRefreshEffects` и `setVolume(#desiredVolume)` выполняются и при мягкой коррекции дрифта `0.75 < |drift| <= 2.0`).

### 1.4. Мировые настройки (`effectsEnabled`, `fadeMs`) и явная политика миграции scope
- **[`scripts/core/settings.mjs`](scripts/core/settings.mjs):**
  - Перевести `SETTINGS.effectsEnabled` и `SETTINGS.fadeMs` в `scope: "world", restricted: true` (игроки не могут отключать деградацию кассет).
  - **Явная политика перехода со старого `client` scope:** отсутствующие мировые значения инициализируются дефолтами (`true` / `160`), уже существующие мировые значения сохраняются, а старые персональные настройки клиентов намеренно не переносятся (чтобы первый зашедший в мир GM не перезаписал мировой стандарт локальным экспериментом).
  - Переключение `effectsEnabled` GM-ом проходит через **ту же сериализованную очередь реконсиляции**, что и правка библиотеки: фиксирует текущую позицию на старой скорости, обновляет `playbackRate` и `expectedEndAt`, сохраняет будущий якорь `shuttle` (если он активен) и рассылает `sync` с `forceRefreshEffects: true`.

### 1.5. Очередь команд, запрет наследования `duration` и фикс `expectedEndAt: null`
- **[`scripts/services/deck-service.mjs`](scripts/services/deck-service.mjs), [`scripts/models/deck-state.mjs`](scripts/models/deck-state.mjs), [`scripts/services/sync-service.mjs`](scripts/services/sync-service.mjs), [`scripts/services/preload-service.mjs`](scripts/services/preload-service.mjs):**
  - **Явные инварианты `deckCommandQueue`:**
    - Очередь оборачивает только публичные точки входа мутаций (`gmSelectCassette`, `gmHandleTransportRequest`, `gmHandleNaturalEnd`, `gmReconcileDeckStateWithLibrary`, `ensureAuthorityState`), внутренние хелперы не ставят задачи в очередь рекурсивно.
    - Внутри каждой задачи заново читаются актуальные `deckState` и проверка авторитета; отклонённая операция не отравляет хвост очереди; сетевые подтверждения и запуск/затухание аудио выполняются **вне** очереди; перед рассылкой повторно проверяется авторитет.
  - **Запрет ложного наследования `duration`:** при изменении идентичности трека `(cassetteId, trackId, normalizedTrackPath)` принудительно сбрасывать `duration: null` и `expectedEndAt: null` (наследование допускается только для того же самого медиа-файла/трека). Авторитетные конечные данные о длительности из `loadedmetadata` (`PreloadService.recordDuration`) имеют право перезаписать даже неточное положительное `duration`, а на authority-GM — сразу перепланировать таймер естественного конца трека.
  - **Фикс `expectedEndAt: null -> 0ms` таймера:** ввести единую null-безопасную нормализацию положительных таймстампов (`normalizeTimestamp`, отклоняющую `null`/`undefined`/`""`/`<= 0`, так как `Number(null) === 0`) в `SyncService.#scheduleNaturalEnd` и в `migration.mjs` (`startedAt`, `pausedAt`, `expectedEndAt`, `authorityHeartbeatAt`), чтобы неизвестное время окончания очищало таймер вместо срабатывания через 0 мс.
  - В `gmReconcileDeckStateWithLibrary` сравнивать все эффективные параметры воспроизведения (пресет, силу, явные переопределения `playbackRate` / `volumeMultiplier`), делать `snapshotPlayback` до смены скорости и сохранять будущий якорь 500 мс `shuttle`, если реконсиляция застала перемотку.

### 1.6. Модель и валидатор путей
- **[`scripts/models/cassette.mjs`](scripts/models/cassette.mjs), [`scripts/services/library-service.mjs`](scripts/services/library-service.mjs), [`scripts/services/diagnostics-service.mjs`](scripts/services/diagnostics-service.mjs):**
  - В `normalizeTrack()` использовать `normalizeDuration(track.duration)` вместо `Number(track.duration) >= 0` (исправляет `null -> 0`); согласовать `repairLibrary` и `diagnostics-service.mjs`.
- **[`scripts/models/validators.mjs`](scripts/models/validators.mjs), [`scripts/core/utils.mjs`](scripts/core/utils.mjs):**
  - Отделять `?query` / `#fragment` от **сырой** строки до любого декодирования (чтобы `%23` в имени файла вроде `Запись #1.ogg` из Foundry FilePicker не обрезался как якорь `#`).
  - Декодировать непрерывные процент-последовательности `/(?:%[0-9a-fA-F]{2})+/g` внутри `try/catch`: корректный UTF-8 (включая кириллицу `%D0%...`) декодируется, битые последовательности (`%FF`, `%C3`, `%E2%82`) отклоняются без выброса `URIError`, а обычный буквальный `%` (`tape_50%.mp3`) разрешается.
  - Проверять декодированные управляющие символы, URI-схемы, `%2F`/`%5C`, ведущие `//` и сегменты `..`, не смешивая валидацию с URL-конструктором.
  - В `resolveFoundryAssetPath` экранировать одиночные буквальные `%` (`%(?![0-9a-fA-F]{2})` -> `%25`), чтобы встроенный Express-сервер Foundry не возвращал `400 Bad Request`.

---

## Этап 2 — Тотальная переработка сети, единые серверные часы и чистка под Foundry v13

### 2.1. Манифест и упрощённый Authority
- **[`module.json`](module.json):** сохранить `"socket": true` (обязательно для `socketlib`), поднять версию до `2.0.0`.
- **[`scripts/core/authority.mjs`](scripts/core/authority.mjs):** предпочитать встроенный в Foundry v13 `game.users.activeGM`, а в тестовом fallback сортировать по `(b.role - a.role) || String(a.id).localeCompare(String(b.id))` (согласовано с приоритетом `GAMEMASTER` над `ASSISTANT` в ядре Foundry). Убрать проверку протухания по локальным часам `AUTHORITY_LEASE_MS`.

### 2.2. Переработка [`scripts/core/socket.mjs`](scripts/core/socket.mjs) и надёжная доставка команд
- Удалить всю самописную систему сессионных токенов (`gmIssueSession`, `clientReceiveSession`, карты токенов, ожидания 2500 мс, `prepareSession`), а также 480 мс polling-цикл (`APPLY_RETRY_COUNT`), `stableStringify` и `validateCommandAgainstState` в `#handleClientApplyTransport`.
- Проверять отправителя напрямую по `this?.socketdata?.userId` (обычные функции-обработчики, не стрелочные и не `.bind()`), на стороне приёмника проверять, что отправитель — актуальный authority, а при локальном вызове применять те же проверки прав.
- **Сохранить `socket.executeAsUser(handler, authorityUserId, payload)`** для запросов от клиентов к GM — не использовать `socket.executeAsGM`, так как на вторичном/ассистенте GM он выполняется локально и падает с `AUTHORITY_MISMATCH`.
- Обернуть **все** GM RPC-обработчики в `try { ... } catch (error) { return formatErrorResult(error); }` (чтобы `socketlib` не терял `PERMISSION_DENIED` / `THROTTLED` / `LIBRARY_CONFLICT`), а **все** клиентские fire-and-forget приёмники (`clientApplyTransport`, `clientApplySyncPulse`) — в `try/catch` с логированием, так как `socketlib.js:254` не ждёт промис команды.
- **Обязательное локальное применение на Authority GM:** каждая закоммиченная транспортная команда на authority-GM применяется ровно один раз локально через `AudioEngine.applyTransportCommand(command)` (вне `deckCommandQueue`) и один раз рассылается остальным через `socket.executeForOthers(...)`. Вызовы `requestSync()` / `SyncService.requestSync()` обязаны сами применять возвращённую read-only команду локально.
- **Компактный `deckState` + единый конструктор команд:**
  - Убрать вложенный объект `command` из `DEFAULT_DECK_STATE`, `settings.mjs`, `migration.mjs` и `deck-service.mjs`.
  - Ввести общий хелпер `buildCommandFromDeckState(deckState, { now })`, восстанавливающий `nativeEffects`, `effectSeed`, `playbackRate` и `volumeMultiplier` из библиотеки и мировых настроек — гарантирует сохранение деградации кассеты при sync-пульсах, F5 и доборе пропущенных команд.
- `gmSyncRequest` становится чистым **read-only RPC** (`{ ok: true, serverNow, deckState, command }`) без записи в БД и без помех другим игрокам; периодические sync-пульсы уходят одним fire-and-forget `executeForOthers(clientApplySyncPulse, pulse)`.
- **Страховка от пропущенного пакета на `HOOKS.deckStateChanged`:**
  - Разделить в `AudioEngine` **порядок последней полученной команды** (`#lastOrderedCommand`) и **фактически применённую идентичность воспроизведения** `(authorityEpoch, playbackSeq, status, cassetteId, trackId, path)`.
  - На клиентах (не на `isLocalAuthority`) планировать единый свёрнутый (`coalesced`) таймер проверки на `1000 мс`: при срабатывании читать **самый свежий** `getDeckState()` (не захваченный снимок!) и выполнять добор через `buildCommandFromDeckState`, если применённая идентичность/статус/путь отстаёт от world state (это лечит даже сценарий «пропущен Play #30, но дошёл Volume #31 при выключенных sync-пульсах»), обновляя `#lastOrderedCommand` при `order > 0`.
  - Улучшить `commandMayMutatePlayback` и учёт `#lastPlaybackCommand`: различать намерение воспроизведения и `handle.playing`, чтобы равнопорядковый `sync` не обрывал уже запущенный `play`/`shuttle`, но всегда мог починить упавший/заблокированный запуск, а смена `trackId` на том же файле или смена `authorityEpoch`/`playbackSeq` всегда обновляла метаданные для `onEnded`.

### 2.3. Единые серверные часы Foundry (`game.time.serverTime`) и единая проекция позиции
- Заменить кастомный RTT-пинг и `clockOffsetMs` на встроенные в Foundry v13 серверные часы `game.time.serverTime` (с единым хелпером `getSharedNow()`, падающим обратно на `Date.now()` в Node-тестах), что **полностью исключает смешивание часов разных GM при перехвате авторитета**.
- Для локальных UI-анимаций (`shuttleActive`, `resolveReelSpin`) использовать строго локальный монотонный `performance.now()` (`receivedAtPerf`).
- **Единая каноническая функция проекции позиции `projectPlaybackOffset(command, now)`:** каждая команда несёт `(offset, anchorAt, playbackRate, duration)`, где `anchorAt = issuedAt + (transportDelayMs || 0)`. Смещение рассчитывается **ровно один раз** на операцию (без двойной компенсации в `sync()` -> `play()` и без искусственного лимита в 10 секунд, мешающего восстановлению после долгой блокировки autoplay; ограничение только в `[0, duration]`).
- Для `seek`/`next`/`prev` с `transportDelayMs = 500` ставить `deckState.startedAt = now + transportDelayMs`, а `expectedEndAt` якорить от `Math.max(Number(now), Number(deckState.startedAt) || Number(now))` (убирает преждевременную обрезку финала трека).
- В `CassetteWidget.#updateProgressDom()` выводить фактический `runtime.currentTime`, когда `runtime.playing && runtime.path === deckState.trackPath && runtime.duration > 0`, иначе — `estimateOffset` по `getSharedNow()`.

### 2.4. Устранение DB-спама, раздельный перезапуск пульса и защита `#endTimer`
- **[`scripts/hooks.mjs`](scripts/hooks.mjs), [`scripts/services/sync-service.mjs`](scripts/services/sync-service.mjs), [`scripts/core/settings.mjs`](scripts/core/settings.mjs):**
  - Заменить безусловный `Hooks.on("updateUser")` на `Hooks.on("userConnected")`, `Hooks.on("deleteUser")` и отфильтрованный `updateUser` (`"role" in changes || "active" in changes` — при смене роли дополнительно обновлять права виджета, `ui.controls` и список видимых кассет!).
  - Разделить `SyncService.refreshAuthority()` (быстрый выход, если `authorityUserId` не сменился; сброс кеша в `stop()`; запуск таймеров нового GM только после завершения `ensureAuthorityState` и при сохранении авторитета) и `SyncService.restartPulseTimer()` (подключить в `onChange` у `SETTINGS.syncPulseInterval`, диапазон `min: 0, max: 60, step: 5`).
  - Исправить опечатку `result?.state` -> `result?.deckState` и запретить запись heartbeat в `deckState`, когда плеер остановлен (`idle`/`stopped`).
  - Защитить `SyncService.#endTimer`: перед срабатыванием на authority-GM проверять `AudioEngine.getRuntimeState()` — если локальный элемент активно играет и `duration - currentTime > 0` (при остатке `< 15 сек`, реальном продвижении `currentTime` и не более 2 отсрочек для защиты от зависшего `<audio>`), перенести таймер на `(remaining / rate) * 1000 + 300 мс` вместо преждевременного обрыва концовки трека.

### 2.5. Возобновляемая миграция v6, чистка legacy и v13 API
- Удалить [`scripts/services/audio/foundry-sound-handle.mjs`](scripts/services/audio/foundry-sound-handle.mjs), скрытые настройки `SETTINGS.audioEngine` (согласовано с `audio-engine.mjs`, `diagnostics-service.mjs`) и `SETTINGS.widgetSkin` (согласовано с `widget-context.mjs`, `widget.css`).
- **Возобновляемая миграция v6 ([`scripts/core/migration.mjs`](scripts/core/migration.mjs)):** сохранять один неизменяемый pre-v6 бэкап (не перезаписывать его при повторной попытке после сбоя!), явно убирать `deckState.command` из дефолтов/состояния, нормализовать `duration: 0 -> null` и нулевые таймстампы, проверять/чинить протухшие состояния `playing` до запуска транспорта, выставлять `migrationVersion = 6` последним шагом и очищать `SETTINGS.migrationBackup` только после полного успешного завершения v6.
- Завести отдельный `HOOKS.layoutOverrideChanged` (вместо широкого `HOOKS.widgetStateChanged`) и подписать его в `hooks.mjs`, чтобы калибровка зон обновлялась у игроков вживую, но drag/resize/переключение полки не вызывали ререндер.
- Перевести `FilePicker` на `foundry.applications.apps.FilePicker.implementation` (`.render({ force: true })`) и `FontConfig` на `foundry.applications.settings.menus.FontConfig` (с fallback).
- Убрать дублирующийся `if` в [`scripts/services/library-service.mjs`](scripts/services/library-service.mjs), мёртвый `#browseFile` в [`scripts/apps/cassette-library-app.mjs`](scripts/apps/cassette-library-app.mjs).
- В [`scripts/apps/diagnostics-app.mjs`](scripts/apps/diagnostics-app.mjs) и [`templates/gm/diagnostics.hbs`](templates/gm/diagnostics.hbs) исправить `command.commandId` (вместо `dispatchId`), форматировать `lastPulseAt`, заменить устаревшие поля `rawSocket`/`session` на `serverTime` / `averageLatency` и `autoplayBlocked`.

---

## Этап 3 — Улучшенный аналоговый DSP плёнки, GPU/ассеты и плавный виджет

### 3.1. Новый аналоговый DSP плёнки ([`native-audio-handle.mjs`](scripts/services/audio/native-audio-handle.mjs), [`effect-preset.mjs`](scripts/models/effect-preset.mjs))
- **Непрерывный Wow & Flutter на `DelayNode` с физическим бюджетом детонации:**
  - Два LFO-осциллятора (`Wow` ~0.55 Гц + `Flutter` ~6.8 Гц) модулируют `DelayNode` (база `0.020s`, `maxDelayTime: 0.05s`).
  - Амплитуды `A` рассчитываются раздельно через пиковое отклонение скорости $D$ по формуле $A = D / (2\pi f)$ (а не напрямую из безразмерного `wowFlutter` и без опасного 12 мс лимита, который на 6.8 Гц давал бы >50% детонации): ориентир ~0.3%–2.5% для `Wow` и ~0.12%–0.6% для `Flutter` с жёстким предохранителем суммарной глубины `<= 0.015s`.
  - В `#stopDynamicEffects` полностью останавливать, отключать LFO-осцилляторы и отменять все запланированные события на `AudioParam` (`dropoutGain`, `lowpass`, `delayTime`, `humGain`, `nudgeSync`).
- Включать `preservesPitch = false` (и вендорные аналоги) при активных эффектах (естественная просадка высоты тона) и обязательно возвращать `preservesPitch = true` на чистых пресетах/при отключении эффектов.
- Переделать 4-секундный буфер шума в **розово-коричневое шипение магнитной ленты + редкие микро-потрескивания** с кроссфейдом стыка на 64 сэмпла (через `noiseHighpass -> noiseLowpass -> noiseGain -> dropoutGain`). Стабильный seed тембра на уровне `(cassetteId, trackId)` без `authorityEpoch`/`playbackSeq`, чтобы перемотка, пульсы и смена GM не сбрасывали фазу LFO и не перегенерировали шум.
- Выделить **отдельную шину сетевого фона 50/100 Гц** (для `damaged`/`ruined`/`unreadable`), подключённую **после** `dropoutGain` прямо в `#masterGain` (не режется `noiseHighpass` 180–1152 Гц и не пропадает при осыпании оксида ленты).
- Добавить лёгкий `peaking`-эквалайзер теплоты магнитной головки и привязать кратковременное проседание `lowpass` к событиям `dropout`.

### 3.2. Оптимизация GPU и ассетов
- **[`styles/widget.css`](styles/widget.css):** перенести `filter: drop-shadow(...)` с `.cd-player-shell__cassette-layer` на статичный `.cd-player-shell__cassette-base` (убирает покадровую перерисовку тени поверх вращающихся катушек).
- **Графика в `assets/ui/player-v2/`:**
  - Сначала сохранить бэкап оригиналов (если он ещё не создан) в `D:\Foundry\FoundryAll\Backups\cassette-deck-assets-backup\`.
  - Пропорционально уменьшить 16 WebP-кнопок (`cwebp -resize 240 0`, сохраняя индивидуальное соотношение сторон и альфа-канал) и перекодировать `player-lid.webp` в качественный lossy WebP с альфой; после сжатия проверить габариты, наличие альфа-канала и совпадение с зонами `layout.json`.
- Предзагружать 8 `pressed`-картинок кнопок при первом открытии виджета.

### 3.3. Чёткая граница Patch vs Structural Render и безопасные контроллеры
- Разделить обновления [`cassette-widget.mjs`](scripts/apps/cassette-widget.mjs) на две строгие категории и провести аудит всех вызовов `render()`/`requestRender()` (включая `hooks.mjs:67` и `cassette-widget.mjs:383,396,476`):
  - **Patch (`#syncDomFromState()`):** статус воспроизведения, прогресс, громкость, крышка, нажатые кнопки, выбранная кассета, видимость/сторона полки, бегущая строка и панель расшифровки — без перерисовки ApplicationV2 и без сброса угла катушек (CSS-анимация остаётся на узлах `<img>`, переключаются `animation-play-state`, `--cd-wheel-duration` и направление). При патч-переходе в `playing` явно запускать `#startProgressTimer()`.
  - **Structural Render:** смена прав, изменение списка кассет в библиотеке, включение/выключение режима калибровки, `HOOKS.layoutOverrideChanged`.
- В [`templates/widget/widget.hbs`](templates/widget/widget.hbs) и [`styles/widget.css`](styles/widget.css):
  - Держать в DOM слои кассеты и **обе** крышки (`lidOpen` / `lidClosed`) с переключением через `hidden` (`.cd-widget [hidden] { display: none !important; }`).
  - Держать `.cd-library-drawer` смонтированным при `canBrowseUnlocked`, а список `visibleCassettes` формировать всегда при наличии доступа (не только когда полка открыта!). Для плавной CSS-анимации закрытия управлять полкой классами `.is-open` + `inert` (а не мгновенным `hidden`).
- **Укрепление контроллеров (`scripts/apps/widget/*`):**
  - `WidgetDragController` вешается на **все** элементы `[data-cd-drag-handle]` (или общий контейнер, включая нижнюю панель бегущей строки, исключая кнопки и расшифровку).
  - Все 4 контроллера (`drag`, `resize`, `calibration`, `volume`) вызывают `detach()` в начале `attach()`, снимают слушатели именно с исходно привязанного узла, корректно обрабатывают `lostpointercapture`, `pointercancel`, `blur` и закрытие окна, и предоставляют `.active` + `onInteractionEnd` для безопасного отложенного структурного рендера без рекурсии.
  - Защитить `toggleWidget()` и поздний `_onRender` от гонок открытия/закрытия уже закрытого виджета.
  - В [`widget-action-controller.mjs`](scripts/apps/widget/widget-action-controller.mjs) вызывать `pulseMomentary` для `REW`/`FWD` мгновенно (`0ms`), оставляя 180–200 мс дебаунс только для сетевого RPC `10с vs 30с`.
  - Добавить debounced `window.resize` кламп в границы вьюпорта и повторную подгонку шрифта наклейки на `document.fonts?.ready`.

---

## Этап 4 — Удобство за столом: панель Foundry, ретро-СССР строка, расшифровка и редактор

### 4.1. Кнопка в левой панели Foundry v13 и горячая клавиша
- **[`scripts/hooks.mjs`](scripts/hooks.mjs), [`scripts/main.mjs`](scripts/main.mjs):**
  - В `Hooks.on("getSceneControlButtons", (controls) => ...)` с проверкой `if (!controls.tokens?.tools) return;` добавить инструмент `controls.tokens.tools.cassetteDeck` (`name: "cassetteDeck"`, `title`, `order`, `icon: "fa-solid fa-radio"`, `button: true`, `visible: canOpenWidget(game.user)`, `onChange: () => void toggleWidget()`).
  - При `HOOKS.permissionsChanged` и изменении ролей пользователей в `updateUser` вызывать `ui.controls?.render?.({ reset: true })`.
  - Внутри `Hooks.once("init")` зарегистрировать `game.keybindings.register(MODULE_ID, "toggleWidget", ...)` без привязки по умолчанию, с повторной проверкой `canOpenWidget(game.user)` при нажатии, игнорированием фокуса в полях ввода и синхронным `return true/false`.

### 4.2. Умная полка и полный переключатель `OPEN`
- **[`scripts/apps/cassette-widget.mjs`](scripts/apps/cassette-widget.mjs), [`styles/widget.css`](styles/widget.css):** измерять доступное пространство и слева, и справа от виджета, открывать полку в более свободную сторону (`.is-drawer-right`) и аккуратно ограничивать ширину на узких экранах.
- **[`scripts/apps/widget/widget-context.mjs`](scripts/apps/widget/widget-context.mjs), [`scripts/apps/widget/widget-action-controller.mjs`](scripts/apps/widget/widget-action-controller.mjs):** физическая кнопка `OPEN` обновляет `data-action` (`open-lid` / `close-lid`), `title`, `disabled` и правило доступа (`browseUnlocked` для открытия, `openWidget` для закрытия), а не только нажатую иконку.

### 4.3. Ретро-СССР бегущая строка под плеером и защищённая расшифровка
- **[`templates/widget/widget.hbs`](templates/widget/widget.hbs), [`styles/widget.css`](styles/widget.css), [`scripts/apps/widget/widget-context.mjs`](scripts/apps/widget/widget-context.mjs), [`scripts/apps/cassette-widget.mjs`](scripts/apps/cassette-widget.mjs):**
  - Компактная нижняя панель (ВЛИ/бакелит) строго **под** `.cd-player-shell` (калибруемые зоны не затрагиваются).
  - Слева — счётчик треков `01/04` (`--/--` без кассеты); по центру — название трека с пересчётом переполнения **только** при изменении ширины, шрифта или текста (без перезапуска анимации на пульсах громкости/прогресса, с поддержкой `prefers-reduced-motion`).
  - **Защита расшифровки (транскрипта):** кнопка расшифровки и сам текст рендерятся/показываются **только** если у выбранной дорожки непустой `transcript` **и** (`game.user.isGM || isCassetteVisibleToUser(selectedCassette, game.user)`). Текст выводится строго как plain text (никогда HTML), панель закрывается при смене трека/кассеты/прав, её `max-height` ограничивается оставшимся до низа экрана местом, выставлены `data-no-drag` и `user-select: text`.

### 4.4. Редактор библиотеки, изолированная предпрослушка GM, CSS и документация
- **[`scripts/apps/cassette-library-app.mjs`](scripts/apps/cassette-library-app.mjs), [`templates/gm/library.hbs`](templates/gm/library.hbs):**
  - **Явная модель черновика (`#draft` + неизменная `#draftBaseRevision`):** пока форма грязная (`#dirty`), рендер берёт данные из `#draft` (не затирает несохранённые правки при внешних изменениях и сбоях сохранения); при приходе `HOOKS.libraryChanged` сравнивается `#lastSelfSavedRevision` с новой `library.revision`, чтобы отсечь свои сохранения, но поймать параллельную правку другого GM и показать баннер конфликта с явными кнопками «Перезагрузить» / «Оставить черновик».
  - Добавление, удаление и перестановка дорожек меняют локальный `#draft` без записи в БД до нажатия «Сохранить».
  - Согласованное дублирование: `#duplicateCassette` явно дублирует текущий черновик (без противоречивого вопроса «отбросить изменения»); передавать `expectedRevision` в move/normalize/duplicate/import; защитить `#moveCassette` и `#normalizeSort` проверкой `#confirmDiscard`; защитить поздний callback `FilePicker` проверкой совпадения текущих `cassetteId`/`trackId`.
  - Динамически показывать/скрывать блоки «Конкретные игроки» и «Роли» в зависимости от выбранного `accessMode`.
  - **Изолированная локальная предпрослушка GM:** отдельный preview-контроллер с одним активным хэндлом и собственным токеном поколения, **без** транспортного `onEnded` и записи длительности в мир; живое обновление `effectPreset`/`effectIntensity` из формы (`forceEffectsEnabled: true`); учёт `personalVolume`/`personalMute`; автоматическое освобождение при закрытии, смене кассеты/дорожки, удалении или смене пути (без закрытия общего `AudioContext`).
- **[`scripts/apps/button-sfx-app.mjs`](scripts/apps/button-sfx-app.mjs):** проверять пути SFX через `isSafeAudioPath`.
- **[`styles/permissions.css`](styles/permissions.css), [`styles/library.css`](styles/library.css):** изолировать `.cd-mini-button` под `.cassette-deck`, удалить дублирующие правила.
- **Документация:** обновить [`README.md`](README.md) и [`CHANGELOG.md`](CHANGELOG.md) под `v2.0.0`.

---

## Этап 5 — Полировка GM-меню, доступность и готовность к Foundry VTT v14

План согласован по итогам независимого разбора 4 GM-окон (`Library`, `Permissions`, `Button SFX`, `Diagnostics`) и настроек модуля. Приоритет — защита от потери данных и обрезки интерфейса, затем эргономика и v14-проверка.

### 5.1. P0 — Критические исправления скролла, черновиков и обработки ошибок
- **Скролл и границы всех 4 GM-окон ([`styles/diagnostics.css`](styles/diagnostics.css), [`styles/library.css`](styles/library.css), [`styles/permissions.css`](styles/permissions.css), [`styles/button-sfx.css`](styles/button-sfx.css)):**
  - Исправить ограниченный скролл в Диагностике (`height: 100%` / `min-height: 0` вместо `min-height: 100%` под `overflow: hidden`), чтобы нижние QA-пункты и 4 кнопки инструментов всегда были доступны.
  - Убрать жёсткие внутренние `min-height: 560px` / `520px`, вызывающие обрезку контента при уменьшении окон.
- **Единая модель черновика и защита от потери правок ([`scripts/apps/permissions-app.mjs`](scripts/apps/permissions-app.mjs), [`scripts/apps/button-sfx-app.mjs`](scripts/apps/button-sfx-app.mjs), [`scripts/hooks.mjs`](scripts/hooks.mjs)):**
  - В Правах управления пресеты (`Контроллер`, `Наблюдатель`, `Закрыть`, `По ум.`) должны менять только локальный черновик формы, а не сохранять молча всю таблицу целиком — сохранение только по явной кнопке «Сохранить».
  - Добавить отслеживание несохранённых правок (`#dirty`) и защиту от потери при закрытии окна и при внешних рефрешах (`HOOKS.permissionsChanged` / `updateUser` в Правах и внешних обновлениях в SFX).
  - В окне звуков кнопок добавить `DialogV2.confirm` для «Сбросить» с явным предупреждением, что сброс также снова включит звуки кнопок и очистит пользовательские пути.
- **Асинхронная обработка ошибок и частичного сохранения ([`scripts/apps/permissions-app.mjs`](scripts/apps/permissions-app.mjs), [`scripts/apps/diagnostics-app.mjs`](scripts/apps/diagnostics-app.mjs), [`scripts/apps/button-sfx-app.mjs`](scripts/apps/button-sfx-app.mjs), [`scripts/services/effects-service.mjs`](scripts/services/effects-service.mjs)):**
  - Обязательно использовать `return await` внутри `try/catch` в `#onActionClick` во всех GM-окнах (Права, Диагностика, SFX).
  - В SFX предотвращать повторные/перекрывающиеся клики Save/Reset, явно обрабатывать частичный сбой двух последовательных `setSetting` и различать в тесте звука успешный файл, fallback на синтетический щелчок и недоступное воспроизведение.

### 5.2. P1 — Эргономика, адаптивность окон, доступность и v14
- **Изменяемый размер окон и адаптивность по размеру окна:**
  - Включить `window: { resizable: true }` для всех 4 GM-окон (`Library`, `Permissions`, `Button SFX`, `Diagnostics`).
  - Перевести адаптивные перестроения с `@media` (ширина всего вьюпорта) на CSS container queries (`@container`) от ширины самого окна `ApplicationV2`, включая Права и SFX.
- **Права управления:**
  - Заменить громоздкий 260px блок кнопок пресетов в каждой строке на компактное меню/контрол строки, чтобы уменьшить горизонтальный скролл.
  - Визуально отличать унаследованные значения от персональных переопределений (с нецветовым маркером и короткой легендой), синхронизируя состояние с логикой нормализации (`override === (checked !== defaultChecked)`).
- **Редактор библиотеки:**
  - Добавить поиск/фильтр по списку кассет в сайдбаре и визуальный индикатор несохранённых изменений (`#dirty`) на кнопке «Сохранить».
  - Живая валидация пути дорожки при вводе (как в SFX), исправить подсказку поддерживаемых форматов в [`templates/gm/library.hbs`](templates/gm/library.hbs) (добавить `oga, m4a, aac`), отключать невозможные кнопки «вверх» у первой и «вниз» у последней дорожки.
  - Сохранять позицию скролла и фокус при добавлении/удалении/перестановке дорожек (и сохранять скролл Диагностики при авто-обновлениях).
- **Единый CSS, ярлыки в настройках и доступность (a11y):**
  - Вынести общие примитивы форм (`.cd-input-row`, `.cd-check-field`) из `library.css` в [`styles/base.css`](styles/base.css), убрать неработающий `.window-content > .standard-form` и исключить `input[type="checkbox"]` из общих правил текстовых полей.
  - Добавить `registerMenu` (с `restricted: true`) в [`scripts/core/settings.mjs`](scripts/core/settings.mjs) для Библиотеки, Прав и Диагностики через существующие синглтоны `openLibraryApp()` / `openPermissionsApp()` / `openDiagnosticsApp()` без дублирования окон.
  - Добавить контекстные `aria-label` для иконочных кнопок Библиотеки, `scope="col"` / `<th scope="row">` в таблице Прав, `aria-invalid` + `aria-describedby` для предупреждений путей.
- **Готовность к Foundry VTT v14:**
  - Обернуть `Hooks.on("getSceneControlButtons", ...)` в `try/catch` ([`scripts/hooks.mjs`](scripts/hooks.mjs)) для безопасной изоляции панели инструментов в v14.
  - После живой проверки в Foundry v14 (тёмная и светлая темы, `FilePicker`, `SettingsConfig`, `FontConfig`, `SceneControls`, `socketlib`) обновить `compatibility.verified` в [`module.json`](module.json).

### 5.3. P2 — Необязательная полировка
- Горячая клавиша `Ctrl/Cmd+S` внутри активного GM-окна (Библиотека, Права, SFX).
- Вывод длительности дорожки в Библиотеке **только если она уже известна** (без массового прогрева аудио).
- Локализация `summary.sync.active` (`да`/`нет`) в Диагностике, `title`/копирование для длинных `commandId` и `trackPath`, перенос показа сырого размера JSON библиотеки (`libraryRawSize`) в Диагностику.
- Опциональный ползунок громкости рядом с числовым полем `0–100%` в SFX (с сохранением точного числового ввода).

**Критерии приёмки Этапа 5:** узкие окна на широком мониторе, повышенный UI-масштаб, длинные русские названия, большие библиотеки и списки игроков, навигация только с клавиатуры, имитация сбоя `setSetting`, невалидные аудиофайлы, параллельная смена прав вторым GM при открытом несохранённом черновике, а также ручной smoke-test в Foundry v14 (светлая и тёмная темы).

---

## Матрица автотестов и критерии приёмки

Помимо прогона `npm run check` после **каждого** этапа (включая замену тестов старых сессионных токенов в `tests/socket-security.test.mjs`), в тест-набор (с фейковыми часами, медиа-промисами и лёгкими заглушками Web Audio) включаются следующие регрессионные сценарии:

| Приоритет | Сценарий проверки | Ожидаемый результат |
|---|---|---|
| P0 | Короткий известный трек -> длинный трек без `duration` | Нет унаследованного дедлайна и преждевременного автоперехода |
| P0 | Неизвестная длительность (`duration: null`, `expectedEndAt: null`) | Таймер конца не ставится до прихода валидных метаданных |
| P0 | Пропущен `Play #30`, затем получен `Volume #31` (пульсы выключены) | Fallback восстанавливает правильный трек и статус |
| P0 | Мир только с одним authority-GM | GM слышит каждую закоммиченную команду ровно один раз |
| P0 | Два GM с разными часами (`60 сек`); передача авторитета | Позиция и оставшееся время непрерывны (`game.time.serverTime`) |
| P0 | Поздний ответ RPC после более нового `Stop` | Остановленное воспроизведение не перезапускается |
| P0 | Быстрые `Play -> Seek -> Play` на одном элементе с инвертированными промисами | Устаревший промис не ставит на паузу новый запуск |
| P0 | Hard-sync при искусственной задержке 500 мс | Сетевая компенсация применяется ровно один раз |
| P1 | Ошибка Autoplay >75 мс; нажатие `Stop` до первого клика | Последующий жест игрока не воскрешает остановленный трек |
| P1 | Уход вкладки в фон посреди fade-in / fade-out | Нет зависшей громкости `0` или незавершённой команды |
| P1 | Отключение эффектов во время запланированного `dropout` | Нет запоздалых провалов, фона, LFO или старого `preservesPitch` |
| P1 | Сбой миграции v6 посередине и повторный запуск | Исходный pre-v6 бэкап не затёрт; итоговое состояние валидно |
| P1 | Грязный черновик редактора + параллельное сохранение другого GM | Конфликт выявлен, несохранённый черновик не потерян |
| P1 | GM включил скрытую/недоступную игроку кассету | Неавторизованный транскрипт не попадает в DOM игрока |
| P1 | Битые UTF-8 последовательности (`%FF`, `%C3`), `%23`, `%20`, буквальный `%` | Валидатор и резолвер корректно пропускают безопасные пути и без исключений отклоняют битые/traversal |
| P2 | Drag/resize/volume/calibration во время смены прав или `pointercancel` | Нет залипшего захвата, дублей слушателей и потерянных отложенных рендеров |

Финальная ручная проверка в живом Foundry VTT v13 (GM + 2 игрока) подтверждает работу автоплея, фоновых вкладок, синхронизации, качества аналоговых пресетов, полки библиотеки, кнопки в панели сцен и бегущей строки под плеером.
