# Сказочная Лагуна — бронирование

Node.js + Express + SQLite, фронтенд на чистом HTML/CSS/JS.

## Запуск

```bash
npm install
npm run seed     # создаёт БД и тестовые данные
npm start        # http://localhost:3000
```

Тестовые аккаунты после `npm run seed`:

- админ: `admin@lagoon.ru` / `ADMIN_PASSWORD`
- пользователь: `user@lagoon.ru` / `DEMO_PASSWORD`

## Структура

```
src/db.js       схема БД
src/seed.js     тестовые данные
src/server.js   REST API, сессии, роли
public/         страницы, стили, клиентский JS
```

## Как работает защита от овербукинга

Создание брони выполняется в одной SQL-транзакции: считаются занятые места слота,
проверяется `занято + новое <= capacity`, цена пересчитывается на сервере
по таблице `ticket_types`, и только потом пишется бронь.

