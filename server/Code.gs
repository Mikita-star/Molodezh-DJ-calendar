/**
 * Хранилище для «Молодежь DJ календарь».
 * Диджеи присылают сюда своё свободное время, администраторы получают сводку
 * и публикуют расписание, которое видят все диджеи.
 * Всё хранится в Google Таблице, к которой привязан этот скрипт.
 *
 * Свойства скрипта (Настройки проекта → Свойства скрипта):
 *   BOT_TOKEN — токен бота из @BotFather (нужен, чтобы проверять, что запрос пришёл из Telegram)
 *   ADMIN_IDS — Telegram ID администраторов через запятую, например: 123456789, 987654321
 */

const DJ_SHEET = 'Диджеи';
const SLOTS_SHEET = 'Свободное время';
const SCHEDULE_SHEET = 'Расписание';
const WEEKENDS_SHEET = 'Выходные';
const BLOCKED_SHEET = 'Закрытые дни';
const REMOVED_SHEET = 'Удалённые';
const DAY_SLOTS_SHEET = 'Слоты дней';
const CLEARS_SHEET = 'Очищенные дни';
const SLOT_RE = /^\d{2}:\d{2}–\d{2}:\d{2}$/;
const MAX_AGE_SEC = 7 * 24 * 3600; // подпись Telegram действительна неделю
const ALL_SLOTS = ['21:00–00:00', '00:00–03:00', '03:00–06:00',
  '20:00–22:00', '22:00–00:00', '00:00–02:00', '02:00–04:00', '04:00–06:00', '06:00–09:00'];
const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const BUSY_LABEL = 'занят весь день';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Проверка, что скрипт опубликован: откройте ссылку в браузере
function doGet() {
  return ContentService.createTextOutput('Хранилище «Молодежь DJ календарь» работает');
}

function doPost(e) {
  let res;
  try {
    const req = JSON.parse(e.postData.contents);
    const user = verifyInitData(req.initData);
    res = user ? handle(req, user) : { ok: false, error: 'auth' };
    if (res.ok) { // дни, которые админ сделал выходными или закрыл для отметок, — всем
      res.weekends = readWeekends();
      res.blocked = readBlocked();
      res.daySlots = readDaySlots();
      res.clears = readClears();
    }
  } catch (err) {
    res = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(res)).setMimeType(ContentService.MimeType.JSON);
}

function handle(req, user) {
  const admin = isAdmin(user.id);
  const id = String(user.id);
  // Удалённый админом диджей: заблокированному — отказ во всём,
  // остальным — команда стереть старые отметки (wipe), пока приложение не подтвердит
  const gone = admin ? null : findRemoved(id);
  if (gone && gone.blocked) return { ok: false, error: 'blocked' };
  if (gone && req.action === 'save' && String(req.wipeAck) === gone.stamp) {
    unremove(id);return {ok:true,admin};
  } else if (gone) {
    if (req.action === 'save') return { ok: true, admin, wipe: gone.stamp };
    const res = handle2(req, user, admin);
    if (res.ok) res.wipe = gone.stamp;
    return res;
  }
  return handle2(req, user, admin);
}

function handle2(req, user, admin) {
  if (req.action === 'hello') {
    ensureDj(user, req.nick);
    return withNick({ ok: true, admin }, user);
  }
  if(req.action==='save')return {ok:false,error:'update_required'};
  if(req.action==='sync11'||req.action==='history11')return protectedRequest_(req,user,admin);
  if (req.action === 'admin') {
    if (!admin) return { ok: false, error: 'forbidden' };
    return { ok: true, admin, djs: readDjs(), removed: readRemoved() };
  }
  if (req.action === 'rename') {
    if (!admin) return { ok: false, error: 'forbidden' };
    renameDj(req.id, req.nick);
    return { ok: true, admin, djs: readDjs(), removed: readRemoved() };
  }
  if (req.action === 'remove') {
    if (!admin) return { ok: false, error: 'forbidden' };
    if (isAdmin(req.id)) return { ok: false, error: 'admin' };
    removeDj(req.id, !!req.block);
    return { ok: true, admin, djs: readDjs(), removed: readRemoved() };
  }
  if (req.action === 'dayslots') {
    if (!admin) return { ok: false, error: 'forbidden' };
    setDaySlots(req.date, req.slots);
    return { ok: true, admin, djs: readDjs(), removed: readRemoved() };
  }
  if (req.action === 'clearday') {
    if (!admin) return { ok: false, error: 'forbidden' };
    clearDay(req.date,String(user.id));
    return { ok: true, admin, djs: readDjs(), removed: readRemoved() };
  }
  if (req.action === 'unblock') {
    if (!admin) return { ok: false, error: 'forbidden' };
    unblockDj(req.id);
    return { ok: true, admin, djs: readDjs(), removed: readRemoved() };
  }
  if (req.action === 'schedule') return { ok: true, admin, schedule: readSchedule() };
  if (req.action === 'publish') {
    if (!admin) return { ok: false, error: 'forbidden' };
    publishSchedule(req.dates, req.entries);
    return { ok: true, admin, schedule: readSchedule() };
  }
  if (req.action === 'weekend') {
    if (!admin) return { ok: false, error: 'forbidden' };
    setWeekend(req.date, !!req.on);
    return { ok: true, admin };
  }
  if (req.action === 'block') {
    if (!admin) return { ok: false, error: 'forbidden' };
    setBlocked(req.date, !!req.on);
    return { ok: true, admin };
  }
  return { ok: false, error: 'unknown action' };
}

// ---------- Проверка подписи Telegram ----------
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function verifyInitData(initData) {
  if (!initData) return null;
  const token = PropertiesService.getScriptProperties().getProperty('BOT_TOKEN');
  if (!token) throw new Error('В свойствах скрипта не задан BOT_TOKEN');
  const params = {};
  String(initData).split('&').forEach(part => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const decode = s => decodeURIComponent(s.replace(/\+/g, ' '));
    params[decode(part.slice(0, i))] = decode(part.slice(i + 1));
  });
  const hash = params.hash;
  delete params.hash;
  const check = Object.keys(params).sort().map(k => k + '=' + params[k]).join('\n');
  const bytes = s => Utilities.newBlob(s).getBytes();
  const secret = Utilities.computeHmacSha256Signature(bytes(token), bytes('WebAppData'));
  const sign = Utilities.computeHmacSha256Signature(bytes(check), secret);
  if (!hash || toHex(sign) !== hash) return null;
  if (Date.now() / 1000 - Number(params.auth_date) > MAX_AGE_SEC) return null;
  return JSON.parse(params.user);
}

function toHex(bytes) {
  return bytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function isAdmin(id) {
  const ids = (PropertiesService.getScriptProperties().getProperty('ADMIN_IDS') || '')
    .split(/[\s,;]+/).filter(Boolean);
  return ids.indexOf(String(id)) >= 0;
}

// ---------- Таблица ----------
function sheet(name, headers) {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  let sh = book.getSheetByName(name);
  if (!sh) {
    sh = book.insertSheet(name);
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  }
  return sh;
}

const djSheet = () => sheet(DJ_SHEET, ['Telegram ID', 'Ник', 'Имя в Telegram', 'Username', 'Обновлено', 'Данные']);
const slotsSheet = () => sheet(SLOTS_SHEET, ['Дата', 'День', 'Слот', 'Ник', 'Telegram ID']);
const scheduleSheet = () => sheet(SCHEDULE_SHEET, ['Дата', 'День', 'Время', 'Ник', 'Telegram ID']);
const weekdayOf = ds => WEEKDAYS[new Date(ds + 'T12:00:00').getDay()];

// Переписывает строки листа ниже заголовка; всё храним как текст, чтобы таблица не переделывала даты
function writeRows(sh, rows, width) {
  if(sh.getName()===SLOTS_SHEET)return putSummary_(sh,rows);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, width).clearContent();
  if (rows.length) {
    const range = sh.getRange(2, 1, rows.length, width);
    range.setNumberFormat('@');
    range.setValues(rows);
  }
}

// Оставляем только правильные даты и известные слоты
function cleanSets(sets) {
  const res = {};
  Object.keys(sets || {}).slice(0, 1000).forEach(ds => {
    if (!DATE_RE.test(ds) || !Array.isArray(sets[ds])) return;
    const own = readDaySlots()[ds] || [];
    const slots = sets[ds].filter(s => ALL_SLOTS.indexOf(s) >= 0 || own.indexOf(s) >= 0);
    if (slots.length) res[ds] = slots;
  });
  return res;
}

// Даты «занят весь день»; день не может быть одновременно свободным и занятым
function cleanBusy(busy, sets) {
  return (Array.isArray(busy) ? busy : []).slice(0, 1000)
    .filter((ds, i, all) => DATE_RE.test(ds) && !sets[ds] && all.indexOf(ds) === i).sort();
}


function readDjs() {
  const dj = djSheet();
  if (dj.getLastRow() < 2) return [];
  const res = [];
  dj.getRange(2, 1, dj.getLastRow() - 1, 6).getValues().forEach(r => {
    if (!r[0]) return;
    let sets = {}, busy = {};
    try {
      const data = JSON.parse(r[5] || '{}');
      // старый формат — только слоты, новый — { sets, busy }
      sets = cleanSets(data.sets || (data.busy ? {} : data));
      cleanBusy(data.busy, sets).forEach(ds => busy[ds] = true);
    } catch (e) {} // строку поправили руками — не ломаем всю сводку
    res.push({
      id: String(r[0]),
      nick: String(r[1]),
      tgName: String(r[2]),
      username: String(r[3]),
      updated: r[4] instanceof Date ? r[4].getTime() : 0,
      admin: isAdmin(r[0]),
      sets,
      busy,
    });
  });
  return res;
}

// ---------- Расписание ----------
// Ночь до полудня относится к вечеру: 00:00 идёт после 22:00
function timeKey(t) {
  const m = String(t).match(/(\d{1,2}):(\d{2})/);
  if (!m) return 99999;
  const h = Number(m[1]);
  return (h < 12 ? h + 24 : h) * 60 + Number(m[2]);
}

// Публикация заменяет только те даты, что есть в тексте админа; дата без сетов — очищается
function publishSchedule(dates, entries) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const touched = {};
    (Array.isArray(dates) ? dates : []).slice(0, 400).forEach(ds => { if (DATE_RE.test(ds)) touched[ds] = true; });
    const fresh = (Array.isArray(entries) ? entries : []).slice(0, 3000)
      .filter(e => e && DATE_RE.test(e.date) && String(e.time || '').trim() && String(e.nick || '').trim())
      .map(e => {
        touched[e.date] = true;
        const id = /^\d+$/.test(String(e.id || '')) ? String(e.id) : '';
        return [e.date, weekdayOf(e.date), String(e.time).trim().slice(0, 20), String(e.nick).trim().slice(0, 40), id];
      });
    const sh = scheduleSheet();
    const old = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 5).getDisplayValues() : [];
    const rows = old.filter(r => r[0] && !touched[r[0]]).concat(fresh);
    rows.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : timeKey(a[2]) - timeKey(b[2]));
    writeRows(sh, rows, 5);
  } finally {
    lock.releaseLock();
  }
}

function readSchedule() {
  const sh = scheduleSheet();
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 5).getDisplayValues()
    .filter(r => DATE_RE.test(r[0]) && r[2] && r[3])
    .map(r => ({ date: r[0], time: r[2], nick: r[3], id: r[4] }));
}

// ---------- Дни, отмеченные админом: выходные (праздники) и закрытые для отметок ----------
// В дополнительные выходные у всех диджеев слоты как в пятницу и субботу,
// в закрытые дни диджеи не могут менять своё свободное время
const weekendsSheet = () => sheet(WEEKENDS_SHEET, ['Дата', 'День']);
const blockedSheet = () => sheet(BLOCKED_SHEET, ['Дата', 'День']);

function readDates(sh) {
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 1).getDisplayValues()
    .map(r => r[0]).filter(ds => DATE_RE.test(ds));
}

function setDate(sh, ds, on) {
  if (!DATE_RE.test(String(ds))) throw new Error('bad date');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const dates = readDates(sh).filter(d => d !== ds);
    if (on) dates.push(ds);
    dates.sort();
    writeRows(sh, dates.map(d => [d, weekdayOf(d)]), 2);
  } finally {
    lock.releaseLock();
  }
}

const readWeekends = () => readDates(weekendsSheet());
const setWeekend = (ds, on) => setDate(weekendsSheet(), ds, on);
const readBlocked = () => readDates(blockedSheet());
const setBlocked = (ds, on) => setDate(blockedSheet(), ds, on);

// ---------- Управление диджеями (только админ) ----------
// Текущий ник диджея и когда его менял админ — приложение диджея подхватывает его
function withNick(res, user) {
  const dj = djSheet();
  if (dj.getLastRow() < 2) return res;
  const row = dj.getRange(2, 1, dj.getLastRow() - 1, 6).getValues().find(r => String(r[0]) === String(user.id));
  if (!row) return res;
  let nickAt = 0;
  try { nickAt = Number(JSON.parse(row[5] || '{}').nickAt) || 0; } catch (e) {}
  res.nick = String(row[1]);
  res.nickAt = nickAt;
  // Своё свободное время из таблицы (только чтение): если на телефоне данные пропали,
  // приложение диджея восстановит их отсюда
  try {
    const data = JSON.parse(row[5] || '{}');
    const sets = cleanSets(data.sets || (data.busy ? {} : data));
    res.mine = { sets, busy: cleanBusy(data.busy, sets) };
  } catch (e) {}
  return res;
}

function djRowIndex(dj, id) {
  if (dj.getLastRow() < 2) return -1;
  const ids = dj.getRange(1, 1, dj.getLastRow(), 1).getValues().map(r => String(r[0]));
  return ids.indexOf(String(id));
}

// Новый ник — в листе «Диджеи», в «Свободном времени» и в опубликованном расписании
function renameDj(id, nick) {
  id = String(id || '');
  nick = String(nick || '').trim().slice(0, 40);
  if (!nick) throw new Error('empty nick');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const dj = djSheet();
    const at = djRowIndex(dj, id);
    if (at < 1) throw new Error('not found');
    let data = {};
    try { data = JSON.parse(dj.getRange(at + 1, 6).getValue() || '{}'); } catch (e) {}
    data.nickAt = Date.now();
    dj.getRange(at + 1, 2).setValue(nick);
    dj.getRange(at + 1, 6).setValue(JSON.stringify(data));
    [[slotsSheet(), 5, 4], [scheduleSheet(), 5, 4]].forEach(([sh, width, nickCol]) => {
      if (sh.getLastRow() < 2) return;
      const rows = sh.getRange(2, 1, sh.getLastRow() - 1, width).getDisplayValues();
      let changed = false;
      rows.forEach(r => { if (r[width - 1] === id && r[nickCol - 1] !== nick) { r[nickCol - 1] = nick; changed = true; } });
      if (changed) writeRows(sh, rows, width);
    });
  } finally {
    lock.releaseLock();
  }
}

// Каждый, кто открыл календарь, есть в листе «Диджеи» — даже без отметок
function ensureDj(user, nick) {
  const id = String(user.id);
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const dj = djSheet();
    if (djRowIndex(dj, id) > 0) return;
    const tgName = [user.first_name, user.last_name].filter(Boolean).join(' ');
    const name = String(nick || '').trim().slice(0, 40) || tgName || id;
    dj.appendRow([id, name, tgName, user.username ? '@' + user.username : '', new Date(), JSON.stringify({ sets: {}, busy: [], nickAt: 0 })]);
  } finally {
    lock.releaseLock();
  }
}

const removedSheet = () => sheet(REMOVED_SHEET, ['Telegram ID', 'Ник', 'Удалён', 'Доступ закрыт', 'Имя в Telegram', 'Username']);

function readRemoved() {
  const sh = removedSheet();
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 6).getDisplayValues()
    .filter(r => r[0])
    .map(r => ({ id: r[0], nick: r[1], stamp: r[2], blocked: r[3] === 'да', tgName: r[4], username: r[5] }));
}

const findRemoved = id => readRemoved().find(r => r.id === String(id)) || null;

function writeRemoved(list) {
  writeRows(removedSheet(), list.map(r => [r.id, r.nick, r.stamp, r.blocked ? 'да' : '', r.tgName || '', r.username || '']), 6);
}

// Удаляет диджея и его свободное время; опубликованное расписание не трогаем
function removeDj(id, block) {
  id = String(id || '');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const dj = djSheet();
    const at = djRowIndex(dj, id);
    let nick = id, tgName = '', username = '';
    if (at > 0) {
      const row = dj.getRange(at + 1, 1, 1, 4).getValues()[0];
      nick = String(row[1]) || id;
      tgName = String(row[2]);
      username = String(row[3]);
      dj.deleteRow(at + 1);
    }
    const sl = slotsSheet();
    if (sl.getLastRow() > 1) writeRows(sl, sl.getRange(2, 1, sl.getLastRow() - 1, 5).getDisplayValues().filter(r => r[0] && r[4] !== id), 5);
    const list = readRemoved().filter(r => r.id !== id);
    list.push({ id, nick, stamp: String(Date.now()), blocked: block, tgName, username });
    writeRemoved(list);
  } finally {
    lock.releaseLock();
  }
}

// Разблокированный диджей сразу возвращается в список без отметок,
// а при следующем входе его старые отметки сотрутся и в календаре
function unblockDj(id) {
  id = String(id || '');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const list = readRemoved();
    const r = list.find(x => x.id === id);
    if (!r) return;
    r.blocked = false;
    writeRemoved(list);
    const dj = djSheet();
    if (djRowIndex(dj, id) < 1) dj.appendRow([id, r.nick || id, r.tgName || '', r.username || '', new Date(), JSON.stringify({ sets: {}, busy: [], nickAt: 0 })]);
  } finally {
    lock.releaseLock();
  }
}

// Приложение диджея стёрло старые отметки — дальше он обычный диджей
function unremove(id) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    writeRemoved(readRemoved().filter(r => r.id !== String(id)));
  } finally {
    lock.releaseLock();
  }
}

// ---------- Свои слоты дня и очистка дня (только админ) ----------
// Лист «Слоты дней»: дата и её слоты через запятую — вместо стандартных будних или выходных
const daySlotsSheet = () => sheet(DAY_SLOTS_SHEET, ['Дата', 'День', 'Слоты']);
let daySlotsCache = null;

function readDaySlots() {
  if (daySlotsCache) return daySlotsCache;
  const sh = daySlotsSheet(), res = {};
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 3).getDisplayValues().forEach(r => {
    const slots = String(r[2]).split(',').map(x => x.trim()).filter(x => SLOT_RE.test(x));
    if (DATE_RE.test(r[0]) && slots.length) res[r[0]] = slots;
  });
  return daySlotsCache = res;
}

// slots — массив «ЧЧ:ММ–ЧЧ:ММ»; пустой или null — вернуть стандартные слоты
function setDaySlots(ds, slots) {
  if (!DATE_RE.test(String(ds))) throw new Error('bad date');
  const list = (Array.isArray(slots) ? slots : []).map(x => String(x).trim()).filter(x => SLOT_RE.test(x))
    .filter((x, i, all) => all.indexOf(x) === i).slice(0, 24).sort((a, b) => timeKey(a) - timeKey(b));
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const map = Object.assign({}, readDaySlots());
    if (list.length) map[ds] = list; else delete map[ds];
    writeRows(daySlotsSheet(), Object.keys(map).sort().map(d => [d, weekdayOf(d), map[d].join(', ')]), 3);
    daySlotsCache = null;
  } finally {
    lock.releaseLock();
  }
}

// Лист «Очищенные дни»: когда админ стёр отметки всех диджеев на дату
const clearsSheet = () => sheet(CLEARS_SHEET, ['Дата', 'День', 'Очищено']);

function readClears() {
  const sh = clearsSheet(), res = {};
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 3).getDisplayValues().forEach(r => {
    if (DATE_RE.test(r[0]) && Number(r[2])) res[r[0]] = Number(r[2]);
  });
  return res;
}

// Стирает свободное время всех диджеев на дату — в таблице сразу, у диджеев при следующем открытии
function clearDay(ds,actor) {
  if (!DATE_RE.test(String(ds))) throw new Error('bad date');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const dj = djSheet();
    if (dj.getLastRow() > 1) {
      const range = dj.getRange(2, 6, dj.getLastRow() - 1, 1);
      const ids=dj.getRange(2,1,dj.getLastRow()-1,1).getValues();
      const log=archive_().getSheetByName('История'), first=log.getLastRow()+1, entries=[];
      const vals = range.getValues().map((r,index) => {
        try {
          const d = JSON.parse(r[0] || '{}');
          if (d.sets && d.sets[ds]) { entries.push([new Date().toISOString(),String(ids[index][0]),actor,ds,JSON.stringify(d.sets[ds]),'[]',String(Date.now()),'Подготовка']);delete d.sets[ds];return [JSON.stringify(d)]; }
        } catch (e) {}
        return [r[0]];
      });
      append_(log,entries);SpreadsheetApp.flush();
      range.setValues(vals);SpreadsheetApp.flush();
      if(entries.length)log.getRange(first,8,entries.length,1).setValues(entries.map(()=>['Очистка']));
    }
    const sl = slotsSheet();
    if (sl.getLastRow() > 1) writeRows(sl, sl.getRange(2, 1, sl.getLastRow() - 1, 5).getDisplayValues()
      .filter(r => r[0] && !(r[0] === ds && r[2] !== BUSY_LABEL)), 5);
    const map = readClears();
    map[ds] = Date.now();
    writeRows(clearsSheet(), Object.keys(map).sort().map(d => [d, weekdayOf(d), String(map[d])]), 3);
  } finally {
    lock.releaseLock();
  }
}

// Private history book. Run setup once as the owner, never from doPost.
function setupHistory() {
  const prop=PropertiesService.getScriptProperties(), main=SpreadsheetApp.getActiveSpreadsheet();
  if(!prop.getProperty('HISTORY_BOOK')){
    const book=SpreadsheetApp.create('DJ • Восстановление • '+main.getName());
    book.getSheets()[0].setName('История').appendRow(['Время','Диджей','Автор','Дата','До','После','Версия','Действие']);
    book.insertSheet('Копии').appendRow(['День','Диджей','Данные']);
    prop.setProperty('HISTORY_BOOK',book.getId());
  }
  dailySnapshot();
  if(!ScriptApp.getProjectTriggers().some(t=>t.getHandlerFunction()==='dailySnapshot'))
    ScriptApp.newTrigger('dailySnapshot').timeBased().everyDays(1).atHour(5).inTimezone('Europe/Moscow').create();
}
function archive_(){
  const id=PropertiesService.getScriptProperties().getProperty('HISTORY_BOOK');
  if(!id||id===SpreadsheetApp.getActiveSpreadsheet().getId())throw Error('archive');
  return SpreadsheetApp.openById(id);
}
function append_(sh,rows){
  if(!rows.length)return;
  const last=sh.getLastRow(),extra=last+rows.length-sh.getMaxRows();
  if(extra>0)sh.insertRowsAfter(sh.getMaxRows(),extra);
  sh.getRange(last+1,1,rows.length,rows[0].length).setNumberFormat('@').setValues(rows);
}
function dailySnapshot(){
  const lock=LockService.getScriptLock();lock.waitLock(30000);
  try{
    const sh=archive_().getSheetByName('Копии'),day=Utilities.formatDate(new Date(),'Europe/Moscow','yyyy-MM-dd');
    const profiles=djSheet().getDataRange().getValues().slice(1).filter(r=>r[0]);
    const old=sh.getDataRange().getDisplayValues().slice(1);
    const rows=profiles.filter(r=>!old.some(x=>x[0]===day&&x[1]===String(r[0]))).map(r=>[day,String(r[0]),JSON.stringify(decode_(r[5]).sets)]);
    append_(sh,rows);SpreadsheetApp.flush();
    const cutoff=Utilities.formatDate(new Date(Date.now()-29*86400000),'Europe/Moscow','yyyy-MM-dd');
    let n=0;while(n<old.length&&DATE_RE.test(old[n][0])&&old[n][0]<cutoff)n++;
    // Keep older backups intact until the owner explicitly approves rotation.
  }finally{lock.releaseLock()}
}
function decode_(raw){
  const x=JSON.parse(raw);
  if(!x||typeof x!=='object'||Array.isArray(x))throw Error('invalid profile');
  if(!x.sets&&Object.keys(x).some(k=>!DATE_RE.test(k)))throw Error('legacy profile');
  const data=x.sets?x:{sets:x};
  if(typeof data.sets!=='object'||Array.isArray(data.sets))throw Error('invalid sets');
  data.rev=data.rev||{};return data;
}
function equal_(a,b){return JSON.stringify([...a].sort())===JSON.stringify([...b].sort())}
function changes_(data,edits,clears,blocked,custom,stamp){
  if(!Array.isArray(edits)||edits.length>1000)throw Error('edits');
  const next=JSON.parse(JSON.stringify(data)),changed=[],conflicts=[],seen=new Set();
  for(const e of edits){
    const d=e.date;
    if(!DATE_RE.test(d)||seen.has(d)||!Array.isArray(e.value)||!Array.isArray(e.before))throw Error('date');
    seen.add(d);
    const old=data.sets[d]||[],rev=data.rev[d]||0;
    if(equal_(old,e.value))continue;
    if(blocked.includes(d)||rev!==e.rev||!equal_(old,e.before)||(clears[d]||0)!==e.clear||
       e.value.some(v=>!(custom[d]||ALL_SLOTS).includes(v))||new Set(e.value).size!==e.value.length){
      conflicts.push(d);continue;
    }
    if(e.value.length)next.sets[d]=e.value;else delete next.sets[d];
    next.rev[d]=stamp;
    changed.push([d,JSON.stringify(old),JSON.stringify(e.value),String(stamp)]);
  }
  return {next,changed,conflicts};
}
function protectedRequest_(req,user,admin){
  const actor=String(user.id),target=String(req.target||actor);
  if(!/^\d+$/.test(target)||(!admin&&(target!==actor||req.action==='history11')))throw Error('forbidden');
  const lock=LockService.getScriptLock();lock.waitLock(15000);
  try{
    if(findRemoved(target)||(!admin&&findRemoved(actor)))throw Error('blocked');
    const dj=djSheet(),profiles=dj.getDataRange().getValues().slice(1);
    const i=profiles.findIndex(r=>String(r[0])===target);
    if(i<0)throw Error('open calendar');
    const row=profiles[i],data=decode_(row[5]),clears=readClears(),blocked=readBlocked(),custom=readDaySlots();
    const snapshot=x=>({sets:x.sets,rev:x.rev,clears});
    if(req.action==='history11'){
      const book=archive_(),log=book.getSheetByName('История');
      const count=Math.min(log.getLastRow()-1,1500);
      const events=count?log.getRange(log.getLastRow()-count+1,1,count,8).getDisplayValues().filter(r=>r[1]===target&&r[7]!=='Подготовка').reverse().slice(0,100):[];
      const copies=book.getSheetByName('Копии').getDataRange().getDisplayValues().slice(1).filter(r=>r[1]===target).reverse().slice(0,30);
      return {ok:true,events,copies,mine:snapshot(data)};
    }
    const stamp=Math.max(Date.now(),1+Math.max(0,...Object.values(data.rev)));
    const {next,changed,conflicts}=changes_(data,req.edits,clears,blocked,custom,stamp);
    if(conflicts.length)return {ok:true,admin,conflicts,mine:snapshot(data)};
    const restoring=target!==actor||req.restore;
    if(restoring&&!admin)throw Error('forbidden');
    if(!restoring&&Number(req.nickAt)>(data.nickAt||0)){
      const name=String(req.nick||'').trim().slice(0,40);
      if(!name||name.startsWith('='))throw Error('nickname');
      row[1]=name;next.nickAt=Number(req.nickAt);
    }
    const packed=JSON.stringify(next);
    if(packed.length>49000)throw Error('profile size');
    if(changed.length||next.nickAt!==data.nickAt||req.edits.length){
      const sl=slotsSheet(),old=sl.getLastRow()>1?sl.getRange(2,1,sl.getLastRow()-1,5).getDisplayValues():[];
      row[4]=new Date();row[5]=packed;
      const plan=planSummary_(profiles,old,target,data.sets,new Set([...Object.keys(clears),...blocked]),custom);
      let log,first;
      if(changed.length){
        log=archive_().getSheetByName('История');
        first=log.getLastRow()+1;
        append_(log,changed.map(c=>[new Date().toISOString(),target,actor,...c,'Подготовка']));
        SpreadsheetApp.flush();
      }
      dj.getRange(i+2,1,1,6).setValues([row.slice(0,6)]);
      SpreadsheetApp.flush();
      if(log)log.getRange(first,8,changed.length,1).setValues(changed.map(()=>[restoring?'Возврат':'Правка']));
      writeRows(sl,plan.rows,5);
    }
    return {ok:true,admin,mine:snapshot(next),nick:row[1],nickAt:next.nickAt||0};
  }finally{lock.releaseLock()}
}

function putSummary_(sh,rows){
 const n=Math.max(sh.getLastRow()-1,rows.length);
 if(!n)return;
 const extra=n+1-sh.getMaxRows();
 if(extra>0)sh.insertRowsAfter(sh.getMaxRows(),extra);
 const range=sh.getRange(2,1,n,5);
 if(range.getFormulas().some(r=>r.some(Boolean)))throw Error('Формулы в сводке');
 const values=rows.map(r=>r.map(String));
 if(values.some(r=>r.length!==5||r.some(v=>/^\s*=/.test(v))))throw Error('Формат сводки');
 while(values.length<n)values.push(['','','','','']);
 range.setNumberFormat('@').setValues(values);
 SpreadsheetApp.flush();
 if(JSON.stringify(range.getDisplayValues())!==JSON.stringify(values))throw Error('Сводка не прошла проверку');
}
function planSummary_(profiles,old,id,previous,held,custom){
 const key=r=>JSON.stringify([String(r[4]),r[0],r[2]]);
 const present=new Set(old.map(key)),seen=new Set(),ids=new Set();
 const rows=old.filter(r=>r[4]!==id&&r.some(Boolean));
 let repaired=0,review=0;
 for(const [raw,nick,,,stamp,json] of profiles){
  const who=String(raw);if(!who)continue;
  if(ids.has(who))throw Error('Повтор ID');ids.add(who);
  const obj=decode_(json),sets=obj.sets;
  const push=(date,slot)=>{
   const row=[date,weekdayOf(date),slot,String(nick),who],k=key(row);
   if(seen.has(k))return;seen.add(k);
   if(who!==id&&present.has(k))return;
   const fresh=who===id&&!(previous[date]||[]).includes(slot);
   if(!present.has(k)&&!fresh&&(held.has(date)||!(custom[date]||ALL_SLOTS).includes(slot))){review++;return;}
   if(who!==id)repaired++;
   rows.push(row);
  };
  for(const [date,list] of Object.entries(sets)){
   if(!DATE_RE.test(date)||!Array.isArray(list))throw Error('Формат дат');
   for(const slot of list){if(!SLOT_RE.test(slot))throw Error('Формат слота');push(date,slot);}
  }
  for(const date of cleanBusy(obj.busy,sets))push(date,BUSY_LABEL);
 }
 if(!ids.has(id))throw Error('Нет профиля');
 rows.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:timeKey(a[2])-timeKey(b[2]));
 return {rows,repaired,review};
}
