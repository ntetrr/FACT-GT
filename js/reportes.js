// =================================================================
// FESTO GT - REPORTES DE CERTIFICACIÓN (CALCULADOS EN VIVO)
// Réplica del "Dashboard de Certificaciones" que se calcula con los datos del
// sistema (alumnos, notas, escuelas y comisiones) y se actualiza solo cuando
// cambian. Colecciones de apoyo en Firestore:
//   historico/{id}        -> archivo de Moodle: logs/recorrido de cada alumno y curso
//   certificados/{codigo} -> registro de códigos de certificación y alumno vinculado
// Los datos personales NO viven en el repositorio.
// =================================================================

// ---------------------------------------------------------------
// 1. NÚCLEO PURO (sin DOM ni Firestore; se puede probar con node)
// ---------------------------------------------------------------
const RepCore = (() => {
  const STATUS_LABELS = {
    certificado: 'Aprobado (certificado)', aprob_previo: 'Ya aprobado antes del período',
    puede_recuperar_teo: 'Puede recuperar teórico', teo_pendiente: 'Teórico con exámenes sin rendir',
    debe_rendir_prac: 'Aprobó teórico, debe rendir práctico', puede_recuperar_prac: 'Puede recuperar práctico',
    sin_chance_teo: 'Ya recuperó teórico, no puede aprobar', sin_chance_prac: 'Ya recuperó práctico, no aprobó',
    no_participo: 'No participó'
  };
  const RECUP_GROUPS = [
    ['puede_recuperar_teo', 'Puede recuperar teórico'], ['teo_pendiente', 'Teórico con exámenes sin rendir'],
    ['debe_rendir_prac', 'Debe rendir práctico'], ['puede_recuperar_prac', 'Puede recuperar práctico'],
    ['sin_chance_teo', 'Sin posibilidad - teórico'], ['sin_chance_prac', 'Sin posibilidad - práctico']
  ];

  // Extrae el objeto DATA embebido en reporte_dashboard.html
  function parseReportHtml(text) {
    const marker = 'const DATA = ';
    const start = text.indexOf(marker);
    if (start === -1) throw new Error('El archivo no contiene los datos del reporte (no se encontró "const DATA").');
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const json = text.slice(start + marker.length, end).trim().replace(/;\s*$/, '');
    const data = JSON.parse(json);
    if (!data || !Array.isArray(data.students)) throw new Error('El reporte no tiene la lista de alumnos.');
    data.students = data.students.map(fixDeep);
    return data;
  }

  // Repara textos con acentos rotos por doble (o triple) codificación,
  // ej. "AgÃ¼ero" -> "Agüero", "AcuÃƒÂ±a" -> "Acuña". Interpreta cada carácter como
  // byte de Windows-1252 y vuelve a decodificar como UTF-8 mientras haga falta.
  const CP1252 = { 0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
    0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92,
    0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A,
    0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F };
  function fixMojibake(str) {
    for (let pass = 0; pass < 3; pass++) {
      if (typeof str !== 'string' || !/[\u00C2-\u00C5][\u0080-\u00BF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u0192\u02C6\u02DC\u2013-\u2122]/.test(str)) return str;
      const bytes = [];
      for (const ch of str) {
        const c = ch.charCodeAt(0);
        if (c <= 0xFF) bytes.push(c); else if (CP1252[c] !== undefined) bytes.push(CP1252[c]); else return str;
      }
      try { str = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)); } catch (e) { return str; }
    }
    return str;
  }
  function fixDeep(v) {
    if (typeof v === 'string') return fixMojibake(v);
    if (Array.isArray(v)) return v.map(fixDeep);
    if (v && typeof v === 'object') { const o = {}; Object.keys(v).forEach(k => { o[k] = fixDeep(v[k]); }); return o; }
    return v;
  }

  const stripAccents = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
  const norm = t => stripAccents(t).toLowerCase();
  const nameTokens = t => stripAccents(t).toUpperCase().replace(/[^A-Z]+/g, ' ').split(' ').filter(x => x.length > 1);
  const tokEq = (a, b) => a === b || (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a)));

  const recordKey = s => s.id || s.email || String(s.name || '').toLowerCase();
  function docIdFor(s) {
    const raw = `${recordKey(s)}--${s.level || 'curso'}`;
    return stripAccents(raw).replace(/[^A-Za-z0-9@._-]+/g, '_').slice(0, 300);
  }
  function schoolIdFor(inst) {
    const m = String(inst || '').match(/N\D{0,3}(\d+)/i);
    return m ? `est${m[1]}` : null;
  }

  // dd/mm/yyyy -> yyyy-mm-dd
  const dmyToIso = v => { if (!v) return null; const p = String(v).split('/'); return p.length === 3 ? `${p[2]}-${p[1].padStart(2, '0')}-${p[0].padStart(2, '0')}` : null; };
  const isoToDmy = v => { if (!v) return ''; const p = String(v).slice(0, 10).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : String(v); };

  // Recalcula los indicadores de período con el mismo criterio del procesador original:
  // activo = cualquier evento del log en el período; certificado en período = aprobado
  // y con la práctica calificada dentro del período.
  function applyPeriod(list, fromIso, toIso) {
    list.forEach(s => {
      s.active_in_period = (s.events || []).some(e => { const d = e[0].slice(0, 10); return d >= fromIso && d <= toIso; });
      const lg = dmyToIso(s.last_graded);
      s.cert_in_period = !!(s.is_certified && lg && lg >= fromIso && lg <= toIso);
    });
  }

  // Convierte un alumno del reporte al documento de Firestore (sin arrays anidados)
  function toFirestoreDoc(s, importedAt) {
    const doc = {};
    Object.keys(s).forEach(k => { if (!k.startsWith('_') && k !== 'events') doc[k] = s[k]; });
    doc.events = (s.events || []).map(e => ({ t: e[0], l: e[1], c: e[2] || '' }));
    doc.escuela_id = schoolIdFor(s.inst);
    doc.importado_en = importedAt;
    return doc;
  }
  function fromFirestoreDoc(id, d) {
    const s = { ...d, _doc: id };
    s.events = (d.events || []).map(e => Array.isArray(e) ? e : [e.t, e.l, e.c || '']);
    ['reasons', 'to_recover', 'mod_names'].forEach(k => { if (!Array.isArray(s[k])) s[k] = []; });
    return s;
  }

  // Lee las filas (array de arrays) del Excel de certificados: Nombre | Fecha | Codigo
  function parseCertRows(rows, dateToIso) {
    let h = -1, iN = -1, iF = -1, iC = -1;
    for (let r = 0; r < Math.min(rows.length, 15) && h === -1; r++) {
      const cells = (rows[r] || []).map(c => norm(c).trim());
      const n = cells.findIndex(c => c.startsWith('nombre') || c.includes('alumno'));
      const c = cells.findIndex(c => c.startsWith('codigo') || c.startsWith('cod'));
      if (n !== -1 && c !== -1) { h = r; iN = n; iC = c; iF = cells.findIndex(x => x.startsWith('fecha')); }
    }
    if (h === -1) throw new Error('No se encontró la fila de encabezados (Nombre / Fecha / Codigo).');
    const out = [];
    for (let r = h + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const codigo = String(row[iC] ?? '').trim();
      const nombre = String(row[iN] ?? '').trim();
      if (!codigo || !nombre) continue;
      out.push({ codigo, nombre, fecha: iF !== -1 ? dateToIso(row[iF]) : null, fila: r + 1 });
    }
    return out;
  }

  // ---- Búsqueda de candidatos para un certificado (códigos 2025-2026) ----
  // Combina: nombre (tolera letras perdidas por acentos rotos y nombre/apellido invertidos),
  // correo del alumno, año en que certificó (último práctico calificado) y si figura aprobado.
  function lev(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 9;
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
  }
  const nearTok = (t, x) => tokEq(t, x) || (t.length >= 5 && x.length >= 4 && lev(t, x) <= 1);
  const certYearOf = r => { const lg = r.last_graded ? parseInt(String(r.last_graded).split('/')[2], 10) : null; return lg || (typeof r.year === 'number' ? r.year : null); };
  const fullKey = r => nameTokens(`${r.last_name} ${r.first_name}`).sort().join(' ');
  const prepCache = new WeakMap();
  function prep(r) {
    let p = prepCache.get(r);
    if (!p) {
      p = { all: nameTokens(`${r.last_name} ${r.first_name}`), last: nameTokens(r.last_name),
        mail: norm(String(r.email || '').split('@')[0]).replace(/[^a-z]/g, '') };
      prepCache.set(r, p);
    }
    return p;
  }
  function certCandidates(cert, records) {
    const ct = nameTokens(cert.nombre);
    if (!ct.length) return [];
    const cy = cert.fecha ? parseInt(String(cert.fecha).slice(0, 4), 10) : null;
    const out = [];
    records.forEach(r => {
      const p = prep(r);
      let byName = 0, byMail = 0, surname = false;
      ct.forEach(t => {
        if (p.all.some(x => nearTok(t, x))) { byName++; if (p.last.some(x => nearTok(t, x))) surname = true; }
        else if (t.length >= 4 && p.mail.includes(t.toLowerCase())) { byMail++; surname = true; }
      });
      const nameScore = (byName + byMail) / ct.length;
      if (!surname || nameScore < 0.3) return;
      const why = [byName === ct.length ? 'nombre completo' : `nombre ${byName}/${ct.length}`];
      if (byMail) why.push('coincide el correo');
      let score = nameScore;
      if (r.is_certified) score += 0.2;
      else if (['puede_recuperar_prac', 'debe_rendir_prac'].includes(r.status)) { score += 0.05; why.push('solo le faltaba el práctico'); }
      else why.push('no figura aprobado');
      const ry = certYearOf(r);
      if (cy && ry) {
        if (ry === cy) { score += 0.3; why.push(r.is_certified ? `certificó en ${ry}` : `último examen ${ry}`); }
        else if (Math.abs(ry - cy) === 1) { score += 0.15; why.push(r.is_certified ? `certificó en ${ry}` : `último examen ${ry}`); }
        else if (ry < 2025) { score -= 0.3; why.push(`último examen ${ry} (antes de 2025)`); }
      }
      out.push({ r, score, nameScore, why });
    });
    out.sort((a, b) => b.score - a.score);
    return out;
  }
  // Mejor candidato y nivel de confianza (alta / media / baja). used: ids ya asignados a otro código
  function bestCandidate(cs, idOf, keyOf, used) {
    if (!cs.length) return null;
    const top = cs[0];
    const same = x => keyOf(x.r) === keyOf(top.r) || fullKey(x.r) === fullKey(top.r);
    const pick = cs.find(x => same(x) && x.score >= top.score - 0.2 && !(used && used.has(idOf(x.r)))) || top;
    const rival = cs.find(x => !same(x));
    const close = !!(rival && rival.score > pick.score - 0.15);
    const conf = pick.nameScore < 0.6 ? 'baja' : (close || pick.score < 1.0 || !(pick.r.is_certified)) ? 'media' : 'alta';
    const notes = [];
    if (close) notes.push(`también podría ser ${rival.r.first_name} ${rival.r.last_name} (${rival.r.inst})`);
    if (!pick.r.is_certified) notes.push(`figura como "${STATUS_LABELS[pick.r.status] || pick.r.status}"`);
    return { ...pick, conf, notes };
  }

  // Vincula cada certificado con un registro (alumno + curso). Devuelve [{...cert, historico_id|null, motivo, conf}]
  function matchCertificates(certs, records, idOf = docIdFor, keyOf = recordKey) {
    const used = new Set();
    return certs.map(cert => {
      const b = bestCandidate(certCandidates(cert, records), idOf, keyOf, used);
      if (!b) return { ...cert, historico_id: null, motivo: 'No se encontró ningún alumno parecido', conf: null };
      if (b.conf === 'baja') return { ...cert, historico_id: null, motivo: `Posible: ${b.r.first_name} ${b.r.last_name} (${b.why.join(', ')})`, conf: 'baja' };
      used.add(idOf(b.r));
      return { ...cert, historico_id: idOf(b.r), conf: b.conf, motivo: b.conf === 'alta' ? '' : 'Revisar: ' + b.why.concat(b.notes).join('; ') };
    });
  }

  // ---- Reglas de aprobación (idénticas al procesador de Moodle; validadas con los 735 registros) ----
  // Python-style round (half to even)
  function pyRound(x, d = 0) {
    const m = Math.pow(10, d), v = x * m, f = Math.floor(v), diff = v - f;
    let r;
    if (Math.abs(diff - 0.5) < 1e-9) r = (f % 2 === 0) ? f : f + 1; else r = Math.round(v);
    return r / m;
  }
  const fnum = v => { const r = pyRound(v, 1); return Number.isInteger(r) ? String(r) : String(r); };
  function computeStatus(s) {
    const K = ['n', 'e', 'p'];
    const names = s.mod_names && s.mod_names.length === 3 ? s.mod_names : ['Neumática', 'Electroneumática', 'PLC'];
    const mods = K.map((k, i) => ({ name: names[i], tot: s[k + '_tot'], rec: s[k + '_rec'] != null }));
    const prac = s.prac, pracRec = !!s.prac_rec_used;
    const has = v => v !== null && v !== undefined;
    if (mods.every(m => !has(m.tot)) && !has(prac)) return { status: 'no_participo', reasons: ['Sin notas registradas'], to_recover: [] };
    const missing = mods.filter(m => !has(m.tot));
    if (missing.length) {
      const low = mods.filter(m => has(m.tot) && m.tot < 60 && !m.rec);
      return { status: 'teo_pendiente',
        reasons: missing.map(m => `Debe rendir ${m.name} (no lo rindió)`).concat(low.map(m => `Debe recuperar ${m.name} (nota ${fnum(m.tot)}), mínimo 60`)),
        to_recover: missing.map(m => `Rendir ${m.name}`).concat(low.map(m => `Recuperar ${m.name}`)) };
    }
    const sum = mods.reduce((a, m) => a + m.tot, 0);
    const avg = sum / 3;
    const passedT = mods.every(m => m.tot >= 60) && avg >= 70 - 1e-9;
    if (passedT) {
      if (!has(prac)) return { status: 'debe_rendir_prac', reasons: ['Aprobó el teórico, falta rendir el práctico'], to_recover: ['Práctico'] };
      if (prac >= 70) return { status: 'certificado', reasons: [], to_recover: [] };
      if (pracRec) return { status: 'sin_chance_prac', reasons: [`Práctico ${pyRound(prac)} (< 70) y ya usó el recuperatorio`], to_recover: [] };
      return { status: 'puede_recuperar_prac', reasons: [`Práctico ${pyRound(prac)} (< 70): puede recuperarlo`], to_recover: ['Recuperatorio práctico'] };
    }
    const failed = mods.filter(m => m.tot < 60);
    const failedRec = failed.filter(m => m.rec);
    if (failedRec.length) return { status: 'sin_chance_teo', reasons: failedRec.map(m => `Ya recuperó ${m.name} (${fnum(m.tot)}) y no llegó a 60`), to_recover: [] };
    if (failed.length) {
      const othersSum = mods.filter(m => m.tot >= 60).reduce((a, m) => a + m.tot, 0);
      const need = 210 - othersSum;
      if (need > 100 * failed.length) return { status: 'sin_chance_teo', reasons: [`Aun recuperando, el promedio máximo posible es ${((othersSum + 100 * failed.length) / 3).toFixed(1)} (< 70)`], to_recover: [] };
      let reasons;
      if (failed.length === 1) reasons = [`Debe recuperar ${failed[0].name} (nota ${fnum(failed[0].tot)}) y sacar al menos ${fnum(Math.max(60, need))}`];
      else {
        reasons = failed.map(m => `Debe recuperar ${m.name} (nota ${fnum(m.tot)}), mínimo 60`);
        if (need > 60 * failed.length) reasons.push(`Entre los recuperatorios debe sumar al menos ${fnum(need)} puntos para el promedio`);
      }
      return { status: 'puede_recuperar_teo', reasons, to_recover: failed.map(m => `Recuperar ${m.name}`) };
    }
    // todos >= 60 pero promedio < 70
    const cand = mods.filter(m => !m.rec);
    const opts = cand.map(m => ({ m, need: 210 - (sum - m.tot) })).filter(o => o.need <= 100);
    if (!opts.length) {
      const maxAvg = (sum - cand.reduce((a, m) => a + m.tot, 0) + 100 * cand.length) / 3;
      return { status: 'sin_chance_teo', reasons: [`Aun recuperando, el promedio máximo posible es ${maxAvg.toFixed(1)} (< 70)`], to_recover: [] };
    }
    opts.sort((a, b) => a.m.tot - b.m.tot);
    const o = opts[0];
    return { status: 'puede_recuperar_teo', reasons: [`Promedio ${avg.toFixed(1)} (< 70): debe recuperar un módulo para subirlo (ej.: ${o.m.name}, nota ${fnum(o.m.tot)} → necesita ${fnum(o.need)})`], to_recover: [`Recuperar ${o.m.name} (subir promedio)`] };
  }

  // ---- Del sistema (notas 0-10) al formato del reporte (0-100) ----
  const MOD_BASICO = ['Neumática', 'Electroneumática', 'PLC'];
  const MOD_AVANZADO = ['Electroneumática Avanzada', 'Sensores + Técnicas de Manipulación por Vacío', 'PLC'];
  const tipoCurso = t => /avanzad/i.test(String(t || '')) ? 'Avanzado' : 'Básico';
  function schoolNumber(esc) {
    if (!esc) return null;
    const byId = String(esc.id || '').match(/^est(\d+)$/i);
    if (byId) return byId[1];
    const m = String(esc.nombre || '').match(/(\d+)/);
    return m ? m[1] : null;
  }
  const instNumber = inst => { const m = String(inst || '').match(/N\D{0,3}(\d+)/i); return m ? m[1] : null; };
  const levelFor = (esc, tipo) => { const n = schoolNumber(esc); return n ? `ET${n} ${tipo}` : `${(esc && esc.nombre) || 'Escuela'} ${tipo}`; };
  const g100 = v => (v === '' || v === null || v === undefined || isNaN(parseFloat(v))) ? null : Math.round(parseFloat(v) * 1000) / 100;
  const g10 = v => (v === null || v === undefined) ? null : Math.round(v * 10) / 100;
  const n2 = v => (v === '' || v === null || v === undefined || isNaN(parseFloat(v))) ? null : Math.round(parseFloat(v) * 100) / 100;
  function califFirma(c) {
    c = c || {};
    const nt = c.notas_teorico || {}, rt = c.rec_teorico || {};
    return JSON.stringify([n2(nt.neumatica), n2(nt.electroneumatica), n2(nt.plc), n2(rt.neumatica), n2(rt.electroneumatica), n2(rt.plc),
      n2(c.notas_practico), n2(c.rec_practico), !!c.rec_practico_usado]);
  }
  // Notas de un registro histórico (0-100) en el formato de la planilla del sistema (0-10)
  function histToCalifNotas(h) {
    const used = !!h.prac_rec_used;
    return {
      notas_teorico: { neumatica: g10(h.n_eval), electroneumatica: g10(h.e_eval), plc: g10(h.p_eval) },
      rec_teorico: { neumatica: g10(h.n_rec), electroneumatica: g10(h.e_rec), plc: g10(h.p_rec) },
      notas_practico: used ? null : g10(h.prac),
      rec_practico: used ? g10(h.prac) : null,
      rec_practico_usado: used
    };
  }
  const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const personKey = est => { const d = String(est.DNI || '').replace(/\D/g, ''); return d.length >= 6 ? 'dni:' + d : (est.correo ? 'mail:' + String(est.correo).toLowerCase() : 'nom:' + nameTokens(`${est.apellido} ${est.nombre}`).sort().join(' ')); };

  // Arma el registro del reporte para un alumno del sistema a partir de sus notas actuales.
  // ctx: { esc: Map, cronos: Map, hist: Map }
  function recordFromSystem(est, calif, ctx) {
    calif = calif || {};
    const esc = ctx.esc.get(est.escuela_id);
    const crono = ctx.cronos.get(est.comision_id);
    const h = est.historico_id ? ctx.hist.get(est.historico_id) : null;
    const tipo = tipoCurso(crono ? crono.curso : (est.curso_nivel || (h && h.level) || ''));
    const level = crono ? levelFor(esc, tipo) : (est.curso_nivel || (h && h.level) || levelFor(esc, tipo));
    const cronoStart = crono ? (crono.fecha_inicio || ((crono.clases || [])[0] || {}).fecha || null) : null;
    let year = est.ciclo !== undefined && est.ciclo !== null && est.ciclo !== '' ? est.ciclo : (cronoStart ? parseInt(cronoStart.slice(0, 4), 10) : (h ? h.year : new Date().getFullYear()));
    if (typeof year === 'string' && /^\d{4}$/.test(year)) year = parseInt(year, 10);
    const nt = calif.notas_teorico || {}, rt = calif.rec_teorico || {};
    const r = {
      _doc: est.id, _key: personKey(est), id: est.moodle_id || (h && h.id) || '',
      first_name: est.nombre || '', last_name: est.apellido || '', name: `${est.nombre || ''} ${est.apellido || ''}`.trim(),
      email: est.correo || '', inst: esc ? (esc.nombre || esc.id) : 'Sin escuela', inst_excel: h ? (h.inst_excel || '') : '',
      escuela_id: est.escuela_id, comision: crono ? crono.nombre : '', origen: est.origen || 'actual',
      level, year, mod_names: tipo === 'Avanzado' ? MOD_AVANZADO : MOD_BASICO,
      cert_code: calif.num_certificado || '', cert_fecha: calif.fecha_certificacion || ''
    };
    [['n', 'neumatica'], ['e', 'electroneumatica'], ['p', 'plc']].forEach(([k, f]) => {
      r[k + '_eval'] = g100(nt[f]); r[k + '_rec'] = g100(rt[f]);
      r[k + '_tot'] = r[k + '_rec'] !== null ? r[k + '_rec'] : r[k + '_eval'];
    });
    const pr = g100(calif.rec_practico), pn = g100(calif.notas_practico);
    r.prac = pr !== null ? pr : pn;
    r.prac_rec_used = pr !== null || !!calif.rec_practico_usado;
    const tots = [r.n_tot, r.e_tot, r.p_tot];
    r.t_avg = tots.every(v => v !== null) ? (tots[0] + tots[1] + tots[2]) / 3 : null;
    r.passed_t = r.t_avg !== null && tots.every(v => v >= 60) && r.t_avg >= 70 - 1e-9;
    r.passed_p = r.prac !== null && r.prac >= 70;
    r.is_certified = r.passed_t && r.passed_p;
    Object.assign(r, computeStatus(r));
    const unchanged = !!(h && calif.historico_firma && calif.historico_firma === califFirma(calif));
    const pres = tots.concat([r.prac]).filter(v => v !== null);
    r.course_tot = (unchanged && h.course_tot !== undefined) ? h.course_tot : (pres.length ? pres.reduce((a, b) => a + b, 0) / pres.length : null);

    // Recorrido: logs de Moodle (histórico) + hitos del sistema según el cronograma de la comisión
    const events = h ? (h.events || []).slice() : [];
    const hasEv = (label, re) => events.some(e => e[1] === label && (!re || re.test(e[2])));
    const today = todayIso();
    const upd = calif.actualizado_en ? String(calif.actualizado_en).slice(0, 10) : null;
    const clsDate = re => { const c = crono && (crono.clases || []).find(c => re.test(c.tipo || '')); return c ? c.fecha : null; };
    const when = d => (d && d <= today) ? d : upd;
    const add = (d, label, ctxTxt) => { if (d) events.push([`${d} 00:00`, label, ctxTxt]); };
    if (cronoStart && !hasEv('Inscripción al curso')) add(cronoStart, 'Inscripción al curso', `Comisión: ${crono.nombre || ''}`);
    if ([r.n_eval, r.e_eval, r.p_eval].some(v => v !== null) && !hasEv('Intento enviado', /Bloque de evaluaci/)) add(when(clsDate(/Examen Te[oó]rico/i)), 'Intento enviado', 'Cuestionario: Bloque de evaluación | Planilla del sistema');
    if ([r.n_rec, r.e_rec, r.p_rec].some(v => v !== null) && !hasEv('Intento enviado', /Recuperatorio/)) add(when(clsDate(/Recuperatorio/i)), 'Intento enviado', 'Cuestionario: Recuperatorio | Planilla del sistema');
    let pracDate = null;
    if (r.prac !== null && !hasEv('Práctica calificada')) { pracDate = when(clsDate(/Examen Pr[aá]ctico/i)); add(pracDate, 'Práctica calificada', 'Examen práctico | Planilla del sistema'); }
    events.sort((a, b) => a[0].localeCompare(b[0]));
    r.events = events;
    r.cert_date = calif.fecha_certificacion ? isoToDmy(calif.fecha_certificacion) : null;
    r.last_graded = r.cert_date || (h && h.last_graded) || (pracDate ? isoToDmy(pracDate) : null);
    r.enrol_date = (h && h.enrol_date) || (cronoStart ? isoToDmy(cronoStart) : null);
    return r;
  }

  return { STATUS_LABELS, RECUP_GROUPS, parseReportHtml, fixMojibake, computeStatus, pyRound, schoolNumber, instNumber, levelFor, tipoCurso,
    califFirma, histToCalifNotas, recordFromSystem, certCandidates, bestCandidate, personKey, todayIso, MOD_BASICO, MOD_AVANZADO, norm, nameTokens, tokEq, recordKey, docIdFor, schoolIdFor,
    dmyToIso, isoToDmy, applyPeriod, toFirestoreDoc, fromFirestoreDoc, parseCertRows, matchCertificates };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = RepCore;

// ---------------------------------------------------------------
// 2. ESTADO, DATOS EN VIVO, INTEGRACIÓN Y CERTIFICADOS (Firestore)
// ---------------------------------------------------------------
// El reporte se CALCULA en cada render a partir de db.estudiantes, db.calificaciones,
// db.escuelas y db.cronogramas (en tiempo real). La colección "historico" solo aporta
// el archivo de logs de Moodle (recorrido de cada alumno) y la nota final de Moodle.
const REP = {
  all: [], hist: new Map(), certs: [], loaded: false, loading: false, error: null,
  tab: 'resumen', excluded: new Set(), charts: {}, monthYear: null, tiposSchool: 'all',
  recupGroup: 'all', recupSchool: 'all', linking: null, certFilter: { q: '', school: 'all', year: 'all', estado: 'all' },
  periodInit: false, renderTimer: null
};
const REP_STATUS_COLORS = {
  certificado: '#059669', aprob_previo: '#0d9488', puede_recuperar_teo: '#2563eb', teo_pendiente: '#a855f7',
  debe_rendir_prac: '#eab308', puede_recuperar_prac: '#f97316', sin_chance_teo: '#e11d48', sin_chance_prac: '#9f1239',
  no_participo: '#94a3b8'
};
const REP_SIN_FECHA = 'Sin Fecha en Logs';

const repCanSee = () => typeof currentRole !== 'undefined' && (currentRole === 'coordinador' || currentRole === 'veedor');
const repCanEdit = () => typeof currentRole !== 'undefined' && currentRole === 'coordinador';
const repFs = () => (typeof dbFs !== 'undefined' && dbFs && typeof isFirebaseConnected !== 'undefined' && isFirebaseConnected) ? dbFs : null;
const repToast = m => (typeof showToast === 'function' ? showToast(m) : console.log(m));
const repDb = () => (typeof db !== 'undefined' && db) ? db : { estudiantes: [], calificaciones: {}, escuelas: [], cronogramas: [] };

// Archivo histórico de Moodle (logs) y registro de certificados: se leen una vez por sesión
async function repLoad(force = false) {
  if (REP.loading || (REP.loaded && !force)) return;
  const fs = repFs();
  if (!fs) { REP.error = 'No hay conexión con Firebase. Reintentá en unos segundos.'; repRender(); return; }
  REP.loading = true; REP.error = null; repRender();
  try {
    const [hs, cs] = await Promise.all([fs.collection('historico').get(), fs.collection('certificados').get()]);
    const hist = new Map();
    hs.forEach(d => hist.set(d.id, RepCore.fromFirestoreDoc(d.id, d.data())));
    REP.hist = hist;
    const certs = [];
    cs.forEach(d => certs.push({ id: d.id, ...d.data() }));
    certs.sort((a, b) => String(a.codigo).localeCompare(String(b.codigo)));
    REP.certs = certs;
    REP.loaded = true;
  } catch (err) {
    console.error('Error cargando el archivo histórico:', err);
    REP.error = 'No se pudo leer el archivo histórico: ' + err.message;
  } finally {
    REP.loading = false;
    repRender();
  }
}

// Construye los registros del reporte con los datos actuales del sistema
function repBuild() {
  const D = repDb();
  const ctx = {
    esc: new Map((D.escuelas || []).filter(Boolean).map(e => [e.id, e])),
    cronos: new Map((D.cronogramas || []).filter(Boolean).map(c => [c.id, c])),
    hist: REP.hist
  };
  const all = (D.estudiantes || []).filter(e => e && e.id).map(e => RepCore.recordFromSystem(e, (D.calificaciones || {})[e.id], ctx));
  all.sort((a, b) => String(a.inst).localeCompare(String(b.inst)) || String(a.last_name).localeCompare(String(b.last_name)));
  all.forEach((s, i) => { s._i = i; });
  REP.all = all;
  repApplyPeriod();
}

// Registros del archivo histórico que todavía no están cargados como alumnos del sistema
function repPendingHist() {
  const linked = new Set((repDb().estudiantes || []).map(e => e && e.historico_id).filter(Boolean));
  return [...REP.hist.values()].filter(h => !linked.has(h._doc));
}

async function repCommitInBatches(writes, label) {
  const fs = repFs();
  const CHUNK = 400;
  for (let i = 0; i < writes.length; i += CHUNK) {
    const batch = fs.batch();
    writes.slice(i, i + CHUNK).forEach(w => batch.set(fs.collection(w.col).doc(w.id), w.data, { merge: true }));
    await batch.commit();
    repToast(`☁️ ${label}: ${Math.min(i + CHUNK, writes.length)} de ${writes.length} guardados...`);
  }
}

function repPickFile(accept) {
  return new Promise(resolve => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = accept;
    inp.onchange = () => resolve(inp.files && inp.files[0] ? inp.files[0] : null);
    inp.click();
  });
}

function repNewCalif(estId) {
  return {
    estudiante_id: estId,
    notas_teorico: { neumatica: null, electroneumatica: null, plc: null },
    rec_teorico: { neumatica: null, electroneumatica: null, plc: null },
    promedio_teorico: null, teorico_aprobado: false, notas_practico: null, rec_practico: null,
    acreditado: false, comentarios_mapa: '', num_certificado: '', fecha_certificacion: '', mapa_docentes: {}
  };
}
function repRecalc(calif) {
  if (typeof calcularEstadoEstudiante !== 'function') return null;
  const r = calcularEstadoEstudiante(calif.notas_teorico, calif.notas_practico, calif.rec_teorico, calif.rec_practico);
  calif.promedio_teorico = r.promedioTeorico;
  calif.teorico_aprobado = r.teoricoAprobado;
  calif.acreditado = r.acreditado;
  calif.estado_calculado = r.estado;
  return r.estado;
}
const repBlank = v => v === null || v === undefined || v === '';

// ---- Escuelas faltantes ----
// Número de escuela (ET2 -> "2") de un alumno, por su registro histórico o su curso
function repEstSchoolNumber(e) {
  const h = e.historico_id && REP.hist.get(e.historico_id);
  if (h) return RepCore.instNumber(h.inst);
  const m = /^ET(\d+)\b/.exec(String(e.curso_nivel || ''));
  return m ? m[1] : null;
}
const REP_CITY = { 1: 'Campana', 2: 'Zárate', 4: 'Zárate' };
function repNewSchool(id, n) {
  return {
    id, nombre: `ET${n} de ${REP_CITY[n] || 'Zárate'}`, direccion: '',
    contacto_enlace: { nombre: '', email: '', telefono: '' }, transporte_coordinado: false,
    comedor_default: { desayuno: false, almuerzo: false, merienda: false }, turnos_habilitados: ['Mañana', 'Tarde'],
    creado_en: new Date().toISOString(), restaurada: true
  };
}
// Escuelas que faltan: (a) alumnos cuya escuela ya no está en la lista y
// (b) instituciones del histórico sin escuela con ese número
function repMissingSchools() {
  const D = repDb();
  const escs = D.escuelas || [];
  if (!escs.length) return [];
  const ids = new Set(escs.map(e => e && e.id));
  const out = new Map();
  (D.estudiantes || []).forEach(e => {
    if (!e || !e.escuela_id || ids.has(e.escuela_id)) return;
    const o = out.get(e.escuela_id) || { id: e.escuela_id, n: null, alumnos: 0 };
    o.alumnos++; o.n = o.n || repEstSchoolNumber(e);
    out.set(e.escuela_id, o);
  });
  const nums = new Set(escs.map(e => RepCore.schoolNumber(e)).concat([...out.values()].map(o => o.n)));
  repPendingHist().forEach(h => {
    const n = RepCore.instNumber(h.inst);
    if (!n || nums.has(n)) return;
    const id = 'est' + n;
    const o = out.get(id) || { id, n, alumnos: 0, pendientes: 0 };
    o.pendientes = (o.pendientes || 0) + 1;
    out.set(id, o);
  });
  return [...out.values()].filter(o => o.n);
}
// Aviso en Gestión Escuelas cuando falta una escuela que tiene alumnos o histórico
function repSchoolsBanner() {
  const el = document.getElementById('schools-missing-banner');
  if (!el) return;
  if (!repCanEdit()) { el.classList.add('hidden'); return; }
  if (!REP.loaded && !REP.loading && repFs()) { repLoad().then(() => repSchoolsBanner()).catch(() => {}); }
  const miss = repMissingSchools();
  el.classList.toggle('hidden', !miss.length);
  if (miss.length) el.innerHTML = `<b>⚠️ Falta${miss.length > 1 ? 'n' : ''} escuela${miss.length > 1 ? 's' : ''}: ${miss.map(o => `ET${o.n} de ${REP_CITY[o.n] || 'Zárate'} (${(o.alumnos || 0) + (o.pendientes || 0)} alumnos/cursos)`).join(', ')}.</b>
    Sus alumnos están en el sistema pero la escuela no figura en la lista.
    <button onclick="repRestoreSchools()" class="ml-2 mt-2 md:mt-0 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold">Restaurar escuela${miss.length > 1 ? 's' : ''} y alumnos</button>`;
}
async function repRestoreSchools() {
  if (!repCanEdit()) return;
  const fs = repFs(); if (!fs) return repToast('⚠️ Sin conexión con Firebase.');
  await repLoad();
  const miss = repMissingSchools();
  if (!miss.length) return repToast('✅ No falta ninguna escuela.');
  if (!confirm('Se van a crear estas escuelas con sus alumnos:\n\n' + miss.map(o => `• ET${o.n} de ${REP_CITY[o.n] || 'Zárate'}: ${o.alumnos ? o.alumnos + ' alumnos ya cargados' : ''}${o.pendientes ? (o.alumnos ? ', ' : '') + o.pendientes + ' registros del histórico' : ''}`).join('\n') + '\n\nDespués podés editar nombre, dirección y administrador en Gestión Escuelas. ¿Continuar?')) return;
  const D = repDb();
  try {
    const batch = fs.batch();
    miss.forEach(o => {
      const esc = repNewSchool(o.id, o.n);
      if (!D.escuelas.some(e => e.id === esc.id)) D.escuelas.push(esc);
      batch.set(fs.collection('escuelas').doc(esc.id), esc, { merge: true });
    });
    await batch.commit();
    if (typeof saveDB === 'function') saveDB();
    repToast(`🏫 ${miss.length} escuela(s) restaurada(s).`);
    if (typeof renderAll === 'function') renderAll();
    if (repPendingHist().length) await repIntegrateHistorico(); else repRender();
  } catch (err) { repToast('⚠️ No se pudo guardar: ' + err.message); }
}

// Carga cada registro del archivo histórico como alumno del sistema (con sus notas y su
// certificado), en la escuela que corresponde. Si el alumno ya estaba cargado en el ciclo
// actual se lo vincula sin duplicarlo y solo se completan las notas vacías.
async function repIntegrateHistorico() {
  if (!repCanEdit()) return repToast('⚠️ Solo el Coordinador General puede hacer esta operación.');
  if (!repFs()) return repToast('⚠️ Sin conexión con Firebase.');
  await repLoad();
  const D = repDb();
  const pending = repPendingHist();
  if (!pending.length) return repToast('✅ Todo el histórico ya está integrado al sistema.');

  // Escuela del sistema para cada institución del histórico (por número: EET N 2 -> ET2)
  const nums = [...new Set(pending.map(h => RepCore.instNumber(h.inst)))];
  const schoolOf = {};
  const missing = [];
  nums.forEach(n => {
    const cands = (D.escuelas || []).filter(e => e && RepCore.schoolNumber(e) === n);
    if (cands.length === 1) schoolOf[n] = cands[0]; else missing.push(`${pending.find(h => RepCore.instNumber(h.inst) === n).inst} (${cands.length ? 'hay más de una escuela con ese número' : 'no hay ninguna escuela con ese número'})`);
  });
  if (missing.length && repMissingSchools().length) return repRestoreSchools();
  if (missing.length) return alert('No se pudo asignar escuela para:\n- ' + missing.join('\n- ') + '\n\nRevisá en Gestión Escuelas que cada escuela tenga su número en el nombre (ej. "Técnica 2 (Zárate)").');

  const key = (a, n) => RepCore.nameTokens(`${a} ${n}`).sort().join(' ');
  const cronos = new Map((D.cronogramas || []).map(c => [c.id, c]));
  const curTipo = e => RepCore.tipoCurso(cronos.get(e.comision_id) ? cronos.get(e.comision_id).curso : e.curso_nivel);
  const curYear = e => { const c = cronos.get(e.comision_id); const f = c && (c.fecha_inicio || ((c.clases || [])[0] || {}).fecha); return e.ciclo || (f ? parseInt(f.slice(0, 4), 10) : new Date().getFullYear()); };
  const plan = pending.map(h => {
    const esc = schoolOf[RepCore.instNumber(h.inst)];
    const dni = (/^(\d{7,9})@/.exec(h.email || '') || [])[1] || '';
    const hk = key(h.last_name, h.first_name);
    const tipo = RepCore.tipoCurso(h.level);
    const cands = (D.estudiantes || []).filter(e => e && e.origen !== 'historico' && !e.historico_id && e.escuela_id === esc.id &&
      curYear(e) === h.year && curTipo(e) === tipo &&
      ((dni && String(e.DNI || '').replace(/\D/g, '') === dni) || key(e.apellido, e.nombre) === hk));
    return { h, esc, dni, match: cands.length === 1 ? cands[0] : null };
  });
  const merged = plan.filter(p => p.match).length;
  const bySchool = {};
  plan.forEach(p => { bySchool[p.esc.nombre] = (bySchool[p.esc.nombre] || 0) + 1; });
  if (!confirm(`Integrar ${pending.length} registros históricos al sistema:\n\n` +
    Object.entries(bySchool).map(([n, c]) => `• ${n}: ${c} alumnos/cursos`).join('\n') +
    `\n\n${merged} ya estaban cargados en el ciclo actual (se vinculan y solo se completan notas vacías).\n${pending.length - merged} se agregan como alumnos históricos con sus notas.\nLos certificados vinculados se cargan en la planilla de cada alumno.\n\n¿Continuar?`)) return;

  const now = new Date().toISOString();
  const estWrites = [], califWrites = [];
  const estByHist = new Map();
  plan.forEach(({ h, esc, dni, match }) => {
    const notas = RepCore.histToCalifNotas(h);
    let est, calif;
    if (match) {
      est = match;
      est.historico_id = h._doc;
      if (h.id) est.moodle_id = h.id;
      if (!est.correo && h.email) est.correo = h.email;
      calif = D.calificaciones[est.id] || repNewCalif(est.id);
      ['neumatica', 'electroneumatica', 'plc'].forEach(f => {
        calif.notas_teorico = calif.notas_teorico || {}; calif.rec_teorico = calif.rec_teorico || {};
        if (repBlank(calif.notas_teorico[f])) calif.notas_teorico[f] = notas.notas_teorico[f];
        if (repBlank(calif.rec_teorico[f])) calif.rec_teorico[f] = notas.rec_teorico[f];
      });
      if (repBlank(calif.notas_practico)) calif.notas_practico = notas.notas_practico;
      if (repBlank(calif.rec_practico)) calif.rec_practico = notas.rec_practico;
      if (notas.rec_practico_usado) calif.rec_practico_usado = true;
      estWrites.push({ col: 'estudiantes', id: est.id, data: { historico_id: est.historico_id, moodle_id: est.moodle_id || '', correo: est.correo || '' } });
    } else {
      const id = 'hist_' + h._doc;
      est = {
        id, nombre: h.first_name || '', apellido: h.last_name || '', DNI: dni ? parseInt(dni, 10) : '', correo: h.email || '',
        escuela_id: esc.id, comision_id: `hist_${esc.id}_${h.year}_${RepCore.tipoCurso(h.level)}`, turno: '',
        origen: 'historico', historico_id: h._doc, moodle_id: h.id || '', ciclo: h.year, curso_nivel: h.level,
        asistencia_porcentaje: null, asistencia_dias: [], estado_acreditacion: 'Pendiente', creado_en: now
      };
      calif = Object.assign(repNewCalif(id), notas);
      if (!D.estudiantes.some(e => e.id === id)) D.estudiantes.push(est);
    }
    calif.historico_firma = RepCore.califFirma(notas);
    est.estado_acreditacion = repRecalc(calif) || est.estado_acreditacion;
    D.calificaciones[est.id] = calif;
    estByHist.set(h._doc, est.id);
    if (!match) estWrites.push({ col: 'estudiantes', id: est.id, data: est });
    else estWrites[estWrites.length - 1].data.estado_acreditacion = est.estado_acreditacion;
  });

  // Certificados ya vinculados al histórico -> planilla del alumno
  const certWrites = [];
  let certsCargados = 0, certsConflicto = 0;
  REP.certs.forEach(c => {
    const estId = c.estudiante_id || (c.historico_id && estByHist.get(c.historico_id));
    if (!estId) return;
    const calif = D.calificaciones[estId] || (D.calificaciones[estId] = repNewCalif(estId));
    if (repBlank(calif.num_certificado)) { calif.num_certificado = c.codigo; certsCargados++; }
    else if (calif.num_certificado !== c.codigo) { certsConflicto++; return; }
    if (repBlank(calif.fecha_certificacion) && c.fecha) calif.fecha_certificacion = c.fecha;
    c.estudiante_id = estId;
    certWrites.push({ col: 'certificados', id: c.id, data: { estudiante_id: estId } });
  });
  const touched = new Set(plan.map(p => estByHist.get(p.h._doc)).concat(certWrites.map(w => w.data.estudiante_id)));
  touched.forEach(id => califWrites.push({ col: 'calificaciones', id, data: JSON.parse(JSON.stringify(D.calificaciones[id])) }));

  try {
    if (typeof saveDB === 'function') saveDB();
    await repCommitInBatches(estWrites, 'Alumnos');
    await repCommitInBatches(califWrites, 'Notas');
    if (certWrites.length) await repCommitInBatches(certWrites, 'Certificados');
    repToast(`✅ Histórico integrado: ${pending.length - merged} alumnos agregados, ${merged} vinculados, ${certsCargados} certificados cargados${certsConflicto ? ` (${certsConflicto} con otro código ya cargado, sin cambios)` : ''}.`);
    if (typeof renderAll === 'function') renderAll();
    repRender();
  } catch (err) {
    console.error(err);
    repToast('⚠️ Error al guardar en Firestore: ' + err.message + '. Podés volver a ejecutar la integración: no duplica alumnos.');
  }
}

function repExcelDateToIso(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && typeof XLSX !== 'undefined') {
    const d = XLSX.SSF.parse_date_code(v);
    if (d) return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

// Excel de códigos de certificación -> se vincula con los alumnos del sistema y se carga en su planilla
async function repImportCertificates() {
  if (!repCanEdit()) return repToast('⚠️ Solo el Coordinador General puede importar datos.');
  if (!repFs()) return repToast('⚠️ Sin conexión con Firebase.');
  if (typeof XLSX === 'undefined') return repToast('⚠️ No se cargó la librería de Excel.');
  await repLoad();
  repBuild();
  const file = await repPickFile('.xlsx,.xls');
  if (!file) return;
  let certs;
  try {
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    certs = RepCore.parseCertRows(XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' }), repExcelDateToIso);
  } catch (err) { return repToast('⚠️ ' + err.message); }
  if (!certs.length) return repToast('⚠️ El Excel no tiene certificados.');

  const D = repDb();
  const prev = new Map(REP.certs.map(c => [c.codigo, c]));
  // Códigos ya cargados en la planilla de algún alumno: se respetan
  const califByCode = new Map();
  Object.entries(D.calificaciones || {}).forEach(([id, c]) => { if (c && c.num_certificado) califByCode.set(c.num_certificado, id); });
  const matched = RepCore.matchCertificates(certs, REP.all, s => s._doc, s => s._key).map(c => {
    const p = prev.get(c.codigo);
    if (califByCode.has(c.codigo)) return { ...c, estudiante_id: califByCode.get(c.codigo), motivo: '', vinculo: (p && p.vinculo) || 'planilla' };
    if (p && p.vinculo === 'manual' && p.estudiante_id) return { ...c, estudiante_id: p.estudiante_id, motivo: '', vinculo: 'manual' };
    return { ...c, estudiante_id: c.historico_id, vinculo: c.historico_id ? 'auto' : 'ninguno' };
  });
  const ok = matched.filter(c => c.estudiante_id).length;
  if (!confirm(`Excel: ${certs.length} certificados.\nVinculados a un alumno del sistema: ${ok}.\nSin vincular: ${certs.length - ok} (quedan registrados y se vinculan a mano en la pestaña Certificados).\n\n¿Guardar?`)) return;

  const now = new Date().toISOString();
  const writes = [];
  let conflicts = 0;
  const touched = new Set();
  matched.forEach(c => {
    writes.push({ col: 'certificados', id: c.codigo.replace(/\//g, '-'), data: {
      codigo: c.codigo, nombre: c.nombre, fecha: c.fecha || null, fila_excel: c.fila,
      estudiante_id: c.estudiante_id || null, vinculo: c.vinculo, motivo: c.motivo || '', actualizado_en: now } });
    if (!c.estudiante_id) return;
    const calif = D.calificaciones[c.estudiante_id] || (D.calificaciones[c.estudiante_id] = repNewCalif(c.estudiante_id));
    if (repBlank(calif.num_certificado)) { calif.num_certificado = c.codigo; touched.add(c.estudiante_id); }
    else if (calif.num_certificado !== c.codigo) { conflicts++; return; }
    if (repBlank(calif.fecha_certificacion) && c.fecha) { calif.fecha_certificacion = c.fecha; touched.add(c.estudiante_id); }
  });
  touched.forEach(id => writes.push({ col: 'calificaciones', id, data: JSON.parse(JSON.stringify(D.calificaciones[id])) }));
  try {
    if (typeof saveDB === 'function') saveDB();
    await repCommitInBatches(writes, 'Certificados');
    repToast(`✅ ${certs.length} certificados registrados (${ok} vinculados${conflicts ? `, ${conflicts} alumnos ya tenían otro código y no se modificaron` : ''}).`);
    await repLoad(true);
    repSetTab('certificados');
  } catch (err) {
    console.error(err);
    repToast('⚠️ Error al guardar en Firestore: ' + err.message);
  }
}

// Vincula (o desvincula) un código con un alumno: queda cargado en su planilla de notas
async function repLinkCert(codigo, estId) {
  if (!repCanEdit()) return;
  const fs = repFs(); if (!fs) return repToast('⚠️ Sin conexión con Firebase.');
  const D = repDb();
  const cert = REP.certs.find(c => c.codigo === codigo) || { id: codigo.replace(/\//g, '-'), codigo, nombre: '', fecha: null };
  const prevId = repCertStudentId(cert);
  if (estId) {
    const cur = D.calificaciones[estId];
    if (cur && cur.num_certificado && cur.num_certificado !== codigo && !confirm(`Ese alumno ya tiene el código ${cur.num_certificado}. ¿Reemplazarlo por ${codigo}?`)) return;
  }
  try {
    const batch = fs.batch();
    if (prevId && prevId !== estId && D.calificaciones[prevId] && D.calificaciones[prevId].num_certificado === codigo) {
      D.calificaciones[prevId].num_certificado = '';
      batch.set(fs.collection('calificaciones').doc(prevId), { num_certificado: '' }, { merge: true });
    }
    if (estId) {
      const calif = D.calificaciones[estId] || (D.calificaciones[estId] = repNewCalif(estId));
      calif.num_certificado = codigo;
      if (repBlank(calif.fecha_certificacion) && cert.fecha) calif.fecha_certificacion = cert.fecha;
      batch.set(fs.collection('calificaciones').doc(estId), JSON.parse(JSON.stringify(calif)), { merge: true });
    }
    const upd = { estudiante_id: estId || null, vinculo: estId ? 'manual' : 'ninguno', motivo: '', actualizado_en: new Date().toISOString() };
    if (REP.certs.includes(cert)) batch.set(fs.collection('certificados').doc(cert.id), upd, { merge: true });
    await batch.commit();
    Object.assign(cert, upd);
    if (typeof saveDB === 'function') saveDB();
    REP.linking = null;
    repToast(estId ? `🔗 ${codigo} cargado en la planilla del alumno.` : `${codigo} desvinculado.`);
    repRender();
  } catch (err) { repToast('⚠️ No se pudo guardar: ' + err.message); }
}

// Sugerencias para un certificado: alumnos/cursos que podrían ser, con el motivo
// (los códigos son de 2025-2026: pesa el año en que el alumno rindió el práctico).
function repCertSuggest(c, limit = 3) {
  const free = REP.all.filter(s => !s.cert_code || s.cert_code === c.codigo);
  const cs = RepCore.certCandidates(c, free);
  const cy = String(c.fecha || '').slice(0, 4);
  const sameYear = r => String(r.last_graded || '').slice(-4) === cy;
  const seen = new Set();
  return cs.filter(x => !seen.has(x.r._doc) && seen.add(x.r._doc)).slice(0, limit).map(x => ({
    ...x, conf: x.nameScore < 0.6 ? 'baja' : x.score >= 1.0 && x.r.is_certified && sameYear(x.r) ? 'alta' : 'media' }));
}

// Busca vínculo para todos los certificados sin alumno y aplica los de confianza alta/media
async function repAutoLinkCerts() {
  if (!repCanEdit()) return;
  const fs = repFs(); if (!fs) return repToast('⚠️ Sin conexión con Firebase.');
  repBuild();
  const pend = repCertRows().filter(r => !r.s && REP.certs.includes(r.c)).map(r => r.c)
    .sort((a, b) => String(a.codigo).localeCompare(String(b.codigo)));
  if (!pend.length) return repToast('✅ Todos los certificados ya están vinculados.');
  const free = REP.all.filter(s => !s.cert_code);
  const res = RepCore.matchCertificates(pend, free, s => s._doc, s => s._key);
  const byId = new Map(REP.all.map(s => [s._doc, s]));
  const ok = res.filter(c => c.historico_id);
  if (!ok.length) return repToast('No se encontraron vínculos seguros. Revisá las sugerencias de cada certificado.');
  const lines = ok.map(c => { const s = byId.get(c.historico_id); return `• ${c.codigo} ${c.nombre} → ${s.last_name}, ${s.first_name} (${s.inst}, ${s.level} ${s.year})${c.conf === 'alta' ? '' : ' [revisar]'}`; });
  if (!confirm(`Se encontraron ${ok.length} de ${pend.length} vínculos:\n\n${lines.join('\n')}\n\nSe cargará el código en la planilla de cada alumno. ¿Aplicar?`)) return;
  const D = repDb();
  const now = new Date().toISOString();
  try {
    const batch = fs.batch();
    ok.forEach(c => {
      const calif = D.calificaciones[c.historico_id] || (D.calificaciones[c.historico_id] = repNewCalif(c.historico_id));
      calif.num_certificado = c.codigo;
      if (repBlank(calif.fecha_certificacion) && c.fecha) calif.fecha_certificacion = c.fecha;
      batch.set(fs.collection('calificaciones').doc(c.historico_id), JSON.parse(JSON.stringify(calif)), { merge: true });
      const upd = { estudiante_id: c.historico_id, vinculo: 'auto', motivo: c.motivo || '', actualizado_en: now };
      batch.set(fs.collection('certificados').doc(c.id), upd, { merge: true });
      Object.assign(REP.certs.find(x => x.codigo === c.codigo), upd);
    });
    await batch.commit();
    if (typeof saveDB === 'function') saveDB();
    repToast(`🔗 ${ok.length} certificados vinculados.`);
    repRender();
  } catch (err) { repToast('⚠️ No se pudo guardar: ' + err.message); }
}

// Alumno del sistema al que corresponde un certificado del registro
function repCertStudentId(c) {
  const D = repDb();
  if (c.estudiante_id && (D.estudiantes || []).some(e => e && e.id === c.estudiante_id)) return c.estudiante_id;
  if (c.historico_id) { const e = (D.estudiantes || []).find(e => e && e.historico_id === c.historico_id); if (e) return e.id; }
  const hit = Object.entries(D.calificaciones || {}).find(([, cal]) => cal && cal.num_certificado === c.codigo);
  return hit ? hit[0] : null;
}

// ---------------------------------------------------------------
// 3. HELPERS DE RENDER
// ---------------------------------------------------------------
const rp$ = id => document.getElementById('rep-' + id);
const repEsc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const repPct = (a, b) => b ? (a / b * 100).toFixed(1) + '%' : '—';
const repFmt = v => (v === null || v === undefined) ? '—' : (Math.round(v * 10) / 10).toString();
const repAvg = arr => arr.length ? arr.reduce((x, y) => x + y, 0) / arr.length : null;
const repTookAny = s => s.n_tot !== null || s.e_tot !== null || s.p_tot !== null;
const repParticipated = s => s.status !== 'no_participo';
const repLabels = () => RepCore.STATUS_LABELS;
const repGroups = () => RepCore.RECUP_GROUPS;
const repModNames = list => { const ls = new Set(list.map(s => s.level)); return (ls.size === 1 && list.length) ? list[0].mod_names : ['Módulo 1', 'Módulo 2', 'Módulo 3']; };
const repBadge = code => `<span class="rep-badge" style="background:${REP_STATUS_COLORS[code] || '#64748b'}22;color:${REP_STATUS_COLORS[code] || '#64748b'}">${repEsc(repLabels()[code] || code)}</span>`;
const repYearSort = (a, b) => a === REP_SIN_FECHA ? 1 : b === REP_SIN_FECHA ? -1 : String(a).localeCompare(String(b));
const repCertCodes = s => s.cert_code || '';

function repDraw(id, config) {
  if (REP.charts[id]) REP.charts[id].destroy();
  const el = rp$(id); if (!el || typeof Chart === 'undefined') return;
  REP.charts[id] = new Chart(el.getContext('2d'), config);
}
function repDownloadCSV(head, rows, filename) {
  const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const csv = '﻿' + [head, ...rows].map(r => r.map(q).join(';')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = filename;
  a.click();
}
function repPrint() {
  document.body.classList.add('rep-print');
  Object.values(REP.charts).forEach(c => c.resize());
  window.print();
}
if (typeof window !== 'undefined') window.addEventListener('afterprint', () => document.body.classList.remove('rep-print'));

// ---------- filtros ----------
const repSchool = () => (rp$('school-select') ? rp$('school-select').value : 'all');
const repS = () => REP.all.filter(s => repSchool() === 'all' || s.inst === repSchool());
const repLevel = () => (rp$('level-select') ? rp$('level-select').value : 'Global');
const repView = () => (rp$('view-select') ? rp$('view-select').value : 'all');
const repByLevel = list => list.filter(s => repLevel() === 'Global' || s.level === repLevel());
function repByView(list) {
  const v = repView();
  if (v === 'period') return list.filter(s => s.active_in_period);
  if (v === 'all') return list;
  return list.filter(s => String(s.year) === v);
}
const repIsCert = s => repView() === 'period' ? s.cert_in_period : s.is_certified;
const repYears = () => [...new Set(repS().map(s => s.year))].sort(repYearSort);
const repPeriod = () => ({ from: RepCore.isoToDmy(rp$('from') && rp$('from').value), to: RepCore.isoToDmy(rp$('to') && rp$('to').value) });

// Período por defecto: 1° de enero del año en curso hasta hoy
function repInitPeriod() {
  if (REP.periodInit || !rp$('from')) return;
  REP.periodInit = true;
  if (!rp$('from').value) rp$('from').value = `${new Date().getFullYear()}-01-01`;
  if (!rp$('to').value) rp$('to').value = RepCore.todayIso();
}
function repApplyPeriod() {
  const f = rp$('from') && rp$('from').value, t = rp$('to') && rp$('to').value;
  if (f && t) RepCore.applyPeriod(REP.all, f, t);
}

function repPopulateFilters() {
  const keep = (el, val) => { if (el && [...el.options].some(o => o.value === val)) el.value = val; };
  const sSel = rp$('school-select'), lSel = rp$('level-select'), vSel = rp$('view-select');
  const sVal = sSel.value || 'all', lVal = lSel.value || 'Global', vVal = vSel.value || 'period';
  const insts = [...new Set(REP.all.map(s => s.inst))].sort();
  sSel.innerHTML = '<option value="all">Todas las escuelas</option>' + insts.map(n => `<option value="${repEsc(n)}">${repEsc(n)}</option>`).join('');
  keep(sSel, sVal);
  const levels = [...new Set(REP.all.map(s => s.level))].sort();
  lSel.innerHTML = '<option value="Global">Todos los cursos</option>' + levels.map(l => `<option value="${repEsc(l)}">${repEsc(l)}</option>`).join('');
  keep(lSel, lVal);
  const p = repPeriod();
  vSel.innerHTML = `<option value="period">Período ${repEsc(p.from)} – ${repEsc(p.to)}</option><option value="all">Todos los años</option>` +
    repYears().map(y => `<option value="${repEsc(y)}">${y === REP_SIN_FECHA ? repEsc(y) : 'Año ' + repEsc(y)}</option>`).join('');
  keep(vSel, vVal);
}

// ---------------------------------------------------------------
// 4. RENDER PRINCIPAL
// ---------------------------------------------------------------
function repSetTab(tab) {
  REP.tab = tab;
  document.querySelectorAll('#content-reportes .rep-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  repRender();
}

function renderReportes() {
  if (!repCanSee()) return;
  document.querySelectorAll('#content-reportes .rep-only-edit').forEach(el => el.classList.toggle('hidden', !repCanEdit()));
  if (!REP.loaded && !REP.loading) repLoad();
  repRender();
}
// Se llama desde renderAll(): cuando cambian alumnos/notas en Firestore el reporte se recalcula solo
function repScheduleRender() {
  const root = document.getElementById('content-reportes');
  if (!root || root.classList.contains('hidden')) return;
  const ae = document.activeElement;
  if (ae && root.contains(ae) && ae.tagName === 'INPUT' && ae.type !== 'date') return;
  clearTimeout(REP.renderTimer);
  REP.renderTimer = setTimeout(repRender, 400);
}

function repRender() {
  const root = document.getElementById('content-reportes');
  if (!root || root.classList.contains('hidden')) return;
  const status = rp$('status');
  const body = rp$('body');
  repInitPeriod();
  repBuild();
  const pend = REP.loaded ? repPendingHist().length : 0;
  const miss = REP.loaded ? repMissingSchools() : [];
  const banner = rp$('pending');
  if (banner) {
    banner.classList.toggle('hidden', !pend && !miss.length);
    if (miss.length) banner.innerHTML = `<b>Falta${miss.length > 1 ? 'n' : ''} en la lista de escuelas: ${miss.map(o => `ET${o.n} (${(o.alumnos || 0) + (o.pendientes || 0)} alumnos/cursos)`).join(', ')}.</b> ` +
      (repCanEdit() ? `<button onclick="repRestoreSchools()" class="ml-2 px-3 py-1 rounded-lg bg-amber-600 text-white text-xs font-semibold">Restaurar escuela${miss.length > 1 ? 's' : ''} y alumnos</button>` : 'El Coordinador General debe restaurarlas.');
    else if (pend) banner.innerHTML = `<b>${pend} registros del archivo histórico de Moodle todavía no están cargados como alumnos del sistema.</b> ` +
      (repCanEdit() ? `<button onclick="repIntegrateHistorico()" class="ml-2 px-3 py-1 rounded-lg bg-amber-600 text-white text-xs font-semibold">Integrar al sistema</button>` : 'El Coordinador General debe integrarlos.');
  }
  if (REP.error) { status.innerHTML = repEsc(REP.error); status.classList.remove('hidden'); }
  else if (REP.loading) { status.innerHTML = 'Cargando archivo histórico (recorrido de Moodle)...'; status.classList.remove('hidden'); }
  else status.classList.add('hidden');
  if (!REP.all.length) { body.classList.add('hidden'); if (!REP.loading && !REP.error) { status.innerHTML = 'Todavía no hay alumnos cargados en el sistema.'; status.classList.remove('hidden'); } return; }
  body.classList.remove('hidden');

  const nHist = REP.all.filter(s => s.origen === 'historico').length;
  rp$('subtitle').textContent = `Calculado en vivo · ${REP.all.length} alumnos/cursos (${REP.all.length - nHist} del ciclo actual, ${nHist} históricos) · ${REP.all.filter(s => s.cert_code).length} con código de certificado · actualizado ${new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}`;
  repPopulateFilters();

  const t = REP.tab;
  rp$('view-wrap').style.visibility = ['resumen', 'recup', 'tipos'].includes(t) ? 'visible' : 'hidden';
  rp$('level-wrap').style.visibility = ['tipos', 'certificados'].includes(t) ? 'hidden' : 'visible';
  rp$('period-wrap').style.visibility = ['resumen', 'recup', 'tipos', 'nomina'].includes(t) ? 'visible' : 'hidden';
  ['resumen', 'evolucion', 'nomina', 'tipos', 'recup', 'alumno', 'certificados'].forEach(x => rp$('tab-' + x).classList.toggle('hidden', x !== t));
  if (t === 'resumen') repRenderResumen();
  if (t === 'evolucion') repRenderEvolucion();
  if (t === 'nomina') repRenderNomina();
  if (t === 'tipos') repRenderTipos();
  if (t === 'recup') repRenderRecup();
  if (t === 'alumno') repRenderSearch();
  if (t === 'certificados') repRenderCerts();
}

// ---------- RESUMEN ----------
const repEffStatus = (s, periodMode) => (periodMode && s.status === 'certificado' && !s.cert_in_period) ? 'aprob_previo' : s.status;
function repSummarize(list, certFn, periodMode = false) {
  const part = list.filter(repParticipated);
  const st = {};
  Object.keys(repLabels()).forEach(k => st[k] = list.filter(s => repEffStatus(s, periodMode) === k).length);
  ['puede_recuperar_teo', 'teo_pendiente', 'debe_rendir_prac', 'puede_recuperar_prac', 'sin_chance_teo', 'sin_chance_prac'].forEach(k => st[k] = st[k] || 0);
  return {
    total: list.length, part: part.length, noPart: list.length - part.length,
    rindT: list.filter(repTookAny).length,
    compT: list.filter(s => s.n_tot !== null && s.e_tot !== null && s.p_tot !== null).length,
    aprobT: list.filter(s => s.passed_t).length,
    rindP: list.filter(s => s.passed_t && s.prac !== null).length,
    cert: list.filter(certFn).length,
    canPass: st.puede_recuperar_teo + st.teo_pendiente + st.debe_rendir_prac + st.puede_recuperar_prac,
    noChance: st.sin_chance_teo + st.sin_chance_prac,
    st
  };
}
function repKpi(title, value, sub, color) {
  return `<div class="rep-card p-5 border-t-4" style="border-color:${color}">
    <div class="text-xs font-semibold text-slate-500 uppercase tracking-wider">${title}</div>
    <div class="text-4xl font-bold mt-2" style="color:${color}">${value}</div>
    <div class="text-xs text-slate-500 mt-1">${sub}</div></div>`;
}
function repRenderResumen() {
  const LABELS = repLabels();
  const scoped = repByView(repByLevel(repS()));
  const active = scoped.filter(s => !REP.excluded.has(s.inst));
  const g = repSummarize(active, repIsCert, repView() === 'period');
  const v = repView();
  const P = repPeriod();
  rp$('scope-note').textContent = v === 'period'
    ? `Alumnos con actividad de evaluación (intentos, inscripción o práctica calificada) entre ${P.from} y ${P.to}. "Certificados" = práctica calificada en el período y curso aprobado.`
    : (v === 'all' ? 'Todos los alumnos de todos los años. "Certificados" = aprobaron teórico y práctico (cualquier fecha).'
      : `Alumnos inscriptos en ${v}. "Certificados" = aprobaron teórico y práctico.`);
  rp$('kpis').innerHTML =
    repKpi('Inscriptos', g.total, 'alumnos en la selección', '#0f172a') +
    repKpi('Participaron', g.part, `${repPct(g.part, g.total)} · ${g.noPart} no participaron`, '#2563eb') +
    repKpi('Aprobaron teórico', g.aprobT, `${repPct(g.aprobT, g.part)} de participantes · rindieron ${g.rindT}`, '#10b981') +
    repKpi('Pueden aprobar aún', g.canPass, `recup. teórico ${g.st.puede_recuperar_teo + g.st.teo_pendiente} · rendir práct. ${g.st.debe_rendir_prac} · recup. práct. ${g.st.puede_recuperar_prac}`, '#7c3aed') +
    repKpi('Sin posibilidad', g.noChance, `ya recuperaron: teórico ${g.st.sin_chance_teo} · práctico ${g.st.sin_chance_prac}`, '#e11d48') +
    repKpi(v === 'period' ? 'Certificados en período' : 'Certificados', g.cert, `${repPct(g.cert, g.part)} de participantes · ${repPct(g.cert, g.total)} de inscriptos`, '#d97706');

  repDraw('chart-funnel', {
    type: 'bar',
    data: { labels: ['Inscriptos', 'Participaron', 'Rindieron teórico', 'Completaron 3 módulos', 'Aprobaron teórico', 'Rindieron práctico', 'Certificados'],
      datasets: [{ data: [g.total, g.part, g.rindT, g.compT, g.aprobT, g.rindP, g.cert],
        backgroundColor: ['#0f172a', '#2563eb', '#3b82f6', '#60a5fa', '#10b981', '#f59e0b', '#d97706'], borderRadius: 4 }] },
    options: { indexAxis: 'y', responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false },
      tooltip: { callbacks: { label: c => `${c.raw} alumnos (${repPct(c.raw, g.total)} de inscriptos)` } } },
      scales: { x: { beginAtZero: true, ticks: { precision: 0 } } } }
  });

  const failCodes = ['no_participo', 'teo_pendiente', 'puede_recuperar_teo', 'sin_chance_teo', 'debe_rendir_prac', 'puede_recuperar_prac', 'sin_chance_prac'].concat(g.st.aprob_previo ? ['aprob_previo'] : []);
  repDraw('chart-status', {
    type: 'doughnut',
    data: { labels: failCodes.map(c => LABELS[c]), datasets: [{ data: failCodes.map(c => g.st[c] || 0), backgroundColor: failCodes.map(c => REP_STATUS_COLORS[c]) }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'right' } } }
  });

  const part = active.filter(repParticipated);
  const mods = repModNames(active).map((lbl, i) => [lbl, 'nep'[i] + '_tot', 'nep'[i] + '_rec']).map(([lbl, t, r]) => {
    const took = part.filter(s => s[t] !== null);
    const app = took.filter(s => s[t] >= 60);
    const fa = app.filter(s => s[r] === null).length;
    return { lbl, fa, rc: app.length - fa, fail: took.length - app.length, none: part.length - took.length };
  });
  repDraw('chart-modules', {
    type: 'bar',
    data: { labels: mods.map(m => m.lbl), datasets: [
      { label: 'Aprobó 1er intento', data: mods.map(m => m.fa), backgroundColor: '#10b981' },
      { label: 'Aprobó con recuperatorio', data: mods.map(m => m.rc), backgroundColor: '#3b82f6' },
      { label: 'Desaprobó', data: mods.map(m => m.fail), backgroundColor: '#e11d48' },
      { label: 'No rindió', data: mods.map(m => m.none), backgroundColor: '#cbd5e1' }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } },
      scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 } } } }
  });

  const reasons = {};
  active.filter(s => s.status !== 'certificado' && s.status !== 'no_participo')
    .forEach(s => s.reasons.forEach(r => { const k = r.replace(/\s*\(.*\)$/, ''); reasons[k] = (reasons[k] || 0) + 1; }));
  const rs = Object.entries(reasons).sort((a, b) => b[1] - a[1]);
  const maxR = rs.length ? rs[0][1] : 1;
  rp$('reasons-list').innerHTML = rs.length ? rs.map(([k, n]) => `
    <div><div class="flex justify-between"><span>${repEsc(k)}</span><span class="font-semibold">${n}</span></div>
    <div class="h-2 bg-slate-100 rounded"><div class="h-2 rounded bg-rose-500" style="width:${n / maxR * 100}%"></div></div></div>`).join('')
    : '<p class="text-slate-400">Sin desaprobados en la selección.</p>';

  const wg = part.filter(s => s.course_tot !== null);
  const bins = [[90, 101], [80, 90], [70, 80], [60, 70], [-1, 60]].map(([lo, hi]) => wg.filter(s => s.course_tot >= lo && s.course_tot < hi).length);
  repDraw('chart-grades', {
    type: 'doughnut',
    data: { labels: ['90-100', '80-89', '70-79', '60-69', '< 60'], datasets: [{ data: bins, backgroundColor: ['#059669', '#10b981', '#60a5fa', '#f59e0b', '#e11d48'] }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { boxWidth: 12 } } } }
  });

  const keys = ['n_tot', 'e_tot', 'p_tot', 'prac', 'course_tot'];
  const avgOf = grp => keys.map(k => { const a = repAvg(grp.filter(s => s[k] !== null).map(s => s[k])); return a === null ? 0 : +a.toFixed(1); });
  repDraw('chart-cohorts', {
    type: 'bar',
    data: { labels: repModNames(active).concat(['Práctica', 'Nota final']), datasets: [
      { label: 'Certificados', data: avgOf(part.filter(repIsCert)), backgroundColor: '#1e3a8a', borderRadius: 4 },
      { label: 'No certificados', data: avgOf(part.filter(s => !repIsCert(s))), backgroundColor: '#cbd5e1', borderRadius: 4 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } }, scales: { y: { min: 0, max: 100 } } }
  });

  const schools = {};
  scoped.forEach(s => (schools[s.inst] = schools[s.inst] || []).push(s));
  rp$('schools-tbody').innerHTML = Object.keys(schools).sort().map(name => {
    const x = repSummarize(schools[name], repIsCert, repView() === 'period');
    const ex = REP.excluded.has(name);
    const nota = repAvg(schools[name].filter(s => repParticipated(s) && s.course_tot !== null).map(s => s.course_tot));
    return `<tr class="${ex ? 'opacity-40 line-through' : ''}">
      <td class="px-3 py-2 font-semibold">${repEsc(name)}</td><td class="px-3 py-2 text-center">${x.total}</td>
      <td class="px-3 py-2 text-center">${x.part}</td><td class="px-3 py-2 text-center text-emerald-700">${x.aprobT}</td>
      <td class="px-3 py-2 text-center text-violet-700">${x.canPass}</td><td class="px-3 py-2 text-center text-rose-700">${x.noChance}</td>
      <td class="px-3 py-2 text-center text-amber-700 font-semibold">${x.cert} <span class="text-xs text-slate-400">(${repPct(x.cert, x.part)})</span></td>
      <td class="px-3 py-2 text-center">${repFmt(nota)}</td>
      <td class="px-3 py-2 text-center no-print"><button data-school="${repEsc(name)}" class="rep-toggle-school px-3 py-1 text-xs font-semibold rounded-lg ${ex ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}">${ex ? 'Activar' : 'Pausar'}</button></td></tr>`;
  }).join('');
  document.querySelectorAll('#content-reportes .rep-toggle-school').forEach(b => b.onclick = () => {
    const n = b.dataset.school; REP.excluded.has(n) ? REP.excluded.delete(n) : REP.excluded.add(n); repRender();
  });
}
function repSetAllSchools(on) {
  if (on) REP.excluded.clear(); else repByView(repByLevel(repS())).forEach(s => REP.excluded.add(s.inst));
  repRender();
}

// ---------- EVOLUCIÓN ----------
function repRenderEvolucion() {
  const list = repByLevel(repS());
  const ys = [...new Set(list.map(s => s.year))].sort(repYearSort);
  const rows = ys.map(y => ({ y, g: repSummarize(list.filter(s => s.year === y), s => s.is_certified) }));
  repDraw('chart-years', {
    data: { labels: rows.map(r => r.y), datasets: [
      { type: 'bar', label: 'Inscriptos', data: rows.map(r => r.g.total), backgroundColor: '#cbd5e1', yAxisID: 'y' },
      { type: 'bar', label: 'Participaron', data: rows.map(r => r.g.part), backgroundColor: '#3b82f6', yAxisID: 'y' },
      { type: 'bar', label: 'Aprobaron teórico', data: rows.map(r => r.g.aprobT), backgroundColor: '#10b981', yAxisID: 'y' },
      { type: 'bar', label: 'Certificados', data: rows.map(r => r.g.cert), backgroundColor: '#d97706', yAxisID: 'y' },
      { type: 'line', label: '% certificados s/ participantes', data: rows.map(r => r.g.part ? +(r.g.cert / r.g.part * 100).toFixed(1) : 0),
        borderColor: '#e11d48', backgroundColor: '#e11d48', yAxisID: 'y2', tension: .25 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } },
      onClick: (e, els) => { if (els.length && rows[els[0].index].y !== REP_SIN_FECHA) { REP.monthYear = String(rows[els[0].index].y); repRenderMonths(); rp$('chart-months').scrollIntoView({ behavior: 'smooth', block: 'center' }); } },
      scales: { y: { beginAtZero: true, ticks: { precision: 0 } }, y2: { position: 'right', min: 0, max: 100, grid: { drawOnChartArea: false }, ticks: { callback: v => v + '%' } } } }
  });
  repRenderMonths();
  const cols = ['Año', 'Inscriptos', 'Participaron', 'No particip.', 'Aprob. teórico', 'Puede recup. teórico', 'Teórico sin rendir', 'Debe rendir práct.', 'Puede recup. práct.', 'Sin posib. teórico', 'Sin posib. práct.', 'Certificados', '% Cert. s/ particip.'];
  const tot = repSummarize(list, s => s.is_certified);
  const line = (y, g, bold) => `<tr class="${bold ? 'font-bold bg-slate-100' : ''}"><td class="px-3 py-2">${repEsc(y)}</td>` +
    [g.total, g.part, g.noPart, g.aprobT, g.st.puede_recuperar_teo, g.st.teo_pendiente, g.st.debe_rendir_prac, g.st.puede_recuperar_prac, g.st.sin_chance_teo, g.st.sin_chance_prac, g.cert, repPct(g.cert, g.part)]
      .map(v => `<td class="px-3 py-2 text-center">${v}</td>`).join('') + '</tr>';
  rp$('years-table').innerHTML = `<thead><tr class="bg-slate-900 text-white text-xs uppercase">${cols.map(c => `<th class="px-3 py-2">${c}</th>`).join('')}</tr></thead>
    <tbody class="divide-y">${rows.map(r => line(r.y, r.g)).join('')}${line('TOTAL', tot, true)}</tbody>`;
}

const REP_MONTHS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
function repRenderMonths() {
  const list = repByLevel(repS());
  const ALL = REP.all;
  const metrics = [
    ['Inscripciones', '#94a3b8'], ['Rindieron evaluación teórica', '#3b82f6'], ['Rindieron recuperatorio teórico', '#a855f7'],
    ['Prácticas calificadas', '#f59e0b'], ['Certificados', '#059669']];
  const data = {};
  const add = (ym, m, s) => { ((data[ym] = data[ym] || metrics.map(() => new Set()))[m]).add(s._i); };
  list.forEach(s => {
    s.events.forEach(([stamp, label, ctx]) => {
      const ym = stamp.slice(0, 7);
      if (label === 'Inscripción al curso') add(ym, 0, s);
      else if (label === 'Intento enviado' && ctx.includes('Bloque de evaluación')) add(ym, 1, s);
      else if (label === 'Intento enviado' && ctx.includes('Recuperatorio') && !ctx.includes('Situaci')) add(ym, 2, s);
      else if (label === 'Práctica calificada') add(ym, 3, s);
    });
    if (s.is_certified && s.last_graded) { const [, m, y] = s.last_graded.split('/'); add(`${y}-${m}`, 4, s); }
  });
  const yearsAvail = [...new Set(Object.keys(data).map(k => k.slice(0, 4)))].sort();
  if (!yearsAvail.length) { rp$('months-table').innerHTML = '<tbody><tr><td class="text-slate-400">Sin actividad en los logs</td></tr></tbody>'; repDraw('chart-months', { type: 'bar', data: { labels: [], datasets: [] } }); return; }
  if (!REP.monthYear || !yearsAvail.includes(REP.monthYear)) REP.monthYear = yearsAvail[yearsAvail.length - 1];
  rp$('month-year').innerHTML = yearsAvail.map(y => `<option value="${y}" ${y === REP.monthYear ? 'selected' : ''}>${y}</option>`).join('');
  rp$('month-year').onchange = e => { REP.monthYear = e.target.value; repRenderMonths(); };

  const empty = metrics.map(() => new Set());
  const sets = REP_MONTHS.map((_, i) => data[`${REP.monthYear}-${String(i + 1).padStart(2, '0')}`] || empty);
  const counts = sets.map(ms => ms.map(x => x.size));
  const share = (set, fn) => set.size ? +([...set].filter(i => fn(ALL[i])).length / set.size * 100).toFixed(1) : null;
  const pctTeo = sets.map(ms => share(ms[1], s => s.passed_t));
  const pctRec = sets.map(ms => share(ms[2], s => s.passed_t));
  const pctPrac = sets.map(ms => ms[3].size ? +(Math.min(ms[4].size, ms[3].size) / ms[3].size * 100).toFixed(1) : null);
  let acc = 0;
  const seen = new Set();
  const cumCert = counts.map(c => (acc += c[4]));
  const pctCum = sets.map((ms, i) => { ms[1].forEach(x => seen.add(x)); return seen.size ? +(cumCert[i] / seen.size * 100).toFixed(1) : null; });

  const line = (label, values, color, dash) => ({ type: 'line', label, data: values, borderColor: color, backgroundColor: color, yAxisID: 'y2',
    tension: .25, spanGaps: true, borderWidth: 2.5, pointRadius: 4, borderDash: dash || [] });
  repDraw('chart-months', {
    data: { labels: REP_MONTHS, datasets: [
      line('% aprobó teórico (de quienes rindieron en el mes)', pctTeo, '#1d4ed8'),
      line('% aprobó práctica (de las calificadas en el mes)', pctPrac, '#d97706'),
      line('% certificados acumulado del año', pctCum, '#065f46', [6, 4])
    ].concat(metrics.map(([lbl, col], m) => ({ type: 'bar', label: lbl, data: counts.map(c => c[m]), backgroundColor: col + 'B3', yAxisID: 'y' }))) },
    options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { position: 'bottom' },
        tooltip: { callbacks: { label: c => c.dataset.yAxisID === 'y2' ? `${c.dataset.label}: ${c.raw === null ? '—' : c.raw + '%'}` : `${c.dataset.label}: ${c.raw}` } } },
      scales: { y: { beginAtZero: true, ticks: { precision: 0 }, title: { display: true, text: 'Alumnos' } },
        y2: { position: 'right', min: 0, max: 100, grid: { drawOnChartArea: false }, ticks: { callback: v => v + '%' }, title: { display: true, text: '%' } } } }
  });

  const union = m => { const u = new Set(); sets.forEach(ms => ms[m].forEach(x => u.add(x))); return u; };
  const yearSets = metrics.map((_, m) => union(m));
  const yearPct = [share(yearSets[1], s => s.passed_t), share(yearSets[2], s => s.passed_t),
    yearSets[3].size ? +(yearSets[4].size / yearSets[3].size * 100).toFixed(1) : null];
  const p = v => v === null ? '—' : v + '%';
  const th = t => `<th class="px-3 py-2">${t}</th>`;
  const td = (v, cls = '') => `<td class="px-3 py-1.5 text-center ${cls}">${v}</td>`;
  rp$('months-table').innerHTML = `<thead><tr class="bg-slate-900 text-white text-xs uppercase"><th class="px-3 py-2 text-left">Mes ${repEsc(REP.monthYear)}</th>
      ${metrics.map(([l]) => th(l)).join('')}${th('% aprobó teórico')}${th('% aprobó tras recuperatorio')}${th('% aprobó práctica')}${th('Cert. acumulados')}${th('% cert. acumulado')}</tr></thead>
    <tbody class="divide-y">${counts.map((c, i) => `<tr class="${c.some(v => v) ? '' : 'text-slate-300'}"><td class="px-3 py-1.5">${REP_MONTHS[i]}</td>
      ${c.map(v => td(v)).join('')}${td(p(pctTeo[i]), 'font-semibold text-blue-700')}${td(p(pctRec[i]), 'text-violet-700')}${td(p(pctPrac[i]), 'font-semibold text-amber-700')}
      ${td(cumCert[i])}${td(p(pctCum[i]), 'text-emerald-800')}</tr>`).join('')}
    <tr class="font-bold bg-slate-100"><td class="px-3 py-2">Total año (alumnos distintos)</td>${yearSets.map(u => td(u.size)).join('')}
      ${td(p(yearPct[0]))}${td(p(yearPct[1]))}${td(p(yearPct[2]))}${td(cumCert[11])}${td(p(pctCum[11]))}</tr></tbody>`;
}

// ---------- NÓMINA ----------
function repNominaList() {
  return repByLevel(repS()).filter(s => s.cert_in_period)
    .sort((a, b) => a.inst.localeCompare(b.inst) || a.level.localeCompare(b.level) || a.last_name.localeCompare(b.last_name) || a.first_name.localeCompare(b.first_name));
}
const repCertDate = s => s.cert_date || s.last_graded || '';
function repRenderNomina() {
  const list = repNominaList();
  const P = repPeriod();
  rp$('nomina-sub').textContent = `Período ${P.from} – ${P.to} · ${repLevel() === 'Global' ? 'Todos los cursos' : repLevel()} · ${list.length} aprobados`;
  const bySchool = {};
  list.forEach(s => (bySchool[s.inst] = bySchool[s.inst] || []).push(s));
  rp$('nomina-body').innerHTML = Object.keys(bySchool).length ? Object.entries(bySchool).map(([inst, ss]) => `
    <div class="rep-card p-6">
      <h4 class="font-bold text-lg">${repEsc(inst)} <span class="text-sm font-normal text-slate-500">— ${ss.length} aprobados</span></h4>
      <div class="overflow-x-auto mt-3"><table class="w-full text-sm">
        <thead><tr class="bg-slate-100 text-xs uppercase text-slate-600"><th class="px-3 py-2">#</th><th class="px-3 py-2 text-left">Curso</th>
          <th class="px-3 py-2 text-left">Apellido(s)</th><th class="px-3 py-2 text-left">Nombre</th><th class="px-3 py-2 text-left">N° ID</th>
          <th class="px-3 py-2 text-left">Correo</th><th class="px-3 py-2">Prom. teórico</th><th class="px-3 py-2">Práctica</th><th class="px-3 py-2">Nota final</th><th class="px-3 py-2">Fecha cert.</th><th class="px-3 py-2 text-left">Código cert.</th></tr></thead>
        <tbody class="divide-y">${ss.map((s, i) => `<tr><td class="px-3 py-1.5 text-center">${i + 1}</td><td class="px-3 py-1.5">${repEsc(s.level)}</td>
          <td class="px-3 py-1.5">${repEsc(s.last_name)}</td><td class="px-3 py-1.5">${repEsc(s.first_name)}</td><td class="px-3 py-1.5">${repEsc(s.id)}</td>
          <td class="px-3 py-1.5">${repEsc(s.email)}</td><td class="px-3 py-1.5 text-center">${repFmt(s.t_avg)}</td><td class="px-3 py-1.5 text-center">${repFmt(s.prac)}</td>
          <td class="px-3 py-1.5 text-center">${repFmt(s.course_tot)}</td><td class="px-3 py-1.5 text-center">${repEsc(repCertDate(s))}</td>
          <td class="px-3 py-1.5 font-mono text-xs">${repEsc(repCertCodes(s)) || '<span class="text-slate-400">—</span>'}</td></tr>`).join('')}</tbody>
      </table></div></div>`).join('')
    : '<div class="rep-card p-6 text-slate-500">No hay alumnos aprobados con la práctica calificada en el período.</div>';
}
function repDownloadNominaCSV() {
  const P = repPeriod();
  repDownloadCSV(['Institución', 'Curso', 'Apellido(s)', 'Nombre', 'N° ID', 'Correo', 'Prom. teórico', 'Práctica', 'Nota final', 'Fecha certificación', 'Código certificado'],
    repNominaList().map(s => [s.inst, s.level, s.last_name, s.first_name, s.id, s.email, repFmt(s.t_avg), repFmt(s.prac), repFmt(s.course_tot), repCertDate(s), repCertCodes(s)]),
    `nomina_aprobados_${P.from.replace(/\//g, '-')}_${P.to.replace(/\//g, '-')}.csv`);
}

// ---------- BÁSICO / AVANZADO ----------
const REP_TYPES = ['Básico', 'Avanzado'];
const repCtype = level => /avanzado/i.test(level) ? 'Avanzado' : 'Básico';
function repCursada(list, periodMode) {
  const out = {};
  REP_TYPES.forEach(t => {
    const g = list.filter(s => repCtype(s.level) === t);
    const n = f => new Set(g.filter(f).map(s => s._key)).size;
    out[t] = { cur: n(repParticipated), apr: n(s => periodMode ? s.cert_in_period : s.is_certified), ins: n(() => true) };
  });
  out.Total = { cur: out['Básico'].cur + out['Avanzado'].cur, apr: out['Básico'].apr + out['Avanzado'].apr, ins: out['Básico'].ins + out['Avanzado'].ins };
  return out;
}
function repCursadaHead(first) {
  return `<thead><tr class="bg-slate-900 text-white text-xs uppercase"><th class="px-3 py-2 text-left" rowspan="2">${first}</th>
    ${REP_TYPES.concat(['Total']).map(t => `<th class="px-3 py-2 border-l border-slate-700" colspan="3">${t}</th>`).join('')}</tr>
    <tr class="bg-slate-800 text-white text-xs">${REP_TYPES.concat(['Total']).map(() => '<th class="px-2 py-1 border-l border-slate-700">Cursaron</th><th class="px-2 py-1">Aprobados</th><th class="px-2 py-1">Inscriptos</th>').join('')}</tr></thead>`;
}
function repCursadaRow(label, c, bold) {
  return `<tr class="${bold ? 'font-bold bg-slate-100' : ''}"><td class="px-3 py-2 ${bold ? '' : 'font-semibold'}">${repEsc(label)}</td>` +
    REP_TYPES.concat(['Total']).map(t => `<td class="px-2 py-2 text-center border-l font-semibold ${t === 'Avanzado' ? 'text-violet-700' : t === 'Básico' ? 'text-blue-700' : ''}">${c[t].cur}</td>
      <td class="px-2 py-2 text-center text-emerald-700">${c[t].apr} <span class="text-xs text-slate-400">(${repPct(c[t].apr, c[t].cur)})</span></td><td class="px-2 py-2 text-center text-slate-500">${c[t].ins}</td>`).join('') + '</tr>';
}
function repRenderTipos() {
  const S = repS();
  const v = repView();
  const periodMode = v === 'period';
  const P = repPeriod();
  const scoped = repByView(S);
  rp$('tipos-note').textContent = 'Básico = ET1, ET2 y ET4 Básico · Avanzado = ET4 Avanzado. "Cursaron" = rindieron al menos una evaluación; se cuentan alumnos distintos. ' +
    (periodMode ? `Período ${P.from} – ${P.to}: alumnos con actividad de evaluación en el período; "Aprobados" = certificados en el período.`
      : v === 'all' ? 'Todos los años.' : `Alumnos inscriptos en ${v}.`);
  const tot = repCursada(scoped, periodMode);
  const colors = { 'Básico': '#2563eb', 'Avanzado': '#7c3aed', 'Total': '#0f172a' };
  rp$('tipos-kpis').innerHTML = REP_TYPES.concat(['Total']).map(t => `<div class="rep-card p-5 border-t-4" style="border-color:${colors[t]}">
      <div class="text-xs font-semibold text-slate-500 uppercase tracking-wider">Cursaron ${t === 'Total' ? 'en total' : t}</div>
      <div class="text-4xl font-bold mt-2" style="color:${colors[t]}">${tot[t].cur}</div>
      <div class="text-xs text-slate-500 mt-1">${tot[t].apr} aprobados (${repPct(tot[t].apr, tot[t].cur)}) · ${tot[t].ins} inscriptos</div></div>`).join('');

  const schools = [...new Set(scoped.map(s => s.inst))].sort();
  rp$('tipos-schools').innerHTML = repCursadaHead('Institución') + '<tbody class="divide-y">' +
    schools.map(inst => repCursadaRow(inst, repCursada(scoped.filter(s => s.inst === inst), periodMode))).join('') + repCursadaRow('TOTAL', tot, true) + '</tbody>';

  const ys = repYears();
  const rows = ys.map(y => ({ y, c: repCursada(S.filter(s => s.year === y), false) }));
  repDraw('chart-tipos', {
    data: { labels: ys, datasets: [
      { type: 'bar', label: 'Cursaron Básico', data: rows.map(r => r.c['Básico'].cur), backgroundColor: '#3b82f6' },
      { type: 'bar', label: 'Aprobaron Básico', data: rows.map(r => r.c['Básico'].apr), backgroundColor: '#93c5fd' },
      { type: 'bar', label: 'Cursaron Avanzado', data: rows.map(r => r.c['Avanzado'].cur), backgroundColor: '#7c3aed' },
      { type: 'bar', label: 'Aprobaron Avanzado', data: rows.map(r => r.c['Avanzado'].apr), backgroundColor: '#c4b5fd' }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } }
  });
  rp$('tipos-years').innerHTML = repCursadaHead('Año') + '<tbody class="divide-y">' + rows.map(r => repCursadaRow(r.y, r.c)).join('') + repCursadaRow('TOTAL', repCursada(S, false), true) + '</tbody>';

  const allSchools = [...new Set(S.map(s => s.inst))].sort();
  if (REP.tiposSchool !== 'all' && !allSchools.includes(REP.tiposSchool)) REP.tiposSchool = 'all';
  rp$('tipos-school').innerHTML = '<option value="all">Todas (una fila por escuela y año)</option>' + allSchools.map(n => `<option value="${repEsc(n)}" ${n === REP.tiposSchool ? 'selected' : ''}>${repEsc(n)}</option>`).join('');
  rp$('tipos-school').onchange = e => { REP.tiposSchool = e.target.value; repRenderTipos(); };
  const insts = REP.tiposSchool === 'all' ? allSchools : [REP.tiposSchool];
  rp$('tipos-school-years').innerHTML = repCursadaHead('Escuela / Año') + '<tbody class="divide-y">' + insts.map(inst => {
    const li = S.filter(s => s.inst === inst);
    return [...new Set(li.map(s => s.year))].sort((a, b) => String(a).localeCompare(String(b)))
      .map(y => repCursadaRow(`${inst} · ${y}`, repCursada(li.filter(s => s.year === y), false))).join('') + repCursadaRow(`${inst} · total`, repCursada(li, false), true);
  }).join('') + '</tbody>';
}

// ---------- RECUPERATORIOS ----------
function repRecupPopulation() {
  const codes = repGroups().map(g => g[0]);
  return repByView(repByLevel(repS())).filter(s => codes.includes(s.status));
}
function repModCell(s, k) {
  const v = s[k + '_tot'];
  if (v === null || v === undefined) return '<span class="text-slate-400">—</span>';
  const cls = v >= 60 ? 'text-emerald-700' : 'text-rose-700';
  return `<span class="${cls} font-semibold">${repFmt(v)}</span>${s[k + '_rec'] !== null && s[k + '_rec'] !== undefined ? '<span class="text-xs text-slate-400"> (rec.)</span>' : ''}`;
}
function repRenderRecup() {
  const GROUPS = repGroups();
  const pop = repRecupPopulation();
  const v = repView();
  const P = repPeriod();
  rp$('recup-note').textContent = (v === 'period' ? `Alumnos no aprobados con actividad entre ${P.from} y ${P.to}.` : 'Alumnos no aprobados de la selección.') +
    ' Cada examen teórico y el práctico pueden recuperarse una vez; el recuperatorio reemplaza la nota. Aprobación: cada módulo ≥ 60, promedio ≥ 70, práctico ≥ 70.';
  rp$('recup-kpis').innerHTML = GROUPS.map(([c, l]) => {
    const n = pop.filter(s => s.status === c).length;
    return `<button data-g="${c}" class="rep-recup-card rep-card p-4 text-left border-t-4 ${REP.recupGroup === c ? 'ring-2 ring-blue-500' : ''}" style="border-color:${REP_STATUS_COLORS[c]}">
      <div class="text-xs font-semibold text-slate-500 uppercase">${repEsc(l)}</div><div class="text-3xl font-bold mt-1" style="color:${REP_STATUS_COLORS[c]}">${n}</div></button>`;
  }).join('');
  document.querySelectorAll('#content-reportes .rep-recup-card').forEach(b => b.onclick = () => { REP.recupGroup = REP.recupGroup === b.dataset.g ? 'all' : b.dataset.g; repRenderRecup(); });

  const keys = [...new Set(pop.map(s => s.inst + '\u0001' + s.level))].sort();
  const cell = (n, c) => `<td class="px-3 py-2 text-center ${n ? 'font-semibold' : 'text-slate-300'}" style="${n ? 'color:' + REP_STATUS_COLORS[c] : ''}">${n}</td>`;
  rp$('recup-schools').innerHTML = `<thead><tr class="bg-slate-900 text-white text-xs uppercase"><th class="px-3 py-2 text-left">Institución</th><th class="px-3 py-2 text-left">Curso</th>
      ${GROUPS.map(g => `<th class="px-3 py-2">${repEsc(g[1])}</th>`).join('')}<th class="px-3 py-2">Total</th></tr></thead><tbody class="divide-y">` +
    keys.map(k => { const [inst, lvl] = k.split('\u0001'); const grp = pop.filter(s => s.inst === inst && s.level === lvl);
      return `<tr class="rep-clickable hover:bg-blue-50" data-school="${repEsc(inst)}"><td class="px-3 py-2 font-semibold">${repEsc(inst)}</td><td class="px-3 py-2">${repEsc(lvl)}</td>` +
        GROUPS.map(([c]) => cell(grp.filter(s => s.status === c).length, c)).join('') + `<td class="px-3 py-2 text-center font-bold">${grp.length}</td></tr>`; }).join('') +
    `<tr class="bg-slate-100 font-bold"><td class="px-3 py-2">TOTAL</td><td></td>${GROUPS.map(([c]) => `<td class="px-3 py-2 text-center">${pop.filter(s => s.status === c).length}</td>`).join('')}<td class="px-3 py-2 text-center">${pop.length}</td></tr></tbody>`;
  document.querySelectorAll('#rep-recup-schools tr[data-school]').forEach(tr => tr.onclick = () => { REP.recupSchool = tr.dataset.school; repRenderRecup(); });

  const schools = [...new Set(pop.map(s => s.inst))].sort();
  if (REP.recupSchool !== 'all' && !schools.includes(REP.recupSchool)) REP.recupSchool = 'all';
  rp$('recup-group').innerHTML = '<option value="all">Todas las situaciones</option>' + GROUPS.map(([c, l]) => `<option value="${c}" ${REP.recupGroup === c ? 'selected' : ''}>${repEsc(l)}</option>`).join('');
  rp$('recup-school').innerHTML = '<option value="all">Todas las escuelas</option>' + schools.map(n => `<option value="${repEsc(n)}" ${REP.recupSchool === n ? 'selected' : ''}>${repEsc(n)}</option>`).join('');
  rp$('recup-group').onchange = e => { REP.recupGroup = e.target.value; repRenderRecup(); };
  rp$('recup-school').onchange = e => { REP.recupSchool = e.target.value; repRenderRecup(); };

  const list = repRecupList();
  rp$('recup-list-title').textContent = `Alumnos (${list.length})`;
  rp$('recup-list').innerHTML = `<thead><tr class="bg-slate-100 text-xs uppercase text-slate-600"><th class="px-3 py-2 text-left">Alumno</th><th class="px-3 py-2 text-left">Escuela / Curso</th>
      <th class="px-3 py-2 text-left">Situación</th><th class="px-3 py-2">Mód. 1</th><th class="px-3 py-2">Mód. 2</th><th class="px-3 py-2">Mód. 3</th><th class="px-3 py-2">Prom.</th><th class="px-3 py-2">Práctica</th>
      <th class="px-3 py-2 text-left">Qué debe hacer</th></tr></thead><tbody class="divide-y">` +
    (list.map(s => `<tr class="rep-clickable hover:bg-blue-50 align-top" data-key="${repEsc(s._key)}">
      <td class="px-3 py-2 font-semibold">${repEsc(s.last_name)}, ${repEsc(s.first_name)}<div class="text-xs text-slate-400 font-normal">${repEsc(s.email)}</div></td>
      <td class="px-3 py-2">${repEsc(s.inst)}<div class="text-xs text-slate-400">${repEsc(s.level)}</div></td>
      <td class="px-3 py-2">${repBadge(s.status)}<div class="text-xs text-slate-500 mt-1">${s.reasons.map(repEsc).join('<br>')}</div></td>
      <td class="px-3 py-2 text-center">${repModCell(s, 'n')}</td><td class="px-3 py-2 text-center">${repModCell(s, 'e')}</td><td class="px-3 py-2 text-center">${repModCell(s, 'p')}</td>
      <td class="px-3 py-2 text-center">${repFmt(s.t_avg)}</td>
      <td class="px-3 py-2 text-center">${s.prac === null ? '—' : repFmt(s.prac) + (s.prac_rec_used ? '<span class="text-xs text-slate-400"> (rec.)</span>' : '')}</td>
      <td class="px-3 py-2">${s.to_recover.map(repEsc).join('<br>') || '—'}</td></tr>`).join('') || '<tr><td class="py-3 text-slate-400">Sin alumnos</td></tr>') + '</tbody>';
  document.querySelectorAll('#rep-recup-list tr[data-key]').forEach(tr => tr.onclick = () => { repSetTab('alumno'); repShowStudent(tr.dataset.key); });
}
function repRecupList() {
  const order = repGroups().map(g => g[0]);
  return repRecupPopulation().filter(s => (REP.recupGroup === 'all' || s.status === REP.recupGroup) && (REP.recupSchool === 'all' || s.inst === REP.recupSchool))
    .sort((a, b) => a.inst.localeCompare(b.inst) || order.indexOf(a.status) - order.indexOf(b.status) || a.level.localeCompare(b.level) || a.last_name.localeCompare(b.last_name));
}
function repDownloadRecupCSV() {
  const LABELS = repLabels();
  const yn = b => b ? 'Sí' : 'No';
  repDownloadCSV(['Institución', 'Curso', 'Apellido(s)', 'Nombre', 'N° ID', 'Correo', 'Situación', 'Módulo 1', 'Rec. 1', 'Módulo 2', 'Rec. 2', 'Módulo 3', 'Rec. 3', 'Promedio', 'Práctica', 'Rec. práctica', 'Qué debe hacer', 'Detalle'],
    repRecupList().map(s => [s.inst, s.level, s.last_name, s.first_name, s.id, s.email, LABELS[s.status],
      repFmt(s.n_tot), yn(s.n_rec !== null), repFmt(s.e_tot), yn(s.e_rec !== null), repFmt(s.p_tot), yn(s.p_rec !== null), repFmt(s.t_avg), repFmt(s.prac), yn(s.prac_rec_used),
      s.to_recover.join(', '), s.reasons.join(' · ')]), 'recuperatorios.csv');
}

// ---------- ALUMNO ----------
function repSearchHits(qRaw, limit) {
  const q = RepCore.norm(qRaw.trim());
  if (q.length < 2) return null;
  const terms = q.split(/\s+/);
  const hits = repS().filter(s => {
    const h = RepCore.norm([s.name, s.last_name + ' ' + s.first_name, s.email, s.id, s.inst, s.inst_excel, repCertCodes(s)].join(' '));
    return terms.every(t => h.includes(t));
  });
  const groups = {};
  hits.forEach(s => (groups[s._key] = groups[s._key] || []).push(s));
  return Object.values(groups).slice(0, limit);
}
function repRenderSearch() {
  const groups = repSearchHits(rp$('search').value, 60);
  if (!groups) { rp$('search-results').innerHTML = '<tbody><tr><td class="text-slate-400 py-2">Escribí al menos 2 letras…</td></tr></tbody>'; return; }
  rp$('search-results').innerHTML = `<thead><tr class="bg-slate-100 text-xs uppercase text-slate-600"><th class="px-3 py-2 text-left">Alumno</th><th class="px-3 py-2 text-left">Escuela</th><th class="px-3 py-2 text-left">Cursos y situación</th></tr></thead>
    <tbody class="divide-y">${groups.map(g => `<tr class="rep-clickable hover:bg-blue-50" data-key="${repEsc(g[0]._key)}">
      <td class="px-3 py-2 font-semibold">${repEsc(g[0].last_name)}, ${repEsc(g[0].first_name)}<div class="text-xs text-slate-400">${repEsc(g[0].email)}</div></td>
      <td class="px-3 py-2">${repEsc(g[0].inst)}</td>
      <td class="px-3 py-2 space-y-1">${g.map(s => `<div>${repEsc(s.level)} (${repEsc(s.year)}) ${repBadge(s.status)}${repCertCodes(s) ? ` <span class="rep-badge bg-amber-100 text-amber-800 font-mono">${repEsc(repCertCodes(s))}</span>` : ''}</div>`).join('')}</td></tr>`).join('')
      || '<tr><td class="text-slate-400 py-2">Sin resultados</td></tr>'}</tbody>`;
  document.querySelectorAll('#rep-search-results tr[data-key]').forEach(tr => tr.onclick = () => repShowStudent(tr.dataset.key));
}
function repModuleState(tot) { return (tot === null || tot === undefined) ? '<span class="text-slate-400">No rindió</span>' : tot >= 60 ? '<span class="text-emerald-700 font-semibold">Aprobado</span>' : '<span class="text-rose-700 font-semibold">Desaprobado</span>'; }
function repShowStudent(key) {
  const recs = REP.all.filter(s => s._key === key).sort((a, b) => String(a.year).localeCompare(String(b.year)));
  if (!recs.length) return;
  const p = recs[0];
  rp$('student-detail').innerHTML = `
    <div class="rep-card p-6">
      <div class="flex flex-col md:flex-row md:justify-between gap-2">
        <div><h3 class="text-2xl font-bold">${repEsc(p.last_name)}, ${repEsc(p.first_name)}</h3>
          <p class="text-sm text-slate-500">${repEsc(p.email)} · N° ID ${repEsc(p.id || '—')} · ${[...new Set(recs.map(r => r.inst))].map(repEsc).join(', ')}</p></div>
        <div class="text-sm text-slate-500">Recorrido: ${recs.map(r => repEsc(r.level) + ' (' + repEsc(r.year) + ')').join(' → ')}</div>
      </div>
    </div>` + recs.map(s => {
    return `
    <div class="rep-card p-6 space-y-4">
      <div class="flex flex-wrap items-center gap-3">
        <h4 class="text-lg font-bold">${repEsc(s.level)}</h4>${repBadge(s.status)}
        <span class="text-xs text-slate-500">Escuela: ${repEsc(s.inst)}${s.inst_excel && s.inst_excel !== s.inst ? ' (en Moodle figura: ' + repEsc(s.inst_excel) + ')' : ''}</span>
        ${s.cert_in_period ? '<span class="rep-badge bg-amber-100 text-amber-800">Certificado en el período</span>' : ''}
      </div>
      ${s.cert_code ? `<div class="bg-amber-50 border border-amber-200 text-amber-900 rounded-lg p-3 text-sm"><b>Código de certificación:</b> <span class="font-mono">${repEsc(s.cert_code)}</span> · Fecha: ${repEsc(RepCore.isoToDmy(s.cert_fecha) || '—')}</div>` : ''}
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
        <div><div class="text-slate-500 text-xs">Año (cohorte)</div><div class="font-semibold">${repEsc(s.year)}${s.comision ? ` · ${repEsc(s.comision)}` : (s.origen === 'historico' ? ' · histórico' : '')}</div></div>
        <div><div class="text-slate-500 text-xs">Inscripción</div><div class="font-semibold">${repEsc(s.enrol_date || '—')}</div></div>
        <div><div class="text-slate-500 text-xs">Práctica calificada</div><div class="font-semibold">${repEsc(s.last_graded || '—')}</div></div>
        <div><div class="text-slate-500 text-xs">Nota final del curso</div><div class="font-semibold">${repFmt(s.course_tot)}</div></div>
      </div>
      ${s.to_recover.length ? `<div class="bg-violet-50 text-violet-800 rounded-lg p-3 text-sm"><b>Qué debe hacer:</b> ${s.to_recover.map(repEsc).join(' · ')}</div>` : ''}
      ${s.reasons.length ? `<div class="bg-rose-50 text-rose-800 rounded-lg p-3 text-sm"><b>Situación:</b> ${s.reasons.map(repEsc).join(' · ')}</div>` : ''}
      <div class="overflow-x-auto"><table class="w-full text-sm">
        <thead><tr class="bg-slate-100 text-xs uppercase text-slate-600"><th class="px-3 py-2 text-left">Evaluación</th><th class="px-3 py-2">Bloque de evaluación</th><th class="px-3 py-2">Recuperatorio</th><th class="px-3 py-2">Total</th><th class="px-3 py-2">Estado</th></tr></thead>
        <tbody class="divide-y">
          ${s.mod_names.map((l, i) => [l, 'nep'[i]]).map(([l, k]) => `<tr><td class="px-3 py-1.5">${repEsc(l)}</td>
            <td class="px-3 py-1.5 text-center">${repFmt(s[k + '_eval'])}</td><td class="px-3 py-1.5 text-center">${repFmt(s[k + '_rec'])}</td>
            <td class="px-3 py-1.5 text-center font-semibold">${repFmt(s[k + '_tot'])}</td><td class="px-3 py-1.5 text-center">${repModuleState(s[k + '_tot'])}</td></tr>`).join('')}
          <tr class="bg-slate-50"><td class="px-3 py-1.5 font-semibold">Promedio teórico</td><td></td><td></td><td class="px-3 py-1.5 text-center font-semibold">${repFmt(s.t_avg)}</td>
            <td class="px-3 py-1.5 text-center">${s.passed_t ? '<span class="text-emerald-700 font-semibold">Aprobado</span>' : (repTookAny(s) ? '<span class="text-rose-700 font-semibold">No aprobado</span>' : '—')}</td></tr>
          <tr><td class="px-3 py-1.5 font-semibold">Práctica</td><td></td><td class="px-3 py-1.5 text-center">${s.prac_rec_used ? 'Usado' : '—'}</td><td class="px-3 py-1.5 text-center font-semibold">${repFmt(s.prac)}</td>
            <td class="px-3 py-1.5 text-center">${s.prac === null ? '<span class="text-slate-400">No rindió</span>' : s.prac >= 70 ? '<span class="text-emerald-700 font-semibold">Aprobado</span>' : '<span class="text-rose-700 font-semibold">Desaprobado</span>'}</td></tr>
        </tbody></table></div>
      <details ${s.events.length <= 15 ? 'open' : ''}><summary class="cursor-pointer font-semibold text-sm">Historial de evaluaciones (${s.events.length} eventos)</summary>
        <ol class="mt-3 border-l-2 border-slate-200 pl-4 space-y-1 text-sm">${s.events.map(e => `<li><span class="text-slate-400 font-mono text-xs">${repEsc(e[0].replace(/^(\d{4})-(\d{2})-(\d{2})/, '$3/$2/$1'))}</span> · <b>${repEsc(e[1])}</b> <span class="text-slate-500">${repEsc(e[2])}</span></li>`).join('') || '<li class="text-slate-400">Sin eventos en los logs</li>'}</ol>
      </details>
    </div>`;
  }).join('');
  rp$('student-detail').scrollIntoView({ behavior: 'smooth' });
}

// ---------- CERTIFICADOS ----------
// Registro de certificados + códigos cargados directamente en la planilla de notas
function repCertRows() {
  const byId = new Map(REP.all.map(s => [s._doc, s]));
  const rows = REP.certs.map(c => { const id = repCertStudentId(c); return { c, s: id ? byId.get(id) || null : null }; });
  const known = new Set(REP.certs.map(c => c.codigo));
  REP.all.filter(s => s.cert_code && !known.has(s.cert_code))
    .forEach(s => rows.push({ c: { codigo: s.cert_code, nombre: `${s.last_name}, ${s.first_name}`, fecha: s.cert_fecha || null, vinculo: 'planilla', motivo: '' }, s }));
  return rows.sort((a, b) => String(a.c.codigo).localeCompare(String(b.c.codigo)));
}
function repCertList() {
  const f = REP.certFilter;
  const terms = RepCore.norm(f.q.trim()).split(/\s+/).filter(Boolean);
  return repCertRows().filter(({ c, s }) => {
    if (f.school !== 'all' && (s ? s.inst : '') !== f.school) return false;
    if (f.year !== 'all' && String(c.fecha || '').slice(0, 4) !== f.year) return false;
    if (f.estado === 'vinculado' && !s) return false;
    if (f.estado === 'sin' && s) return false;
    if (f.estado === 'revisar' && !(s && c.motivo)) return false;
    if (repSchool() !== 'all' && (!s || s.inst !== repSchool())) return false;
    if (terms.length) {
      const h = RepCore.norm([c.codigo, c.nombre, s ? `${s.last_name} ${s.first_name} ${s.email} ${s.id}` : ''].join(' '));
      if (!terms.every(t => h.includes(t))) return false;
    }
    return true;
  });
}
function repRenderCerts() {
  const f = REP.certFilter;
  const all = repCertRows();
  const linked = all.filter(r => r.s).length;
  rp$('cert-kpis').innerHTML =
    repKpi('Certificados registrados', all.length, 'códigos de certificación en el sistema', '#d97706') +
    repKpi('Cargados en la planilla de un alumno', linked, `${repPct(linked, all.length)} del total`, '#059669') +
    repKpi('Sin vincular', all.length - linked, 'vincular a mano con el botón Vincular', '#e11d48');
  const insts = [...new Set(REP.all.map(s => s.inst))].sort();
  const years = [...new Set(all.map(r => String(r.c.fecha || '').slice(0, 4)).filter(Boolean))].sort();
  rp$('cert-school').innerHTML = '<option value="all">Todas las escuelas</option>' + insts.map(n => `<option value="${repEsc(n)}" ${f.school === n ? 'selected' : ''}>${repEsc(n)}</option>`).join('');
  rp$('cert-year').innerHTML = '<option value="all">Todos los años</option>' + years.map(y => `<option value="${y}" ${f.year === y ? 'selected' : ''}>${y}</option>`).join('');
  rp$('cert-estado').value = f.estado;

  const list = repCertList();
  const edit = repCanEdit();
  rp$('cert-title').textContent = `Certificados (${list.length})`;
  rp$('cert-table').innerHTML = `<thead><tr class="bg-slate-100 text-xs uppercase text-slate-600"><th class="px-3 py-2 text-left">Código</th><th class="px-3 py-2 text-left">Nombre (Excel)</th><th class="px-3 py-2">Fecha</th>
      <th class="px-3 py-2 text-left">Alumno vinculado</th><th class="px-3 py-2 text-left">Escuela / Curso</th>${edit ? '<th class="px-3 py-2 no-print">Acción</th>' : ''}</tr></thead><tbody class="divide-y">` +
    (list.map(({ c, s }) => {
      const row = `<tr class="align-top">
        <td class="px-3 py-2 font-mono text-xs font-semibold">${repEsc(c.codigo)}</td>
        <td class="px-3 py-2">${repEsc(c.nombre)}</td>
        <td class="px-3 py-2 text-center">${repEsc(RepCore.isoToDmy(c.fecha) || '—')}</td>
        <td class="px-3 py-2">${s ? `<a href="javascript:void(0)" class="text-blue-700 font-semibold hover:underline" data-show="${repEsc(s._key)}">${repEsc(s.last_name)}, ${repEsc(s.first_name)}</a>${c.vinculo === 'manual' ? ' <span class="rep-badge bg-slate-100 text-slate-600">manual</span>' : c.vinculo === 'planilla' ? ' <span class="rep-badge bg-slate-100 text-slate-600">planilla</span>' : ''}${c.motivo ? `<div class="text-xs text-amber-700">${repEsc(c.motivo)}</div>` : ''}`
          : `<span class="rep-badge bg-rose-100 text-rose-700">Sin vincular</span>${c.motivo ? `<div class="text-xs text-slate-500 mt-1">${repEsc(c.motivo)}</div>` : ''}`}</td>
        <td class="px-3 py-2">${s ? `${repEsc(s.inst)}<div class="text-xs text-slate-400">${repEsc(s.level)} (${repEsc(s.year)})${s.origen === 'historico' ? ' · histórico' : ''}</div>` : '—'}</td>
        ${edit ? `<td class="px-3 py-2 text-center no-print whitespace-nowrap"><button data-link="${repEsc(c.codigo)}" class="px-3 py-1 text-xs font-semibold rounded-lg bg-blue-100 text-blue-700">${s ? 'Cambiar' : 'Vincular'}</button>
          ${s ? `<button data-unlink="${repEsc(c.codigo)}" class="ml-1 px-3 py-1 text-xs font-semibold rounded-lg bg-rose-100 text-rose-700">Quitar</button>` : ''}</td>` : ''}</tr>`;
      const sug = (!s || c.motivo) && REP.linking !== c.codigo ? repCertSuggest(c).filter(x => !s || (x.r._doc !== s._doc && x.conf !== 'baja')) : [];
      const sugRow = sug.length ? `<tr class="bg-amber-50/60"><td></td><td colspan="${edit ? 5 : 4}" class="px-3 pb-3 pt-0">
        <div class="text-xs font-semibold text-slate-500 mb-1">${s ? 'Otras posibilidades' : 'Sugerencias'}:</div>
        ${sug.map(x => `<div class="flex flex-wrap items-center gap-2 text-sm py-0.5">
          <span class="rep-badge ${x.conf === 'alta' ? 'bg-emerald-100 text-emerald-700' : x.conf === 'media' ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-600'}">${x.conf}</span>
          <a href="javascript:void(0)" class="font-semibold text-blue-700 hover:underline" data-show="${repEsc(x.r._key)}">${repEsc(x.r.last_name)}, ${repEsc(x.r.first_name)}</a>
          <span class="text-slate-500">${repEsc(x.r.inst)} · ${repEsc(x.r.level)} (${repEsc(x.r.year)})</span> ${repBadge(x.r.status)}
          <span class="text-xs text-slate-500">${repEsc(x.why.join(' · '))}</span>
          ${edit ? `<button data-pick-sug="${repEsc(c.codigo)}" data-est="${repEsc(x.r._doc)}" class="px-2 py-0.5 text-xs font-semibold rounded-lg bg-blue-600 text-white no-print">Vincular</button>` : ''}
        </div>`).join('')}
        ${edit && s && c.motivo ? `<button data-confirm="${repEsc(c.codigo)}" data-est="${repEsc(s._doc)}" class="mt-1 px-2 py-0.5 text-xs font-semibold rounded-lg bg-emerald-600 text-white no-print">El vínculo actual es correcto</button>` : ''}
      </td></tr>` : (edit && s && c.motivo && REP.linking !== c.codigo ? `<tr class="bg-amber-50/60"><td></td><td colspan="5" class="px-3 pb-2 pt-0"><button data-confirm="${repEsc(c.codigo)}" data-est="${repEsc(s._doc)}" class="px-2 py-0.5 text-xs font-semibold rounded-lg bg-emerald-600 text-white no-print">El vínculo actual es correcto</button></td></tr>` : '');
      if (REP.linking !== c.codigo) return row + sugRow;
      return row + `<tr class="bg-blue-50 no-print"><td colspan="6" class="px-3 py-3">
        <div class="text-xs text-slate-600 mb-2">Buscá el alumno al que corresponde <b>${repEsc(c.codigo)}</b> (${repEsc(c.nombre)}):</div>
        <input id="rep-link-q" type="search" class="w-full border border-slate-300 rounded-lg px-3 py-1.5 text-sm" placeholder="Apellido, nombre, correo…" value="${repEsc(RepCore.nameTokens(c.nombre).slice(0, 1).join(' ').toLowerCase())}">
        <div id="rep-link-results" class="mt-2 space-y-1"></div></td></tr>`;
    }).join('') || '<tr><td class="py-3 text-slate-400">Sin certificados para los filtros elegidos</td></tr>') + '</tbody>';

  document.querySelectorAll('#rep-cert-table [data-show]').forEach(a => a.onclick = () => { repSetTab('alumno'); repShowStudent(a.dataset.show); });
  document.querySelectorAll('#rep-cert-table [data-link]').forEach(b => b.onclick = () => { REP.linking = REP.linking === b.dataset.link ? null : b.dataset.link; repRenderCerts(); });
  document.querySelectorAll('#rep-cert-table [data-pick-sug]').forEach(b => b.onclick = () => repLinkCert(b.dataset.pickSug, b.dataset.est));
  document.querySelectorAll('#rep-cert-table [data-confirm]').forEach(b => b.onclick = () => repLinkCert(b.dataset.confirm, b.dataset.est));
  document.querySelectorAll('#rep-cert-table [data-unlink]').forEach(b => b.onclick = () => { if (confirm('¿Quitar el vínculo de este certificado?')) repLinkCert(b.dataset.unlink, null); });
  const q = rp$('link-q');
  if (q) {
    const renderHits = () => {
      const groups = repSearchHits(q.value, 15) || [];
      rp$('link-results').innerHTML = groups.flat().map(s => `<button data-pick="${repEsc(s._doc)}" class="block w-full text-left px-3 py-1.5 rounded-lg bg-white hover:bg-blue-100 text-sm">
        <b>${repEsc(s.last_name)}, ${repEsc(s.first_name)}</b> · ${repEsc(s.inst)} · ${repEsc(s.level)} (${repEsc(s.year)}) ${repBadge(s.status)}</button>`).join('') || '<div class="text-xs text-slate-400">Sin resultados</div>';
      document.querySelectorAll('#rep-link-results [data-pick]').forEach(b => b.onclick = () => repLinkCert(REP.linking, b.dataset.pick));
    };
    q.oninput = renderHits;
    renderHits();
    q.focus();
  }
}
function repDownloadCertsCSV() {
  repDownloadCSV(['Código', 'Nombre (Excel)', 'Fecha', 'Apellido(s)', 'Nombre', 'Institución', 'Curso', 'Año', 'N° ID', 'Correo', 'Vínculo'],
    repCertList().map(({ c, s }) => [c.codigo, c.nombre, RepCore.isoToDmy(c.fecha), s ? s.last_name : '', s ? s.first_name : '', s ? s.inst : '', s ? s.level : '', s ? s.year : '', s ? s.id : '', s ? s.email : '', s ? c.vinculo : 'sin vincular']),
    'certificados.csv');
}

// ---------------------------------------------------------------
// 5. EVENTOS DE LA SECCIÓN
// ---------------------------------------------------------------
function repBindUI() {
  const root = document.getElementById('content-reportes');
  if (!root || root.dataset.bound) return;
  root.dataset.bound = '1';
  root.querySelectorAll('.rep-tab').forEach(b => b.onclick = () => repSetTab(b.dataset.tab));
  ['school-select', 'level-select', 'view-select'].forEach(id => rp$(id).onchange = () => repRender());
  ['from', 'to'].forEach(id => rp$(id).onchange = () => { repApplyPeriod(); repRender(); });
  rp$('search').oninput = repRenderSearch;
  rp$('cert-q').oninput = e => { REP.certFilter.q = e.target.value; repRenderCerts(); };
  rp$('cert-school').onchange = e => { REP.certFilter.school = e.target.value; repRenderCerts(); };
  rp$('cert-year').onchange = e => { REP.certFilter.year = e.target.value; repRenderCerts(); };
  rp$('cert-estado').onchange = e => { REP.certFilter.estado = e.target.value; repRenderCerts(); };
}
if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', repBindUI);
