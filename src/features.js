const crypto = require('crypto');
const HOLD_MIN = 15;
const PROMOS = { LAGUNA10: 0.1, SUMMER20: 0.2 };
const fail = (m, status = 400) => Object.assign(new Error(m), { status });

module.exports = (app, db, requireAuth, requireAdmin) => {
  // удержание места: неоплаченные брони автоматически отменяются, места освобождаются
  const expire = () =>
    db.prepare("UPDATE bookings SET status='cancelled' WHERE status='pending' AND expires_at < ?").run(new Date().toISOString());
  setInterval(expire, 30000);
  app.use('/api', (req, res, next) => { expire(); next(); });

  const taken = (slotId) => db.prepare(
    `SELECT COALESCE(SUM(bi.quantity),0) n FROM bookings b JOIN booking_items bi ON bi.booking_id=b.id
     WHERE b.slot_id=? AND b.status!='cancelled'`).get(slotId).n;

  // динамическая цена: выходные +20%, вечер (с 17:00) +15%, раннее бронирование (за 7+ дней) −10%
  function unitPrice(slot, base) {
    const d = new Date(slot.starts_at);
    let k = 1; const notes = [];
    if ([0, 6].includes(d.getDay())) { k *= 1.2; notes.push('выходной день +20%'); }
    if (d.getHours() >= 17) { k *= 1.15; notes.push('вечерний сеанс +15%'); }
    if ((d - Date.now()) / 864e5 >= 7) { k *= 0.9; notes.push('раннее бронирование −10%'); }
    return { price: Math.round(base * k), notes };
  }

  function quote(slotId, items, promo) {
    const slot = db.prepare('SELECT * FROM slots WHERE id=?').get(slotId);
    if (!slot) throw fail('Слот не найден', 404);
    if (new Date(slot.starts_at) < new Date()) throw fail('Слот уже прошёл');
    if (!Array.isArray(items)) throw fail('Некорректные билеты');
    let sub = 0, guests = 0, paid = 0, notes = [];
    const lines = items.map((it) => {
      const t = db.prepare('SELECT * FROM ticket_types WHERE id=?').get(it.ticket_type_id);
      const qty = Number(it.quantity);
      if (!t || !Number.isInteger(qty) || qty <= 0 || qty > 20) throw fail('Некорректные билеты');
      const u = unitPrice(slot, t.price); notes = u.notes;
      sub += u.price * qty; guests += qty; if (t.price > 0) paid += qty;
      return { type: t, qty, unit: u.price };
    });
    if (!guests) throw fail('Выберите хотя бы один билет');
    let k = 1; const disc = [];
    if (paid >= 4) { k *= 0.9; disc.push('семейный билет (4+ платных) −10%'); }
    if (promo) {
      const p = PROMOS[String(promo).trim().toUpperCase()];
      if (!p) throw fail('Промокод не найден');
      k *= 1 - p; disc.push(`промокод −${p * 100}%`);
    }
    return { slot, lines, guests, subtotal: sub, total: Math.round(sub * k), notes: [...notes, ...disc] };
  }

  app.post('/api/quote', (req, res) => {
    try {
      const { slot_id, items, promo } = req.body || {};
      const q = quote(slot_id, items, promo);
      res.json({ subtotal: q.subtotal, total: q.total, notes: q.notes, guests: q.guests });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });

  const create = db.transaction((userId, slotId, items, promo) => {
    const q = quote(slotId, items, promo);
    const free = q.slot.capacity - taken(slotId);
    if (q.guests > free) throw fail(`Недостаточно мест: свободно ${free}`, 409);
    const code = crypto.randomBytes(5).toString('hex').toUpperCase();
    const exp = new Date(Date.now() + HOLD_MIN * 60000).toISOString();
    const id = db.prepare(`INSERT INTO bookings (user_id, slot_id, total_price, code, expires_at, promo) VALUES (?,?,?,?,?,?)`)
      .run(userId, slotId, q.total, code, exp, promo || null).lastInsertRowid;
    const add = db.prepare('INSERT INTO booking_items (booking_id, ticket_type_id, quantity, unit_price) VALUES (?,?,?,?)');
    q.lines.forEach((l) => add.run(id, l.type.id, l.qty, l.unit));
    return { id, total_price: q.total, expires_at: exp };
  });

  app.post('/api/bookings', requireAuth, (req, res) => {
    const { slot_id, items, promo } = req.body || {};
    try { res.status(201).json(create.immediate(req.session.user.id, slot_id, items, promo)); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });

  const own = (req, res) => {
    const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(req.params.id);
    if (!b || (b.user_id !== req.session.user.id && req.session.user.role !== 'admin'))
      { res.status(404).json({ error: 'Бронь не найдена' }); return null; }
    return b;
  };

  app.post('/api/bookings/:id/pay', requireAuth, (req, res) => {
    const b = own(req, res); if (!b) return;
    if (b.status === 'cancelled') return res.status(410).json({ error: 'Время удержания истекло, места возвращены' });
    db.prepare("UPDATE bookings SET status='confirmed', expires_at=NULL WHERE id=?").run(b.id);
    res.json({ ok: true });
  });

  app.get('/api/bookings/my', requireAuth, (req, res) => res.json(db.prepare(
    `SELECT b.id,b.status,b.total_price,b.expires_at,b.used_at,s.starts_at,a.title FROM bookings b
     JOIN slots s ON s.id=b.slot_id JOIN attractions a ON a.id=s.attraction_id
     WHERE b.user_id=? ORDER BY s.starts_at DESC`).all(req.session.user.id)));

  app.get('/api/bookings/:id', requireAuth, (req, res) => {
    const b = own(req, res); if (!b) return;
    const row = db.prepare(`SELECT s.starts_at, a.title, a.category FROM slots s JOIN attractions a ON a.id=s.attraction_id WHERE s.id=?`).get(b.slot_id);
    const items = db.prepare(`SELECT t.name, bi.quantity FROM booking_items bi JOIN ticket_types t ON t.id=bi.ticket_type_id WHERE bi.booking_id=?`).all(b.id);
    res.json({ id: b.id, status: b.status, total_price: b.total_price, code: b.code, used_at: b.used_at, expires_at: b.expires_at, ...row, items });
  });

  // тепловая карта: заполненность по дням
  app.get('/api/attractions/:id/calendar', (req, res) => {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : new Date().toISOString().slice(0, 10);
    res.json(db.prepare(
      `SELECT substr(s.starts_at,1,10) date, SUM(s.capacity) capacity,
              SUM(s.capacity - COALESCE((SELECT SUM(bi.quantity) FROM bookings b JOIN booking_items bi ON bi.booking_id=b.id
                  WHERE b.slot_id=s.id AND b.status!='cancelled'),0)) free
       FROM slots s WHERE s.attraction_id=? AND substr(s.starts_at,1,10)>=? GROUP BY date ORDER BY date LIMIT 14`).all(req.params.id, from));
  });

  // ---------- админ ----------
  app.get('/api/admin/bookings', requireAuth, requireAdmin, (req, res) => res.json(db.prepare(
    `SELECT b.id,b.status,b.total_price,b.used_at,b.code,s.starts_at,a.title,u.name user_name FROM bookings b
     JOIN slots s ON s.id=b.slot_id JOIN attractions a ON a.id=s.attraction_id JOIN users u ON u.id=b.user_id
     ORDER BY b.id DESC LIMIT 10`).all()));

  app.get('/api/admin/dashboard', requireAuth, requireAdmin, (req, res) => {
    const used = `(SELECT b.slot_id, SUM(bi.quantity) n FROM bookings b JOIN booking_items bi ON bi.booking_id=b.id WHERE b.status!='cancelled' GROUP BY b.slot_id)`;
    res.json({
      revenue: db.prepare("SELECT date(created_at) l, SUM(total_price) v FROM bookings WHERE status='confirmed' GROUP BY l ORDER BY l DESC LIMIT 14").all().reverse(),
      load: db.prepare(`SELECT a.title l, ROUND(100.0*COALESCE(SUM(g.n),0)/SUM(s.capacity)) v FROM attractions a JOIN slots s ON s.attraction_id=a.id LEFT JOIN ${used} g ON g.slot_id=s.id GROUP BY a.id`).all(),
      hours: db.prepare(`SELECT substr(s.starts_at,12,2)||':00' l, SUM(g.n) v FROM slots s JOIN ${used} g ON g.slot_id=s.id GROUP BY l ORDER BY l`).all(),
      kpi: db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='confirmed' THEN total_price END),0) revenue, COUNT(*) bookings,
                       SUM(status='confirmed') confirmed, SUM(used_at IS NOT NULL) used FROM bookings`).get(),
    });
  });

  // проверка на входе: атомарно — повторный проход отклоняется
  app.post('/api/admin/checkin', requireAuth, requireAdmin, (req, res) => {
    const code = String(req.body?.code || '').trim().toUpperCase();
    const b = db.prepare(`SELECT b.*, a.title, s.starts_at, (SELECT SUM(quantity) FROM booking_items WHERE booking_id=b.id) guests
                          FROM bookings b JOIN slots s ON s.id=b.slot_id JOIN attractions a ON a.id=s.attraction_id WHERE b.code=?`).get(code);
    if (!b) return res.status(404).json({ result: 'invalid', error: 'Код не найден' });
    if (b.status === 'cancelled') return res.status(409).json({ result: 'denied', error: 'Бронь отменена' });
    if (b.status === 'pending') return res.status(409).json({ result: 'denied', error: 'Бронь не оплачена' });
    const r = db.prepare("UPDATE bookings SET used_at=? WHERE id=? AND used_at IS NULL").run(new Date().toISOString(), b.id);
    if (!r.changes) return res.status(409).json({ result: 'used', error: 'Уже использована ' + new Date(b.used_at).toLocaleString('ru-RU') });
    res.json({ result: 'ok', title: b.title, starts_at: b.starts_at, guests: b.guests });
  });
};
