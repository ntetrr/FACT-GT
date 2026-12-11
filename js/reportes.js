// =================================================================
// FESTO GT - REPORTES HISTÓRICOS DE CERTIFICACIÓN
// Réplica del "Dashboard de Certificaciones" (reporte_dashboard.html) dentro
// del sistema, alimentada desde Firestore:
//   historico/{id}            -> un documento por alumno y curso (notas, estado, logs)
//   historico_meta/reporte    -> metadatos del último reporte importado
//   certificados/{codigo}     -> códigos de certificación y alumno vinculado
// Los datos NO viven en el repositorio: el coordinador los importa desde
// el propio sistema (archivo del reporte y Excel de certificados).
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

  // Vincula cada certificado con el registro (alumno + curso) del histórico.
  // Devuelve [{...cert, historico_id|null, motivo}]
  function matchCertificates(certs, records) {
    const people = new Map();
    records.forEach(s => {
      const k = recordKey(s);
      if (!people.has(k)) people.set(k, []);
      people.get(k).push(s);
    });
    const plist = [...people.entries()].map(([k, recs]) => {
      const p = recs[0];
      return { k, recs, all: nameTokens(`${p.last_name} ${p.first_name}`), last: nameTokens(p.last_name),
        full: nameTokens(`${p.last_name} ${p.first_name}`).sort().join(' '), hasId: !!p.id,
        cert: recs.some(r => r.is_certified) };
    });
    const used = new Set();
    return certs.map(cert => {
      const ct = nameTokens(cert.nombre);
      if (!ct.length) return { ...cert, historico_id: null, motivo: 'Nombre vacío' };
      let best = 0, cands = [];
      plist.forEach(p => {
        if (!ct.some(t => p.last.some(x => tokEq(t, x)))) return;
        const hit = ct.filter(t => p.all.some(x => tokEq(t, x))).length / ct.length;
        if (hit > best + 1e-9) { best = hit; cands = [p]; } else if (Math.abs(hit - best) < 1e-9) cands.push(p);
      });
      const notes = [];
      if (best < 0.66 || !cands.length) {
        // Segunda pasada: nombre y apellido cargados al revés en Moodle (todas las palabras coinciden)
        cands = plist.filter(p => ct.length >= 2 && ct.every(t => p.all.some(x => tokEq(t, x))));
        if (!cands.length) return { ...cert, historico_id: null, motivo: 'No se encontró en el histórico' };
        best = 1;
        notes.push('en el histórico el nombre y el apellido están invertidos');
      }
      if (new Set(cands.map(p => p.full)).size > 1) notes.push('había otro alumno con nombre parecido');
      if (cands.length > 1 && cands.some(p => p.cert)) cands = cands.filter(p => p.cert);
      if (cands.length > 1 && cands.some(p => p.hasId)) cands = cands.filter(p => p.hasId);
      if (cands.length > 1 && new Set(cands.map(p => p.full)).size > 1) {
        return { ...cert, historico_id: null, motivo: 'Varios alumnos posibles: ' + cands.map(p => `${p.recs[0].name} (${p.recs[0].inst})`).join(' / ') };
      }
      const recs = cands.flatMap(p => p.recs);
      const year = cert.fecha ? parseInt(cert.fecha.slice(0, 4), 10) : null;
      const certRecs = recs.filter(r => r.is_certified);
      const pool = certRecs.filter(r => !used.has(docIdFor(r)));
      const pickFrom = pool.length ? pool : (certRecs.length ? certRecs : recs);
      const byYear = [...pickFrom].sort((a, b) => String(a.year).localeCompare(String(b.year)) || /avanzado/i.test(a.level) - /avanzado/i.test(b.level));
      let pick = year ? byYear.find(r => r.year === year) : null;
      if (!pick && year) pick = [...byYear].reverse().find(r => typeof r.year === 'number' && r.year <= year);
      if (!pick) pick = byYear[0];
      const id = docIdFor(pick);
      used.add(id);
      if (!pick.is_certified) notes.push(`en el histórico figura como "${STATUS_LABELS[pick.status] || pick.status}"`);
      if (year && pick.year !== year && recs.some(r => r.year === year)) notes.push(`el alumno también tiene un curso en ${year}`);
      return { ...cert, historico_id: id, motivo: notes.length ? 'Revisar: ' + notes.join('; ') : '' };
    });
  }

  return { STATUS_LABELS, RECUP_GROUPS, parseReportHtml, fixMojibake, norm, nameTokens, tokEq, recordKey, docIdFor, schoolIdFor,
    dmyToIso, isoToDmy, applyPeriod, toFirestoreDoc, fromFirestoreDoc, parseCertRows, matchCertificates };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = RepCore;

// ---------------------------------------------------------------
// 2. ESTADO, CARGA E IMPORTACIÓN (Firestore)
// ---------------------------------------------------------------
const REP = {
  all: [], meta: null, certs: [], loaded: false, loading: false, error: null,
  tab: 'resumen', excluded: new Set(), charts: {}, monthYear: null, tiposSchool: 'all',
  recupGroup: 'all', recupSchool: 'all', linking: null, certFilter: { q: '', school: 'all', year: 'all', estado: 'all' }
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

async function repLoad(force = false) {
  if (REP.loading || (REP.loaded && !force)) return;
  const fs = repFs();
  if (!fs) { REP.error = 'No hay conexión con Firebase. Reintentá en unos segundos.'; repRender(); return; }
  REP.loading = true; REP.error = null; repRender();
  try {
    const [hs, ms, cs] = await Promise.all([
      fs.collection('historico').get(),
      fs.collection('historico_meta').doc('reporte').get(),
      fs.collection('certificados').get()
    ]);
    const all = [];
    hs.forEach(d => all.push(RepCore.fromFirestoreDoc(d.id, d.data())));
    all.sort((a, b) => String(a.inst).localeCompare(String(b.inst)) || String(a.last_name).localeCompare(String(b.last_name)));
    all.forEach((s, i) => { s._i = i; s._key = RepCore.recordKey(s); });
    REP.all = all;
    REP.meta = ms.exists ? ms.data() : null;
    const certs = [];
    cs.forEach(d => certs.push({ id: d.id, ...d.data() }));
    certs.sort((a, b) => String(a.codigo).localeCompare(String(b.codigo)));
    REP.certs = certs;
    REP.loaded = true;
    repInitPeriod();
  } catch (err) {
    console.error('Error cargando reportes históricos:', err);
    REP.error = 'No se pudieron leer los datos históricos: ' + err.message;
  } finally {
    REP.loading = false;
    repRender();
  }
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

async function repImportReport() {
  if (!repCanEdit()) return repToast('⚠️ Solo el Coordinador General puede importar datos.');
  if (!repFs()) return repToast('⚠️ Sin conexión con Firebase.');
  const file = await repPickFile('.html,.htm');
  if (!file) return;
  let data;
  try { data = RepCore.parseReportHtml(await file.text()); }
  catch (err) { return repToast('⚠️ ' + err.message); }
  const n = data.students.length;
  if (!confirm(`Se van a cargar/actualizar ${n} registros históricos (alumno + curso) del reporte generado el ${data.generated || '—'}.\n\nLos registros que ya existan se actualizan; no se borra nada. ¿Continuar?`)) return;

  const now = new Date().toISOString();
  const seen = new Map();
  const writes = data.students.map(s => {
    let id = RepCore.docIdFor(s);
    const c = (seen.get(id) || 0) + 1; seen.set(id, c);
    if (c > 1) id = `${id}_${c}`;
    return { col: 'historico', id, data: RepCore.toFirestoreDoc(s, now) };
  });
  writes.push({ col: 'historico_meta', id: 'reporte', data: {
    generated: data.generated || '', period: data.period || {}, status_labels: data.status_labels || RepCore.STATUS_LABELS,
    recup_groups: (data.recup_groups || RepCore.RECUP_GROUPS).map(([code, label]) => ({ code, label })),
    total: n, archivo: file.name, importado_en: now, importado_por: (currentUser && currentUser.email) || ''
  } });
  try {
    await repCommitInBatches(writes, 'Histórico');
    repToast(`✅ Histórico importado: ${n} registros.`);
    await repLoad(true);
  } catch (err) {
    console.error(err);
    repToast('⚠️ Error al guardar en Firestore: ' + err.message + ' (revisá las reglas de seguridad para las colecciones historico / historico_meta).');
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

async function repImportCertificates() {
  if (!repCanEdit()) return repToast('⚠️ Solo el Coordinador General puede importar datos.');
  if (!repFs()) return repToast('⚠️ Sin conexión con Firebase.');
  if (typeof XLSX === 'undefined') return repToast('⚠️ No se cargó la librería de Excel.');
  await repLoad();
  if (!REP.all.length && !confirm('Todavía no hay histórico importado: los certificados quedarán registrados pero sin vincular a alumnos. ¿Continuar igual?')) return;
  const file = await repPickFile('.xlsx,.xls');
  if (!file) return;
  let certs;
  try {
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    certs = RepCore.parseCertRows(XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' }), repExcelDateToIso);
  } catch (err) { return repToast('⚠️ ' + err.message); }
  if (!certs.length) return repToast('⚠️ El Excel no tiene certificados.');

  // Los vínculos hechos a mano se respetan; el resto se calcula automáticamente
  const prev = new Map(REP.certs.map(c => [c.codigo, c]));
  const matched = RepCore.matchCertificates(certs, REP.all).map(c => {
    const p = prev.get(c.codigo);
    return (p && p.vinculo === 'manual') ? { ...c, historico_id: p.historico_id || null, motivo: '', vinculo: 'manual' } : { ...c, vinculo: c.historico_id ? 'auto' : 'ninguno' };
  });
  const dup = certs.length - new Set(certs.map(c => c.codigo)).size;
  const ok = matched.filter(c => c.historico_id).length;
  if (!confirm(`Excel: ${certs.length} certificados${dup ? ` (${dup} códigos repetidos)` : ''}.\nVinculados a un alumno del histórico: ${ok}.\nSin vincular: ${certs.length - ok} (quedan registrados y se pueden vincular a mano en la pestaña Certificados).\n\n¿Guardar en el sistema?`)) return;

  const now = new Date().toISOString();
  const byId = new Map(REP.all.map(s => [s._doc, s]));
  const writes = matched.map(c => {
    const s = c.historico_id ? byId.get(c.historico_id) : null;
    return { col: 'certificados', id: c.codigo.replace(/\//g, '-'), data: {
      codigo: c.codigo, nombre: c.nombre, fecha: c.fecha || null, fila_excel: c.fila,
      historico_id: c.historico_id || null, vinculo: c.vinculo, motivo: c.motivo || '',
      alumno: s ? `${s.last_name}, ${s.first_name}` : '', inst: s ? s.inst : '', escuela_id: s ? RepCore.schoolIdFor(s.inst) : null,
      level: s ? s.level : '', email: s ? s.email : '', actualizado_en: now
    } };
  });
  try {
    await repCommitInBatches(writes, 'Certificados');
    const filled = await repFillCurrentGrades(matched, byId);
    repToast(`✅ ${certs.length} certificados registrados (${ok} vinculados${filled ? `, ${filled} cargados en Calificaciones` : ''}).`);
    await repLoad(true);
    repSetTab('certificados');
  } catch (err) {
    console.error(err);
    repToast('⚠️ Error al guardar en Firestore: ' + err.message + ' (revisá las reglas de seguridad para la colección certificados).');
  }
}

// Completa N° y fecha de certificado en la planilla de Calificaciones de los alumnos
// del ciclo actual que coincidan sin ambigüedad (DNI o nombre). Nunca pisa un dato cargado.
async function repFillCurrentGrades(matched, byId) {
  if (typeof db === 'undefined' || !Array.isArray(db.estudiantes)) return 0;
  const key = t => RepCore.nameTokens(t).sort().join(' ');
  let filled = 0;
  for (const c of matched) {
    const s = c.historico_id ? byId.get(c.historico_id) : null;
    let cands = [];
    const dni = s && /^(\d{7,9})@/.exec(s.email || '');
    if (dni) cands = db.estudiantes.filter(e => String(e.DNI || '').replace(/\D/g, '') === dni[1]);
    if (!cands.length) {
      const k = key(s ? `${s.last_name} ${s.first_name}` : c.nombre);
      cands = db.estudiantes.filter(e => key(`${e.apellido} ${e.nombre}`) === k);
    }
    if (cands.length !== 1) continue;
    const est = cands[0];
    const calif = db.calificaciones && db.calificaciones[est.id];
    if (!calif || calif.num_certificado) continue;
    calif.num_certificado = c.codigo;
    if (!calif.fecha_certificacion && c.fecha) calif.fecha_certificacion = c.fecha;
    if (typeof syncToFirestore === 'function') await syncToFirestore('calificaciones', est.id, calif);
    filled++;
  }
  if (filled && typeof saveDB === 'function') saveDB();
  return filled;
}

async function repLinkCert(codigo, historicoId) {
  if (!repCanEdit()) return;
  const fs = repFs(); if (!fs) return repToast('⚠️ Sin conexión con Firebase.');
  const cert = REP.certs.find(c => c.codigo === codigo); if (!cert) return;
  const s = historicoId ? REP.all.find(x => x._doc === historicoId) : null;
  const upd = { historico_id: historicoId || null, vinculo: historicoId ? 'manual' : 'ninguno', motivo: '',
    alumno: s ? `${s.last_name}, ${s.first_name}` : '', inst: s ? s.inst : '', escuela_id: s ? RepCore.schoolIdFor(s.inst) : null,
    level: s ? s.level : '', email: s ? s.email : '', actualizado_en: new Date().toISOString() };
  try {
    await fs.collection('certificados').doc(cert.id).set(upd, { merge: true });
    Object.assign(cert, upd);
    REP.linking = null;
    repToast(historicoId ? `🔗 ${codigo} vinculado a ${upd.alumno}.` : `${codigo} desvinculado.`);
    repRender();
  } catch (err) { repToast('⚠️ No se pudo guardar: ' + err.message); }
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
const repLabels = () => (REP.meta && REP.meta.status_labels) || RepCore.STATUS_LABELS;
const repGroups = () => (REP.meta && Array.isArray(REP.meta.recup_groups) && REP.meta.recup_groups.length)
  ? REP.meta.recup_groups.map(g => Array.isArray(g) ? g : [g.code, g.label]) : RepCore.RECUP_GROUPS;
const repModNames = list => { const ls = new Set(list.map(s => s.level)); return (ls.size === 1 && list.length) ? list[0].mod_names : ['Módulo 1', 'Módulo 2', 'Módulo 3']; };
const repBadge = code => `<span class="rep-badge" style="background:${REP_STATUS_COLORS[code] || '#64748b'}22;color:${REP_STATUS_COLORS[code] || '#64748b'}">${repEsc(repLabels()[code] || code)}</span>`;
const repYearSort = (a, b) => a === REP_SIN_FECHA ? 1 : b === REP_SIN_FECHA ? -1 : String(a).localeCompare(String(b));
const repCertsOf = s => REP.certs.filter(c => c.historico_id === s._doc);
const repCertCodes = s => repCertsOf(s).map(c => c.codigo).join(', ');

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

function repInitPeriod() {
  const p = (REP.meta && REP.meta.period) || {};
  const today = new Date();
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (rp$('from') && !rp$('from').value) rp$('from').value = RepCore.dmyToIso(p.from) || `${today.getFullYear()}-01-01`;
  if (rp$('to') && !rp$('to').value) rp$('to').value = RepCore.dmyToIso(p.to) || iso(today);
  repApplyPeriod();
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
  if (!REP.loaded && !REP.loading) { repLoad(); return; }
  repRender();
}

function repRender() {
  const root = document.getElementById('content-reportes');
  if (!root || root.classList.contains('hidden')) return;
  const status = rp$('status');
  const body = rp$('body');
  if (REP.loading) { status.innerHTML = 'Cargando datos históricos...'; status.classList.remove('hidden'); body.classList.add('hidden'); return; }
  if (REP.error) { status.innerHTML = repEsc(REP.error); status.classList.remove('hidden'); body.classList.add('hidden'); return; }
  if (!REP.all.length && !REP.certs.length) {
    status.innerHTML = 'Todavía no hay datos históricos cargados.' + (repCanEdit()
      ? ' Usá <b>Importar reporte</b> para subir el archivo <i>reporte_dashboard.html</i> y luego <b>Importar certificados</b> para el Excel de códigos.'
      : ' El Coordinador General debe importarlos.');
    status.classList.remove('hidden'); body.classList.add('hidden'); return;
  }
  status.classList.add('hidden'); body.classList.remove('hidden');

  const m = REP.meta;
  rp$('subtitle').textContent = `${REP.all.length} registros · ${REP.certs.length} certificados` +
    (m ? ` · reporte generado ${m.generated || '—'} · importado ${String(m.importado_en || '').slice(0, 10).split('-').reverse().join('/')}` : '');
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
    const certs = repCertsOf(s);
    return `
    <div class="rep-card p-6 space-y-4">
      <div class="flex flex-wrap items-center gap-3">
        <h4 class="text-lg font-bold">${repEsc(s.level)}</h4>${repBadge(s.status)}
        <span class="text-xs text-slate-500">Escuela: ${repEsc(s.inst)}${s.inst_excel && s.inst_excel !== s.inst ? ' (en Moodle figura: ' + repEsc(s.inst_excel) + ')' : ''}</span>
        ${s.cert_in_period ? '<span class="rep-badge bg-amber-100 text-amber-800">Certificado en el período</span>' : ''}
      </div>
      ${certs.length ? `<div class="bg-amber-50 border border-amber-200 text-amber-900 rounded-lg p-3 text-sm">${certs.map(c => `<b>Código de certificación:</b> <span class="font-mono">${repEsc(c.codigo)}</span> · Fecha: ${repEsc(RepCore.isoToDmy(c.fecha) || '—')}`).join('<br>')}</div>` : ''}
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
        <div><div class="text-slate-500 text-xs">Año (cohorte)</div><div class="font-semibold">${repEsc(s.year)}</div></div>
        <div><div class="text-slate-500 text-xs">Inscripción</div><div class="font-semibold">${repEsc(s.enrol_date || '—')}</div></div>
        <div><div class="text-slate-500 text-xs">Práctica calificada</div><div class="font-semibold">${repEsc(s.last_graded || '—')}</div></div>
        <div><div class="text-slate-500 text-xs">Nota final del curso (Moodle)</div><div class="font-semibold">${repFmt(s.course_tot)}</div></div>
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
function repCertList() {
  const f = REP.certFilter;
  const byId = new Map(REP.all.map(s => [s._doc, s]));
  const terms = RepCore.norm(f.q.trim()).split(/\s+/).filter(Boolean);
  return REP.certs.map(c => ({ c, s: c.historico_id ? byId.get(c.historico_id) : null })).filter(({ c, s }) => {
    if (f.school !== 'all' && (s ? s.inst : '') !== f.school) return false;
    if (f.year !== 'all' && String(c.fecha || '').slice(0, 4) !== f.year) return false;
    if (f.estado === 'vinculado' && !s) return false;
    if (f.estado === 'sin' && s) return false;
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
  const byId = new Map(REP.all.map(s => [s._doc, s]));
  const linked = REP.certs.filter(c => c.historico_id && byId.has(c.historico_id)).length;
  rp$('cert-kpis').innerHTML =
    repKpi('Certificados registrados', REP.certs.length, 'códigos cargados en el sistema', '#d97706') +
    repKpi('Vinculados a un alumno', linked, `${repPct(linked, REP.certs.length)} del total`, '#059669') +
    repKpi('Sin vincular', REP.certs.length - linked, 'revisar y vincular a mano', '#e11d48');
  const insts = [...new Set(REP.all.map(s => s.inst))].sort();
  const years = [...new Set(REP.certs.map(c => String(c.fecha || '').slice(0, 4)).filter(Boolean))].sort();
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
        <td class="px-3 py-2">${s ? `<a href="javascript:void(0)" class="text-blue-700 font-semibold hover:underline" data-show="${repEsc(s._key)}">${repEsc(s.last_name)}, ${repEsc(s.first_name)}</a>${c.vinculo === 'manual' ? ' <span class="rep-badge bg-slate-100 text-slate-600">manual</span>' : ''}${c.motivo ? `<div class="text-xs text-amber-700">${repEsc(c.motivo)}</div>` : ''}`
          : `<span class="rep-badge bg-rose-100 text-rose-700">Sin vincular</span>${c.motivo ? `<div class="text-xs text-slate-500 mt-1">${repEsc(c.motivo)}</div>` : ''}`}</td>
        <td class="px-3 py-2">${s ? `${repEsc(s.inst)}<div class="text-xs text-slate-400">${repEsc(s.level)} (${repEsc(s.year)})</div>` : '—'}</td>
        ${edit ? `<td class="px-3 py-2 text-center no-print whitespace-nowrap"><button data-link="${repEsc(c.codigo)}" class="px-3 py-1 text-xs font-semibold rounded-lg bg-blue-100 text-blue-700">${s ? 'Cambiar' : 'Vincular'}</button>
          ${s ? `<button data-unlink="${repEsc(c.codigo)}" class="ml-1 px-3 py-1 text-xs font-semibold rounded-lg bg-rose-100 text-rose-700">Quitar</button>` : ''}</td>` : ''}</tr>`;
      if (REP.linking !== c.codigo) return row;
      return row + `<tr class="bg-blue-50 no-print"><td colspan="6" class="px-3 py-3">
        <div class="text-xs text-slate-600 mb-2">Buscá el alumno al que corresponde <b>${repEsc(c.codigo)}</b> (${repEsc(c.nombre)}):</div>
        <input id="rep-link-q" type="search" class="w-full border border-slate-300 rounded-lg px-3 py-1.5 text-sm" placeholder="Apellido, nombre, correo…" value="${repEsc(RepCore.nameTokens(c.nombre).slice(0, 1).join(' ').toLowerCase())}">
        <div id="rep-link-results" class="mt-2 space-y-1"></div></td></tr>`;
    }).join('') || '<tr><td class="py-3 text-slate-400">Sin certificados para los filtros elegidos</td></tr>') + '</tbody>';

  document.querySelectorAll('#rep-cert-table [data-show]').forEach(a => a.onclick = () => { repSetTab('alumno'); repShowStudent(a.dataset.show); });
  document.querySelectorAll('#rep-cert-table [data-link]').forEach(b => b.onclick = () => { REP.linking = REP.linking === b.dataset.link ? null : b.dataset.link; repRenderCerts(); });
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
