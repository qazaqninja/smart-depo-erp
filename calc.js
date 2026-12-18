// Business rules of Smart Depo ERP, ported from the user's spreadsheets.
// Pure functions over plain data, shared by app.js (browser) and check.js (node).
(function (out) {
  const has = v => v !== '' && v != null;
  const N = v => (has(v) && isFinite(+v) ? +v : 0);
  const byOrder = (a, b) => String(a.code || '').localeCompare(String(b.code || ''), 'ru', { numeric: true }) ||
    String(a.name || '').localeCompare(String(b.name || ''), 'ru', { numeric: true });

  // Строка сметы: сумма = кол-во × цена; отклонение = факт − план
  function smetaLine(r) {
    const plan = has(r.plan_qty) || has(r.plan_price) ? N(r.plan_qty) * N(r.plan_price) : null;
    const fact = has(r.fact_qty) || has(r.fact_price) ? N(r.fact_qty) * N(r.fact_price) : null;
    return { plan, fact, dev: plan == null && fact == null ? null : N(fact) - N(plan) };
  }

  // Разница дат в днях (b − a), даты в формате yyyy-mm-dd
  function days(a, b) {
    if (!a || !b) return null;
    return Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
  }

  // Заявка: статус оплаты, % оплаты, остаток
  function request(q) {
    const amt = N(q.amount), paid = N(q.paid_amount);
    return {
      status: paid === 0 ? 'Не оплачено' : paid < amt ? 'Частично' : 'Оплачено',
      pct: amt ? paid / amt : null,
      rest: amt - paid,
    };
  }

  // Суммы сметы по фильтру
  function smetaSum(smeta, keep) {
    let plan = 0, fact = 0;
    for (const r of smeta) if (keep(r)) { const l = smetaLine(r); plan += N(l.plan); fact += N(l.fact); }
    return { plan, fact };
  }

  // Сводная себестоимость: конструктив × статья затрат, план/факт.
  // Строки сметы без конструктива или статьи из справочника попадают в строку «Не указан».
  function costGrid(D, keep) {
    const kons = [...D.kons].sort(byOrder), zat = [...D.zat].sort(byOrder);
    const kIds = new Set(kons.map(k => k.id)), zIds = new Set(zat.map(z => z.id));
    const rows = kons.map(k => ({ id: k.id, name: k.name }));
    const lines = D.smeta.filter(keep);
    if (lines.some(r => !kIds.has(r.kons) || !zIds.has(r.zat))) rows.push({ id: null, name: 'Не указан конструктив или статья' });
    const cols = zat.map(z => ({ id: z.id, name: z.name }));
    for (const row of rows) {
      row.cells = cols.map(c => smetaSum(lines, r => row.id ? r.kons === row.id && r.zat === c.id : false));
      if (!row.id) row.cells = cols.map(() => ({ plan: 0, fact: 0 }));
      row.total = row.id ? sumCells(row.cells) : smetaSum(lines, r => !kIds.has(r.kons) || !zIds.has(r.zat));
    }
    const colTotals = cols.map((_, i) => sumCells(rows.map(r => r.cells[i])));
    const total = sumCells(rows.map(r => r.total));
    return { cols, rows, colTotals, total };
  }
  const sumCells = cs => cs.reduce((a, c) => ({ plan: a.plan + c.plan, fact: a.fact + c.fact }), { plan: 0, fact: 0 });

  // Паспорт проекта
  function passport(D, pid) {
    const p = D.projects.find(x => x.id === pid) || {};
    const grid = costGrid(D, r => r.project === pid);
    const stages = [...D.stat].sort(byOrder).map(s => {
      const g = D.stages.find(x => x.project === pid && x.stage === s.id) || {};
      return { id: s.id, name: s.name, plan: g.plan || '', fact: g.fact || '', dev: days(g.plan, g.fact) };
    });
    const span = k => {
      const ds = stages.map(s => s[k]).filter(Boolean).sort();
      return ds.length > 1 ? days(ds[0], ds[ds.length - 1]) : null;
    };
    const amount = N(p.amount);
    const profitPlan = amount - grid.total.plan, profitFact = amount - grid.total.fact;
    return {
      project: p, grid, stages,
      span: { plan: span('plan'), fact: span('fact') },
      profit: { plan: profitPlan, fact: profitFact },
      // рентабельность в паспорте = прибыль / себестоимость (как в исходном файле)
      rent: { plan: grid.total.plan ? profitPlan / grid.total.plan : null, fact: grid.total.fact ? profitFact / grid.total.fact : null },
    };
  }

  // Бюджетный контроль заявки: доступно = план − факт сметы по проекту, конструктиву и статье
  // − неоплаченные остатки других заявок по той же статье; проверяется неоплаченный остаток этой заявки
  function budget(D, q) {
    const same = r => r.project === q.project && r.kons === q.kons && r.zat === q.zat;
    const s = smetaSum(D.smeta, same);
    const others = D.requests.filter(x => x.id !== q.id && same(x)).reduce((a, x) => a + Math.max(0, request(x).rest), 0);
    const need = Math.max(0, request(q).rest), avail = s.plan - s.fact - others;
    return {
      plan: s.plan, fact: s.fact, rest: s.plan - s.fact, others, avail, need,
      ok: !N(q.amount) || !need ? null : need <= avail,
      over: need - avail,
    };
  }

  // Тендерный расчёт (формулы листа «Расчётный лист»)
  const COSTS = ['materials', 'payroll', 'machinery', 'subcontract', 'overhead', 'guarantee', 'other'];
  function zone(m, plan, min) { return m >= plan ? 'Зелёная' : m >= min ? 'Жёлтая' : 'Красная'; }
  function tender(t, cat) {
    cat = cat || {};
    const vat = N(t.vat), withVat = !!t.with_vat, nmck = N(t.nmck);
    const net = x => (withVat ? x / (1 + vat) : x);
    const gross = x => (withVat ? x * (1 + vat) : x);
    const nmckNet = net(nmck);
    const base = COSTS.reduce((a, k) => a + N(t[k]), 0);
    const risk = base * N(t.risk);
    const cost = base + risk;
    const planM = N(cat.plan), minM = N(cat.min);
    const marginNmck = nmckNet ? (nmckNet - cost) / nmckNet : 0;
    const minNet = minM < 1 ? cost / (1 - minM) : 0;
    const minGross = gross(minNet);
    const maxDisc = nmckNet ? Math.max(0, 1 - minNet / nmckNet) : 0;
    const maxDiscSum = nmck - minGross;
    const go = marginNmck >= minM;
    const pct1 = x => (x * 100).toFixed(1).replace('.', ',') + '%';
    const concl = go ? 'Участвовать; снижение не глубже ' + pct1(maxDisc) : 'Не участвовать: рентабельность при НМЦК ниже минимальной';
    const at = d => {
      const price = nmck * (1 - d), priceNet = net(price), profit = priceNet - cost;
      const margin = priceNet ? profit / priceNet : 0;
      return { d, price, priceNet, profit, margin, zone: zone(margin, planM, minM) };
    };
    const offer = at(N(t.discount));
    offer.zoneText = { 'Зелёная': 'Зелёная: в плане', 'Жёлтая': 'Жёлтая: нужно согласование', 'Красная': 'Красная: отказ' }[offer.zone];
    const scale = Array.from({ length: 13 }, (_, i) => at(i * 0.025));
    return { nmckNet, base, risk, cost, planM, minM, marginNmck, minNet, minGross, maxDisc, maxDiscSum, go, concl, offer, scale };
  }

  Object.assign(out, { has, N, byOrder, smetaLine, days, request, smetaSum, costGrid, passport, budget, tender, zone, COSTS });
})(typeof module !== 'undefined' ? module.exports : (window.Calc = {}));
