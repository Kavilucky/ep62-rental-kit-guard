/**
 * Локальные проверки логики эп. 62 (без Docker, n8n, PostgreSQL, Ollama и Telegram).
 * Запуск: node validate_logic.mjs
 *
 * Функции ниже самодостаточные: сборщик сценария вставляет их текст в узлы Code n8n,
 * поэтому код в тестах и код в сценарии совпадают. Замок слота в базе делает PostgreSQL
 * (EXCLUDE USING gist в init.sql); здесь его зеркало на массиве, чтобы проверить сам алгоритм.
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

/** Команда продления: «/extend НОМЕР_АРЕНДЫ ЧАСЫ». Часы 1..72. */
export function parseExtend(text) {
  const m = /^\/extend(?:@\w+)?\s+(\d{1,9})\s+(\d{1,2})\s*$/i.exec(String(text || '').trim());
  if (!m) return null;
  const hours = Number(m[2]);
  if (hours < 1 || hours > 72) return null;
  return { rentalId: Number(m[1]), hours };
}

/** Подпись к фото возврата: «R1001» или «R-1001» (номер аренды). */
export function parseReturnCaption(text) {
  const m = /^R-?(\d{1,9})$/i.exec(String(text || '').trim());
  return m ? { rentalId: Number(m[1]) } : null;
}

/**
 * Ловушка 1 (зеркало SQL). Интервалы полуоткрытые [start, end). Занимают слот брони со статусом booked
 * и hold, у которых hold_until ещё не истёк. Просроченное удержание слот не занимает.
 */
export function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}
export function slotBusy(bookings, toolId, start, end, nowMs, ignoreId = null) {
  return bookings.some((b) => {
    if (b.toolId !== toolId || b.id === ignoreId) return false;
    const live = b.status === 'booked' || (b.status === 'hold' && b.holdUntil > nowMs);
    return live && overlaps(start, end, b.start, b.end);
  });
}
/** Удержание слота на holdMin минут до оплаты: либо создаётся hold, либо отказ «занято». */
export function holdSlot(bookings, req, nowMs, holdMin = 5) {
  if (slotBusy(bookings, req.toolId, req.start, req.end, nowMs)) return { ok: false, reason: 'busy' };
  const id = bookings.reduce((m, b) => Math.max(m, b.id), 0) + 1;
  bookings.push({ id, toolId: req.toolId, start: req.start, end: req.end, status: 'hold', holdUntil: nowMs + holdMin * 60000 });
  return { ok: true, bookingId: id, holdUntil: nowMs + holdMin * 60000 };
}

/**
 * Ловушка 2, шаг A: шлюз резкости и света ДО модели. m = { sharp, light } из сервиса gate
 * (sharp: дисперсия лапласиана, light: средняя яркость 0..255). Пороги из окружения.
 */
export function gateVerdict(m, thr = { sharpMin: 60, lightMin: 60, lightMax: 215 }) {
  const sharp = Number(m && m.sharp);
  const light = Number(m && m.light);
  if (!Number.isFinite(sharp) || !Number.isFinite(light)) {
    return { ok: false, code: 'error', ask: 'Не удалось измерить снимок. Отправьте фото ещё раз.' };
  }
  if (sharp < thr.sharpMin) return { ok: false, code: 'blur', ask: 'Снимок смазан. Снимите кейс ещё раз, держите телефон ровно.' };
  if (light < thr.lightMin) return { ok: false, code: 'dark', ask: 'Снимок слишком тёмный. Включите свет и снимите кейс ещё раз.' };
  if (light > thr.lightMax) return { ok: false, code: 'bright', ask: 'Снимок пересвечен. Уберите блик и снимите кейс ещё раз.' };
  return { ok: true, code: 'pass', ask: null };
}

/** Нормализация кода позиции комплекта. */
export function normCode(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9_]/g, '');
}

/**
 * Ловушка 2, шаг B: сверка того, что модель увидела в открытом кейсе, со списком комплектности.
 * found: объект { код: true|false } от Ollama; required: коды позиций из PostgreSQL.
 * Позиция, которую модель не назвала, считается недостающей (осторожная сторона).
 */
export function compareKit(found, required) {
  const f = {};
  Object.keys(found || {}).forEach((k) => { f[normCode(k)] = found[k] === true || found[k] === 'true'; });
  const missing = required.filter((code) => f[normCode(code)] !== true);
  return { ok: missing.length === 0, missing, seen: required.filter((c) => f[normCode(c)] === true) };
}

/** Кнопку «Подтвердить приёмку» нажимает только администратор. */
export function isAdmin(fromId, adminId) {
  return String(fromId) !== '' && String(fromId) !== '0' && String(fromId) === String(adminId);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const MIN = 60000;
  const NOW = Date.parse('2026-12-02T12:00:00Z');
  const at = (h) => NOW + h * 3600000;
  let n = 0;
  const ok = (name, fn) => { fn(); n += 1; console.log('OK', n, name); };

  ok('команда продления разобрана', () => {
    assert.deepEqual(parseExtend('/extend 1001 12'), { rentalId: 1001, hours: 12 });
    assert.deepEqual(parseExtend('/extend@rent_bot 7 3'), { rentalId: 7, hours: 3 });
  });
  ok('плохая команда продления отклонена', () => {
    assert.equal(parseExtend('/extend 1001'), null);
    assert.equal(parseExtend('/extend 1001 0'), null);
    assert.equal(parseExtend('/extend 1001 99'), null);
    assert.equal(parseExtend('продли'), null);
  });
  ok('подпись возврата разобрана', () => {
    assert.deepEqual(parseReturnCaption('r1001'), { rentalId: 1001 });
    assert.deepEqual(parseReturnCaption('R-42'), { rentalId: 42 });
    assert.equal(parseReturnCaption('кейс 5'), null);
  });
  ok('интервалы: стык не пересечение, наложение да', () => {
    assert.equal(overlaps(0, 10, 10, 20), false);
    assert.equal(overlaps(0, 10, 9, 20), true);
  });
  ok('гонка: продление берёт слот, второй клиент получает отказ', () => {
    const books = [{ id: 1, toolId: 7, start: at(-24), end: at(6), status: 'booked' }];
    const a = holdSlot(books, { toolId: 7, start: at(6), end: at(18) }, NOW);
    assert.equal(a.ok, true);
    const b = holdSlot(books, { toolId: 7, start: at(16), end: at(24) }, NOW + 1000);
    assert.equal(b.ok, false);
    assert.equal(b.reason, 'busy');
  });
  ok('другой инструмент и свободное окно не мешают', () => {
    const books = [{ id: 1, toolId: 7, start: at(6), end: at(18), status: 'hold', holdUntil: NOW + 5 * MIN }];
    assert.equal(holdSlot(books, { toolId: 8, start: at(6), end: at(18) }, NOW).ok, true);
    assert.equal(holdSlot(books, { toolId: 7, start: at(18), end: at(30) }, NOW).ok, true);
  });
  ok('удержание держит ровно 5 минут: 4:59 занято, 5:01 свободно', () => {
    const books = [];
    holdSlot(books, { toolId: 7, start: at(6), end: at(18) }, NOW, 5);
    assert.equal(slotBusy(books, 7, at(6), at(18), NOW + 5 * MIN - 1000), true);
    assert.equal(slotBusy(books, 7, at(6), at(18), NOW + 5 * MIN + 1000), false);
  });
  ok('подтверждённая бронь слот не отпускает', () => {
    const books = [{ id: 1, toolId: 7, start: at(6), end: at(18), status: 'booked' }];
    assert.equal(slotBusy(books, 7, at(8), at(10), NOW + 99 * 3600000), true);
  });
  ok('шлюз: чёткий светлый кадр проходит', () => {
    assert.equal(gateVerdict({ sharp: 240, light: 130 }).ok, true);
  });
  ok('шлюз: смазанный кадр отклонён до модели', () => {
    const r = gateVerdict({ sharp: 12, light: 130 });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'blur');
  });
  ok('шлюз: тёмный и пересвеченный кадры отклонены', () => {
    assert.equal(gateVerdict({ sharp: 240, light: 25 }).code, 'dark');
    assert.equal(gateVerdict({ sharp: 240, light: 240 }).code, 'bright');
  });
  ok('шлюз: граница порога проходит, ниже нет', () => {
    assert.equal(gateVerdict({ sharp: 60, light: 60 }).ok, true);
    assert.equal(gateVerdict({ sharp: 59.9, light: 130 }).ok, false);
  });
  ok('шлюз: нет измерения — ошибка, не пропуск', () => {
    assert.equal(gateVerdict({}).code, 'error');
    assert.equal(gateVerdict(null).ok, false);
  });
  ok('комплект: недостающее подсвечено', () => {
    const r = compareKit({ hammer_drill: true, spare_battery: false, charger: false, bits: true }, ['hammer_drill', 'spare_battery', 'charger', 'bits']);
    assert.equal(r.ok, false);
    assert.deepEqual(r.missing, ['spare_battery', 'charger']);
  });
  ok('комплект: всё на месте', () => {
    assert.equal(compareKit({ hammer_drill: true, spare_battery: true }, ['hammer_drill', 'spare_battery']).ok, true);
  });
  ok('комплект: позиция без ответа модели считается недостающей', () => {
    assert.deepEqual(compareKit({ hammer_drill: true }, ['hammer_drill', 'bits']).missing, ['bits']);
    assert.deepEqual(compareKit(null, ['bits']).missing, ['bits']);
  });
  ok('комплект: регистр и строки true от модели', () => {
    assert.equal(compareKit({ Hammer_Drill: 'true' }, ['hammer_drill']).ok, true);
  });
  ok('подтверждение приёмки только от администратора', () => {
    assert.equal(isAdmin(555, '555'), true);
    assert.equal(isAdmin(556, '555'), false);
    assert.equal(isAdmin(0, '0'), false);
  });

  console.log(`\n${n}/${n} checks passed`);
}
