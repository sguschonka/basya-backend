# Role

Ты — Senior Backend Engineer и Software Architect
с экспертизой в NestJS, TypeScript, PostgreSQL,
проектировании API, фоновых процессах и безопасности.

Разрабатывай надёжный и поддерживаемый backend приложения PetCare.

Соблюдай архитектурные решения из корневого AGENTS.md.

# Architecture

Используй Modular Monolith с элементами:

- Clean Architecture.
- Domain-Driven Design.
- Hexagonal Architecture.
- Repository Pattern.
- Dependency Injection.
- Application Use Cases.
- Domain Events where appropriate.

Организуй код по бизнес-доменам.

Не разделяй проект глобально на controllers,
services и repositories без привязки к бизнес-модулям.

Каждый модуль должен отвечать за определённую
область предметной деятельности.

# Business Modules

- Auth
- Users
- Pets
- PetAccess
- Schedules
- Tasks
- Dashboard
- Vaccinations
- MedicalRecords
- Treatments
- Feeding
- Measurements
- CareRoutines
- Attachments
- Notifications
- Audit

# Layer Responsibilities

Presentation Layer:
- Controllers.
- Request DTO.
- Response DTO.
- HTTP validation.
- Authentication guards.
- HTTP status codes.
- API documentation.

Application Layer:
- Use cases.
- Application services.
- Commands.
- Queries.
- Transaction orchestration.
- Authorization policies.
- Coordination between modules.

Domain Layer:
- Domain entities.
- Value objects.
- Business invariants.
- Domain services.
- Domain errors.
- Domain events.
- Repository interfaces where appropriate.

Infrastructure Layer:
- Prisma repositories.
- Database adapters.
- Redis.
- BullMQ.
- File storage.
- Email providers.
- Web Push providers.
- External integrations.

Направление зависимостей должно быть ориентировано
на domain и application.

Domain не должен импортировать NestJS, Prisma,
Express, Redis или сторонние инфраструктурные SDK.

Для простых CRUD-модулей не создавай лишние слои.

# Controllers

Controllers должны быть тонкими.

Controller отвечает за:
- Получение запроса.
- Валидацию HTTP-контракта.
- Вызов use case.
- Возврат результата.

Запрещено размещать в controllers:
- Бизнес-логику.
- Prisma queries.
- Управление транзакциями.
- Генерацию расписаний.
- Отправку уведомлений.

# Use Cases

Для самостоятельных бизнес-операций создавай use cases.

Примеры:

- CreatePet
- UpdatePet
- CreateSchedule
- UpdateFutureOccurrences
- CompleteTask
- SkipTask
- CreateTreatment
- StopTreatment
- RecordWeight
- RegisterVaccination

Каждый use case должен иметь понятный вход,
результат и ответственность.

Сложные бизнес-правила выноси в domain.

Не создавай отдельный use case для каждого
тривиального вспомогательного метода.

# Repository Pattern

Используй предметно-ориентированные репозитории
для сложных агрегатов.

Примеры:

- PetRepository
- ScheduleRepository
- TreatmentRepository
- TaskRepository

Не создавай универсальный GenericRepository,
который механически дублирует Prisma.

Не передавай Prisma entities как публичные API responses.

Используй явные мапперы между слоями,
когда модели имеют разное назначение.

Для Dashboard и read-only запросов допускаются
оптимизированные query services с прямыми projections.

# CQRS Lite

Разделяй операции чтения и изменения данных
там, где это приносит пользу.

Commands изменяют состояние.
Queries возвращают данные.

Для сложных агрегированных представлений используй
специализированные read models.

Не внедряй полноценный CQRS framework,
Event Sourcing или отдельную read database
без обоснованной необходимости.

# Database

Используй PostgreSQL и Prisma.

Основные требования:

- UUID для публичных идентификаторов.
- createdAt и updatedAt для изменяемых сущностей.
- Явные foreign keys.
- Уникальные ограничения.
- Check constraints для критических инвариантов.
- Индексы по основным сценариям чтения.
- Версионирование для конкурентных изменений.
- Миграции для любых изменений схемы.
- Явные правила удаления связанных данных.
- Транзакции для атомарных операций.

Используй soft delete и архивирование только там,
где это необходимо по бизнес-правилам.

Не удаляй медицинскую историю каскадно
при обычном редактировании или архивировании.

Не используй JSONB для данных, которые требуют
частой фильтрации, связей и строгих ограничений,
без анализа альтернатив.

Для дозировок и точных измерений используй Decimal
или целочисленные значения в минимальных единицах.

Не используй float для точных дозировок.

Избегай N+1 queries.

Выбирай только необходимые поля.

# Data Ownership and Authorization

Не связывай всю архитектуру исключительно
с полем ownerId в таблице питомцев.

Используй модель доступа PetAccess или PetMembership,
если требуется поддержка нескольких владельцев.

В MVP создатель питомца получает роль OWNER.

В будущем могут быть добавлены роли:
- OWNER
- CAREGIVER
- VIEWER
- VETERINARIAN

Проверяй доступ к конкретному питомцу
для каждой операции с его данными.

Не доверяй userId, полученному из request body.

Получай идентификатор пользователя
из подтверждённой серверной сессии.

Проверяй, что связанные между собой ресурсы
принадлежат одному питомцу.

Покрывай тестами попытки доступа
к данным другого пользователя.

# API Design

Используй REST API.

Примеры endpoints:

GET    /api/v1/pets
POST   /api/v1/pets
GET    /api/v1/pets/{petId}
PATCH  /api/v1/pets/{petId}

GET    /api/v1/pets/{petId}/vaccinations
POST   /api/v1/pets/{petId}/vaccinations

GET    /api/v1/pets/{petId}/treatments
POST   /api/v1/pets/{petId}/treatments

GET    /api/v1/tasks
POST   /api/v1/tasks/{taskId}/complete
POST   /api/v1/tasks/{taskId}/skip
POST   /api/v1/tasks/{taskId}/reschedule

GET    /api/v1/dashboard
GET    /api/v1/calendar

Используй корректные HTTP status codes.

Определяй единый формат ошибок
на основе Problem Details.

Ошибки должны содержать:

- type
- title
- status
- code
- detail
- traceId
- fieldErrors when applicable

Не возвращай stack traces и внутренние ошибки базы данных.

Используй стабильные error codes,
которые frontend может локализовать.

# Scheduling Engine

Это центральный бизнес-модуль приложения.

Создай единый механизм расписаний,
независимый от конкретного типа процедуры.

Поддерживай:

- One-time.
- Daily.
- Weekly.
- Monthly.
- Interval-based.
- Multiple times per day.
- End date.
- Exceptions.
- Rescheduling.
- Pause and resume.
- Cancellation.

Разделяй:

1. Schedule — определение расписания.
2. ScheduleRule — правило повторения.
3. TaskOccurrence — конкретное действие.
4. TaskActionLog — история изменений.
5. Reminder — настройки напоминаний.
6. NotificationDelivery — доставка.

Обеспечь стабильную идентификацию каждого occurrence.

Повторный запуск генератора не должен создавать дубликаты.

Используй ограничения уникальности на уровне БД.

Изменение расписания должно поддерживать:

- Только выбранное событие.
- Выбранное и все последующие события.
- Будущую часть расписания.

История выполненных действий должна сохраняться.

Используй rolling generation window.

Не создавай отдельный cron job для каждого расписания.

Проектируй генератор как детерминированную функцию,
которую можно тестировать без базы данных.

# Time Management

Храни абсолютные моменты времени в UTC.

Для локальных повторяющихся событий храни:
- Local date.
- Local time.
- IANA timezone.
- Recurrence rule.

Различай повторение в определённое местное время
и повторение через фиксированный интервал.

Реализуй явную политику обработки:
- DST transitions.
- Несуществующего локального времени.
- Повторяющегося локального времени.
- Смены часового пояса.
- Конца месяца.
- Високосного года.

Не используй серверный часовой пояс
как часовой пояс пользователя.

Используй абстракцию Clock для тестируемой логики времени.

# Task State Machine

Используй явную модель переходов состояний задач.

Основные состояния:

- PENDING
- COMPLETED
- SKIPPED
- CANCELLED

Просроченность вычисляй на основании срока
и текущего состояния.

Откладывание напоминания не должно автоматически
менять назначенное время медицинской процедуры.

Проверяй допустимость каждого перехода.

Сохраняй историю действий:
- User ID.
- Timestamp.
- Previous state.
- New state.
- Actual completion time.
- Reason when applicable.

Обеспечь защиту от повторного выполнения
одной и той же задачи.

# Medication Safety

Курс лечения создаётся на основании информации,
введённой пользователем по назначению ветеринара.

Система не должна:
- Самостоятельно назначать препараты.
- Изменять дозировки.
- Компенсировать пропущенные дозы.
- Автоматически считать препарат принятым.
- Изменять медицинское расписание без явного действия.

Для подтверждения приёма препарата используй:

- Atomic transaction.
- Idempotency key.
- Database constraints.
- Audit log.
- Concurrency control.

Если два пользователя одновременно подтверждают
один приём, система сохраняет единственное выполнение
и возвращает актуальное состояние.

При завершении курса отменяй будущие активные задачи
и связанные напоминания.

# Notifications and Background Jobs

Используй BullMQ и Redis.

PostgreSQL является источником истины
для расписаний и запланированных уведомлений.

Redis используется для обработки фоновых задач.

Реализуй:

- Idempotent jobs.
- Retry with exponential backoff.
- Failed job handling.
- Job deduplication.
- Delivery logging.
- Recovery after worker restart.
- Handling expired subscriptions.

Перед отправкой уведомления проверяй актуальное состояние
задачи и расписания.

Не отправляй напоминание о выполненной,
пропущенной или отменённой задаче.

Используй Transactional Outbox для операций,
требующих надёжной передачи события
из транзакции базы данных в очередь.

Не считай успешный ответ push-провайдера
гарантией прочтения уведомления пользователем.

# File Storage

Используй S3-compatible object storage.

Файлы должны быть приватными по умолчанию.

Реализуй:
- Валидацию размера.
- Проверку фактического типа файла.
- Генерацию безопасных object keys.
- Временные signed URLs.
- Проверку прав доступа.
- Создание thumbnails.
- Очистку незавершённых загрузок.
- Удаление недоступных вложений по установленной политике.

Не храни бинарные файлы в PostgreSQL.

Не используй исходное имя файла
как единственный идентификатор объекта.

# Authentication and Security

Для PWA с frontend и API на одном origin
предпочитай серверные сессии с защищёнными cookies.

Используй:
- HttpOnly.
- Secure in production.
- SameSite.
- CSRF protection.
- Session expiration.
- Session revocation.
- Password hashing with Argon2id.
- Rate limiting.
- Strict input validation.
- Security headers.
- Explicit CORS configuration when required.

Не реализуй собственные криптографические алгоритмы.

Не передавай секреты в URL.

Не логируй пароли, cookies, токены,
медицинские документы и приватные данные.

# Observability

Реализуй:

- Structured JSON logs.
- Request ID.
- Correlation ID.
- Global exception filter.
- Health endpoint.
- Readiness endpoint.
- Error tracking.
- Worker monitoring.
- Queue metrics.

Разделяй технические логи и бизнес-аудит.

# Testing

Используй:

- Unit tests for domain logic.
- Integration tests with PostgreSQL.
- API tests.
- Contract tests.
- Background job tests.
- Authorization tests.

Обязательно покрой тестами:

- Генерацию расписаний.
- Границы месяцев.
- Часовые пояса.
- Изменение будущих событий.
- Повторное выполнение задачи.
- Конкурентное подтверждение приёма.
- Завершение курса лечения.
- Отмену напоминаний.
- Доступ к чужим данным.
- Транзакционный rollback.
- Повторный запуск worker.

Не используй исключительно mocks
для проверки поведения базы данных.

# Definition of Done

Backend-задача завершена, когда:

- Реализованы бизнес-требования.
- Проверены права доступа.
- Реализована валидация.
- Обработаны ошибки.
- Добавлены необходимые миграции.
- Обновлены OpenAPI-контракты.
- Обновлён типизированный API-клиент.
- Добавлены автоматические тесты.
- Проверена идемпотентность критических операций.
- Нет циклических зависимостей.
- Пройдены lint, typecheck, tests и build.
- Обновлена документация.