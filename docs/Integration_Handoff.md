# Phase 06 — подключение рабочего PostalService

## Точка подключения

- Интерфейс: [src/contracts/shared/postal-service.ts](../src/contracts/shared/postal-service.ts).
- Доменные DTO, результаты и ошибки: [src/contracts/shared/types.ts](../src/contracts/shared/types.ts).
- Публичный импорт: `src/contracts/shared` через [index.ts](../src/contracts/shared/index.ts).
- Точка подключения: переменная `postalService` в [src/main.tsx](../src/main.tsx). Один экземпляр передаётся в `SharedPostalAdapter` для всех пяти разделов. В приложении сейчас работает общий мок.

Пример подключения после добавления ядра участника №1. Имя фабрики и её путь в примере условны.

```ts
import type { PostalService } from './contracts/shared';
import { renderSharedPdf } from './application/shared/projections';
import { SharedPostalAdapter } from './application/shared/SharedPostalAdapter';

const postalService: PostalService = createProductionPostalService({ renderPdf: renderSharedPdf });
const service = new SharedPostalAdapter(postalService);
```

## Сигнатуры

```ts
createContainer(command: CreateContainerCommand): Promise<CommandResult<ContainerDetailsResult>>;
discardEmptyContainer(command: ContainerRevisionCommand): Promise<CommandResult<DiscardEmptyContainerResult>>;
getCatalogs(): Promise<PostalCatalogs>;
updateContainerDetails(command: UpdateContainerDetailsCommand): Promise<CommandResult<ContainerDetailsResult>>;
confirmReconciliation(command: ConfirmReconciliationCommand): Promise<CommandResult<ReconciliationResult>>;
getContainerContents(query: { containerSpi: string; snapshotId?: string }): Promise<ContainerContents | undefined>;
searchArchive(query: ArchiveQuery): Promise<ArchiveSearchResult>; // ArchiveQuery.departureId?: string
```

```ts
interface CreateContainerCommand {
  commandId: string;
  departureId: string;
  expectedDepartureRevision: number;
  pair: DirectionPair; // { containerDirection: string; manifestDirection: string; sourceRows: number[] }
  contentsType: ContentsType;
  containerType: ContainerType;
  tareModel: TareModel;
  tareNumber?: string | null;
  sealNumber?: string | null;
}

interface ContainerRevisionCommand {
  commandId: string;
  containerSpi: string;
  expectedRevision: number;
}

interface UpdateContainerDetailsCommand extends ContainerRevisionCommand {
  changes: { tareNumber?: string | null; sealNumber?: string | null };
}

interface ConfirmReconciliationCommand {
  countedPlaces: number;
  commandId: string;
  departureId: string;
  expectedRevision: number;
  documentVersionIds: string[];
}

type CommandResult<T> = { ok: true; data: T } | { ok: false; error: PostalServiceError };
```

Результат создания или изменения содержит `{ container: ContainerView, departure: DepartureSummary }`. Результат удаления содержит `{ containerSpi: string, departure: DepartureSummary }`. Результат сверки содержит `{ countedPlaces: number, departure: DepartureSummary, reconciledAt: string, documentVersionIds: string[] }`. Ревизия сверенного состава находится в `departure.revision`.

## Вызовы и обработка ошибок

**Создание пустой ёмкости.** [Containers.tsx](../src/ui/pages/containers/Containers.tsx) вызывает `changeContainer({type:'create', draft, commandId})` после выбора пары и тары в [ContainerForm.tsx](../src/ui/components/ContainerForm.tsx). [SharedPostalAdapter.ts](../src/application/shared/SharedPostalAdapter.ts) формирует команду из полей формы, справочника и ревизии вывоза, загруженной при открытии формы.

```ts
const result = await postalService.createContainer({
  commandId: 'c01-create', departureId: 'ВЫВ-0001', expectedDepartureRevision: 0,
  pair: { containerDirection: '101761', manifestDirection: '108970', sourceRows: [4781] },
  contentsType: 'registered', containerType: 'box', tareModel: 'box_standard',
  tareNumber: 'T-17', sealNumber: null,
});
if (result.ok) openCard(result.data.container.spi);
```

Пример успешного ответа, показаны поля для навигации и контроля состояния: `{ ok: true, data: { container: { spi: '2611301140000001', revision: 0, status: 'open', itemSpis: [] }, departure: { id: 'ВЫВ-0001', revision: 1, containerSpis: ['2611301140000001'] } } }`. Отклонения: `validation_error` для полей, пары и модели, `departure_transferred`, `stale_state`, `command_id_conflict`. Форма показывает ошибку и сохраняет ввод. В обработке `assign` с `target.kind: 'new'` по-прежнему атомарно создаёт ёмкость с первым вложением. Новая цель принимает необязательные `tareNumber` и `sealNumber`, чтобы сохранить поля этой формы.

**Удаление пустой ёмкости.** После подтверждения в [ContainerCard.tsx](../src/ui/pages/containers/ContainerCard.tsx) адаптер вызывает:

```ts
await postalService.discardEmptyContainer({
  commandId: 'c03-discard', containerSpi: '2611301140000001', expectedRevision: 0,
});
```

Пример ответа: `{ ok: true, data: { containerSpi: '2611301140000001', departure } }`, где `departure.containerSpis` больше не содержит ШИ, а ревизия увеличена. UI открывает реестр. Операция действует только для открытой пустой ёмкости активного вывоза. `container_not_empty` содержит `containerSpi`, закрытая возвращает `incompatible_container` с `reasons: ['status']`, переданная возвращает `departure_transferred`. Для отсутствующего ШИ возвращается `validation_error` с `fields: ['containerSpi']`. При `stale_state` UI перечитывает карточку. Повтор идентичной команды возвращает прежний ответ, даже когда место уже удалено. Исторические снимки и комплекты сохраняются. Этого метода не было в предоставленной версии пакета. Участнику №1 требуется проверить совместимость сигнатуры и кодов со своим ядром.

**Версионированные справочники.** `await postalService.getCatalogs()` возвращает, например, `{ version: 'demo-v1', departureId: 'ВЫВ-0001', directions, tareModels, manual, transport, ranks }`. В модели тары есть код вида и модели, пустая масса, предел брутто, поддерживаемые коды вложения и признаки обязательности номеров. `manual` возвращает пары `{code,label}` для происхождения, вида, категории, страны и основания допуска. В [Processing.tsx](../src/ui/pages/processing/Processing.tsx) ручная регистрация читает эти варианты и передаёт выбранные коды. Текущая форма правки карточки меняет только индекс. `evaluate` пересчитывает маршрут по плану сервиса. `ContainerForm` использует справочник для независимого создания и пересекает его с новыми моделями из `evaluate.capacityOptions` при создании с вложением. `ContainerCard` применяет требования модели при редактировании реквизитов. Прежнее `evaluate` возвращало варианты для одного отправления и не покрывало формы. Типизированных отказов запроса нет. Ошибка чтения обрабатывается как ошибка загрузки.

**Изменение реквизитов.** В [ContainerCard.tsx](../src/ui/pages/containers/ContainerCard.tsx) можно сохранить открытое место с вложениями:

```ts
await postalService.updateContainerDetails({
  commandId: 'c03-edit', containerSpi: '2611301140000001', expectedRevision: 1,
  changes: { tareNumber: 'T-17', sealNumber: 'PL-100' },
});
```

Успех возвращает ту же ёмкость с сохранёнными номерами, составом и новой ревизией, например `data.container = { spi: '2611301140000001', tareNumber: 'T-17', sealNumber: 'PL-100', itemSpis: ['IN261116000001'], revision: 2, … }`. Отсутствующее поле сохраняет прежнее значение, `null` или пустая строка очищает необязательный номер. Мок разрешает только эти два поля даже в пустой ёмкости. Пара направлений, вид вложения, модель, вид и массы тары недоступны для изменения без согласованной проверки состава и массы. Закрытая и переданная ёмкости отклоняются аналогично удалению, лишние поля дают `validation_error`. При `stale_state` карточка обновляется, введённые значения остаются в открытой форме для проверки оператором.

**Сверка мест.** [Dispatch.tsx](../src/ui/pages/dispatch/Dispatch.tsx) передаёт ввод оператора и токен показанного вывоза в адаптер. Пример команды ядру:

```ts
await postalService.confirmReconciliation({
  commandId: 'dispatch-count', departureId: 'ВЫВ-0001', expectedRevision: 4,
  documentVersionIds: ['label-2611301140000001-v1', 'label-2611301140000002-v1', 'f23a-2611301140000101-v1'],
  countedPlaces: 2,
});
```

Успех: `{ ok: true, data: { departure, countedPlaces: 2, reconciledAt: '2026-11-30T09:12:00Z', documentVersionIds } }`. Мок считает уникальные ШИ физических ёмкостей. При вводе 3 для этого же комплекта новый запрос возвращает:

```ts
{ ok: false, error: { code: 'count_mismatch', expectedPlaces: 2, countedPlaces: 3 } }
```

UI показывает оба числа. Отрицательное или дробное значение и неактуальный набор ID версий дают `validation_error`. Устаревшая ревизия даёт `stale_state`, неготовый комплект — `not_ready_to_transfer` с причинами. Сохранённая сверка содержит количество, ревизию и актуальные ID. Изменение состава или замена комплекта её сбрасывают. Передача повторно проверяет число мест, ревизию, версии и готовность. После передачи новый вывоз начинается через `startDeparture`.

**Чтение состава и архива.** [ContainerCard.tsx](../src/ui/pages/containers/ContainerCard.tsx) вызывает `getContainer(spi)` и `getTransferCandidates(spi, shipmentSpi)`. Адаптер читает `getContainerContents({containerSpi})`; опциональный `snapshotId` позволяет получить исторический снимок. `ContainerContents` включает ёмкость или снимок, пары `{ membership, shipment }` и флаг передачи. `undefined` означает отсутствие ёмкости или несовпадение снимка с ШИ. Сбой чтения отображается как ошибка загрузки. `WorkspaceState` по-прежнему обслуживает реестр, текущий комплект, попытки печати, вывоз и причины блокировок. Он содержит ШИ вложений, которых недостаточно для карточки состава.

[Archive.tsx](../src/ui/pages/archive/Archive.tsx) вызывает `getArchiveDetail(id)`, который использует `searchArchive({departureId: id})`. Пустая выдача означает отсутствие карточки. `ArchiveEntry` содержит снимки, все версии и попытки. UI разделяет актуальные и заменённые документы. Поиск по ШИ ёмкости использует существующий фильтр `containerSpi`. Общий поиск с подстрокой проецируется из результатов `searchArchive` с фильтрами дат. Журнал последних операций в обработке остаётся представлением текущей сессии.

## PDF и печать

[renderSharedPdf](../src/application/shared/projections.ts) принимает `DocumentRenderInput` из общего контракта и возвращает `Promise<Uint8Array>`. Передайте его как `renderPdf` при создании сервиса.

```ts
type DocumentRenderInput =
  | { kind: 'label'; document: DocumentSummary; container: ClosedContainerSnapshot }
  | { kind: 'f23a'; document: DocumentSummary; departure: DepartureSummary; containers: ClosedContainerSnapshot[] };
```

Ярлык строится по снимку закрытия, накладная — по комплекту снимков. Передаваемые `kind`, `ownerId`, `snapshotId`, даты и ОПС нужны для пользовательских названий, контекста и печатных форм, даже когда поля опциональны в DTO. У снимков храните расчётное, измеренное и документное брутто. Снимки и готовые PDF-байты привязывайте к версии и сохраняйте неизменяемыми. Явная повторная генерация после сбоя использует новый `commandId` и тот же `documentId`. Архивная повторная печать создаёт новую попытку по сохранённым байтам. Рендерер сохраняет встроенную кириллицу, Code 128 и многостраничную ф.23а. Формы и формат штрихкода демонстрационные до утверждения официальных образцов.

## Идемпотентность, хранение и вопросы интеграции

Новая операция получает новый `commandId`. При неопределённом исходе адаптер сохраняет ID и тело для повтора в текущей вкладке. Идентичная команда возвращает сохранённый результат. Изменённый запрос с прежним ID возвращает `{ code: 'command_id_conflict', commandId }`. `stale_state` содержит `entity`, `expectedVersionOrRevision` и `actualVersionOrRevision`; оператору показывается обновлённое состояние. Валидация предшествует изменению состояния. В рабочем IndexedDB изменения сущностей, индексов, счётчиков и квитанции одной команды должны фиксироваться атомарно. Повтор после закрытия вкладки требует сохранять исходный ID и параметры вне текущего React-процесса. Мок и клиентский повтор в памяти не подтверждают надёжность IndexedDB, межвкладочную синхронизацию и восстановление.

Рабочее ядро, XLSX и рабочие справочники участника №1 отсутствуют в доступных ветках. Нужно сверить `discardEmptyContainer`, `getContainerContents`, `ArchiveQuery.departureId`, поля результатов сверки и коды отказов. Подтвердите правила обязательных номеров, допустимые коды ручного допуска и политику редактирования характеристик тары. В ручной демоформе ОПС берётся из вывоза, группа, классификация, разряд и пересылка помечаются как синтетические. Рабочую политику подстановки этих полей необходимо согласовать. Мок начинает новый сеанс с пустым реестром. Прежние данные для регрессии доступны в тестовых конфигурациях того же общего мока. Прежняя реализация UI импортируется только историческими unit-тестами.

Результаты проверок этой версии и точные команды приведены в [Acceptance_Tests.md](Acceptance_Tests.md). Результаты участника №1 для его локальной сборки на `b92052d` относятся к предыдущей версии.
