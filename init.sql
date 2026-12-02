-- Центр проката: защита от невозврата в срок и потери комплектации (эпизод 62, пример, на живом PostgreSQL не запускался).
-- Фото в базе не хранятся: только метаданные, результат шлюза и список недостающего.

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS tools (
    id          bigserial PRIMARY KEY,
    title       text NOT NULL,
    serial_no   text NOT NULL UNIQUE,
    price_rub   integer NOT NULL,
    deposit_rub integer NOT NULL
);

-- Состав кейса: что должно лежать в нём при возврате.
CREATE TABLE IF NOT EXISTS kit_templates (
    tool_id    bigint NOT NULL REFERENCES tools (id),
    item_code  text NOT NULL,
    item_title text NOT NULL,
    PRIMARY KEY (tool_id, item_code)
);

CREATE TABLE IF NOT EXISTS rentals (
    id              bigserial PRIMARY KEY,
    tool_id         bigint NOT NULL REFERENCES tools (id),
    client_chat_id  bigint NOT NULL DEFAULT 0,
    starts_at       timestamptz NOT NULL,
    ends_at         timestamptz NOT NULL CHECK (ends_at > starts_at),
    returned_at     timestamptz
);

-- Календарь броней. Ловушка 1: два клиента на один инструмент в одно время невозможны ни при каком порядке запросов.
-- Исключающее ограничение проверяется самой базой, поэтому гонка двух продлений не обходится логикой в сценарии.
-- hold = слот удержан на несколько минут до оплаты; просроченный hold ограничением не считается после сброса в expired.
CREATE TABLE IF NOT EXISTS bookings (
    id          bigserial PRIMARY KEY,
    tool_id     bigint NOT NULL REFERENCES tools (id),
    rental_id   bigint REFERENCES rentals (id),
    during      tstzrange NOT NULL,
    status      text NOT NULL CHECK (status IN ('booked', 'hold', 'expired', 'cancelled')),
    hold_until  timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CHECK (status <> 'hold' OR hold_until IS NOT NULL),
    CONSTRAINT bookings_no_overlap
        EXCLUDE USING gist (tool_id WITH =, during WITH &&) WHERE (status IN ('booked', 'hold'))
);

-- Приёмка возврата: результат шлюза резкости и света, найденное моделью и недостающее; подтверждает администратор.
CREATE TABLE IF NOT EXISTS return_checks (
    id          bigserial PRIMARY KEY,
    created_at  timestamptz NOT NULL DEFAULT now(),
    rental_id   bigint NOT NULL REFERENCES rentals (id),
    chat_id     bigint NOT NULL,
    message_id  bigint NOT NULL,
    sharp       numeric NOT NULL,
    light       numeric NOT NULL,
    found       jsonb NOT NULL DEFAULT '{}'::jsonb,
    missing     text[] NOT NULL DEFAULT '{}',
    status      text NOT NULL DEFAULT 'review' CHECK (status IN ('review', 'accepted')),
    accepted_by bigint,
    UNIQUE (chat_id, message_id)
);

-- Продление в один клик: атомарно проверяет окно и удерживает слот на p_hold_min минут до оплаты.
-- Строка аренды блокируется FOR UPDATE; просроченные удержания этого инструмента снимаются; затем INSERT,
-- и при пересечении с чужой бронью срабатывает exclusion_violation (ответ busy).
CREATE OR REPLACE FUNCTION request_extension(p_rental bigint, p_hours integer, p_hold_min integer DEFAULT 5)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
    r rentals%ROWTYPE;
    b_id bigint;
    until_ts timestamptz;
BEGIN
    SELECT * INTO r FROM rentals WHERE id = p_rental AND returned_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
    END IF;
    UPDATE bookings SET status = 'expired'
     WHERE tool_id = r.tool_id AND status = 'hold' AND hold_until < now();
    until_ts := now() + make_interval(mins => p_hold_min);
    BEGIN
        INSERT INTO bookings (tool_id, rental_id, during, status, hold_until)
        VALUES (r.tool_id, r.id, tstzrange(r.ends_at, r.ends_at + make_interval(hours => p_hours), '[)'), 'hold', until_ts)
        RETURNING id INTO b_id;
    EXCEPTION WHEN exclusion_violation THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'busy');
    END;
    RETURN jsonb_build_object('ok', true, 'booking_id', b_id, 'hold_until', until_ts, 'hours', p_hours);
END;
$$;

-- После оплаты: удержание становится бронью и срок аренды сдвигается. Просроченное удержание не подтверждается.
CREATE OR REPLACE FUNCTION confirm_extension(p_booking bigint)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
    bk bookings%ROWTYPE;
BEGIN
    SELECT * INTO bk FROM bookings WHERE id = p_booking FOR UPDATE;
    IF NOT FOUND OR bk.status <> 'hold' OR bk.hold_until < now() THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'hold_expired');
    END IF;
    UPDATE bookings SET status = 'booked', hold_until = NULL WHERE id = p_booking;
    UPDATE rentals SET ends_at = upper(bk.during) WHERE id = bk.rental_id;
    RETURN jsonb_build_object('ok', true);
END;
$$;

-- Выдуманные примеры (не реальные клиенты и техника). Подставьте свой парк и составы кейсов.
INSERT INTO tools (title, serial_no, price_rub, deposit_rub) VALUES
  ('Перфоратор (пример)', 'SN-A1-41', 150000, 10000),
  ('Кинокамера (пример)', 'SN-K7-88', 150000, 10000)
ON CONFLICT (serial_no) DO NOTHING;

INSERT INTO kit_templates (tool_id, item_code, item_title)
SELECT t.id, k.code, k.title FROM tools t
JOIN (VALUES
  ('SN-A1-41', 'hammer_drill',   'Перфоратор'),
  ('SN-A1-41', 'spare_battery',  'Запасной аккумулятор'),
  ('SN-A1-41', 'charger',        'Зарядка'),
  ('SN-A1-41', 'bits',           'Насадки'),
  ('SN-K7-88', 'camera_body',    'Корпус камеры'),
  ('SN-K7-88', 'spare_battery',  'Запасной аккумулятор'),
  ('SN-K7-88', 'charger',        'Зарядка')
) AS k(sn, code, title) ON k.sn = t.serial_no
ON CONFLICT DO NOTHING;

-- Проверка замка на тестовой базе (два окна в двух сеансах): второй INSERT с пересекающимся during
-- завершится ошибкой 23P01 (exclusion_violation), а request_extension вернёт {"ok": false, "reason": "busy"}.
