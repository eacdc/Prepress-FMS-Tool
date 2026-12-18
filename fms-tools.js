/**
 * Tooling tools for the Prepress FMS, kept in the Die Block portal.
 *
 * Each job picks the tools it needs for its segment (packaging: cutting die,
 * emboss block, foil block, positive and negative film, foil job work;
 * commercial and books: the commercial dies and blocks, films and foil job
 * work) and sets each to NA, Old or Required. A Required tool shows a
 * "Create PO" link that opens the Die Block portal's order form filled in from
 * the job. Ordered and Received are never set here: they follow the tool's POs
 * in the portal, and the portal writes the job's Tooling Die / Tooling Block
 * columns from them (dies in the Die column, every other tool in Block). Those
 * stay two separate values behind the page; on screen a job has one Tooling
 * cell that lists all its tools.
 *
 * script.js puts cells made by FmsTools.cellHtml() in its tables and calls
 * FmsTools.fill() after drawing them. Whenever the tool lists load (also when
 * the window gets the focus back from the portal's order form) the job's Die
 * and Block statuses worked out from its tools are sent out as the window
 * event 'fms-tools:columns' { '<source>:<fms_id>': { die, block } } (null: no
 * tool picked in that column), so script.js can redraw the Tooling status
 * without reloading the list.
 */
(function () {
  'use strict';

  const host = String(window.location.hostname || '').toLowerCase();
  const local = window.location.protocol === 'file:' || !host || host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const API = local ? 'http://localhost:3001/api/die-block' : 'https://cdcapi.onrender.com/api/die-block';
  const PORTAL = local ? 'http://localhost:5179' : 'https://cdc-die-block-portal.onrender.com';
  const DIE_TOOLS = new Set(['die', 'com_die']);
  const STATUS_TEXT = { na: 'NA', old: 'Old', required: 'Required', ordered: 'Ordered', received: 'Received' };
  // the table cells are narrow: short names, full ones on hover
  const SHORT_NAME = {
    die: 'Die', com_die: 'Die', emboss_block: 'Emboss', com_emboss: 'Emboss', foil_block: 'Foil block', com_foil: 'Foil block',
    film: '+ve film', neg_film: '-ve film', foil_work: 'Foil work',
  };
  const SHORT_STATUS = { na: 'NA', old: 'Old', required: 'Req.', ordered: 'Ordered', received: 'Recd.' };
  // a cell lists its tools in this order, not the order they were picked
  const ORDER = ['die', 'com_die', 'emboss_block', 'com_emboss', 'foil_block', 'com_foil', 'film', 'neg_film', 'foil_work'];
  const byOrder = (a, b) => ORDER.indexOf(a.tool_type) - ORDER.indexOf(b.tool_type);
  const cache = new Map(); // '<source>:<fms_id>' -> { offer, tools }
  // a column shows its least finished tool, the same rule the portal writes to the worklist with
  const RANK = ['required', 'ordered', 'received', 'old', 'na'];

  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const colOf = (toolType) => (DIE_TOOLS.has(toolType) ? 'die' : 'block');
  const keyOf = (info) => `${info.source}:${info.fms_id}`;
  const dateOnly = (v) => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  };

  function session() {
    try {
      return JSON.parse(localStorage.getItem('prepressFmsAuth') || 'null') || null;
    } catch (_) {
      return null;
    }
  }

  /** A row of the user-wise pending list. */
  function infoFromWorklist(item, segment) {
    const mongo = item.__SourceDB === 'MONGO_UNORDERED';
    return {
      source: item.__SourceDB, fms_id: mongo ? item.__MongoId : item.ID, segment: segment || '', site: item.__Site || '',
      job_no: item.Jobcardnumber || null, client: item.ClientName || null, mis: item.RefMISCode || null, job_name: item.JobName || null,
      executive: item.Executive || null, plan_date: dateOnly(item.ToolingPlanDate), remarks: item.ToolingRemarkText || null,
      ledgerid: item.ledgerid || null,
    };
  }

  /** A row of the main pending grid. */
  function infoFromEntry(entry, segment) {
    const raw = entry.__raw || {};
    const source = entry.__SourceDB || raw.__SourceDB;
    const mongo = source === 'MONGO_UNORDERED';
    return {
      source, fms_id: mongo ? (raw.__MongoId || entry.__MongoId || raw._id) : (raw.ArtworkProcessApprovalID || raw.ID), segment: segment || '',
      site: entry.__Site || raw.__Site || '', job_no: entry.pwoNo || entry.soNo || null,
      client: entry.clientName || null, mis: entry.refPCC || null, job_name: entry.jobName || null, executive: entry.executive || null,
      plan_date: dateOnly(entry.toolingBlanketPlan), remarks: entry.toolingRemark || null, ledgerid: raw.EmployeeID || null,
    };
  }

  /**
   * A job's Tooling cell. die, block: the two values from the worklist, shown
   * until the tools are loaded, and for a value that has no tool picked.
   */
  function cellHtml(info, { die = 'NA', block = 'NA', canEdit = false, showPo = true, attrs = '' } = {}) {
    const fallback = [['Die', die], ['Block', block]].filter(([, v]) => v && v !== 'NA').map(([k, v]) => `${k}: ${v}`).join(', ') || 'NA';
    if (!info || !info.source || !info.fms_id) return `<td ${attrs}>${esc(fallback)}</td>`;
    return `<td ${attrs} class="fms-tools-cell" data-fms="${esc(JSON.stringify(info))}" data-edit="${canEdit ? 1 : 0}" data-po="${showPo ? 1 : 0}" data-die="${esc(die)}" data-block="${esc(block)}">`
      + `<span class="fms-tools-muted">${esc(fallback)}</span></td>`;
  }

  async function send(method, path, body) {
    const res = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || data.error || `HTTP ${res.status}`);
    return data;
  }

  function cellInfo(td) {
    try {
      return JSON.parse(td.dataset.fms);
    } catch (_) {
      return null;
    }
  }

  /** The status of one tool, its POs, and Create PO while it has none. */
  function toolHtml(t, showPo, withName) {
    let html = withName ? `<span class="fms-tool-name">${esc(t.label)}</span> ` : '';
    html += `<span class="fms-tool-chip fms-chip-${esc(t.status)}">${STATUS_TEXT[t.status] || esc(t.status)}</span>`;
    for (const o of t.orders.filter((x) => x.status !== 'cancelled')) {
      html += ` <a class="fms-tool-po" href="${PORTAL}/orders/${encodeURIComponent(o.id)}" target="_blank" rel="noopener" title="Open the PO in the Die Block portal">${esc(o.order_code)}</a>`;
    }
    if (t.status === 'required' && showPo) {
      html += ` <a class="fms-tool-create" href="${PORTAL}/orders/new?fms=${encodeURIComponent(t.id)}" target="_blank" rel="noopener">Create PO</a>`;
    }
    return html;
  }

  /** One tool in a narrow table cell: name and status, then its PO numbers or Create PO. */
  function compactToolHtml(t, showPo) {
    const live = t.orders.filter((x) => x.status !== 'cancelled');
    let html = `<div class="fms-tool" title="${esc(t.label)}: ${STATUS_TEXT[t.status] || esc(t.status)}">`
      + `<span class="fms-tool-name">${esc(SHORT_NAME[t.tool_type] || t.label)}</span>`
      + `<span class="fms-tool-chip fms-chip-${esc(t.status)}">${SHORT_STATUS[t.status] || esc(t.status)}</span>`;
    const links = live.map((o) => `<a class="fms-tool-po" href="${PORTAL}/orders/${encodeURIComponent(o.id)}" target="_blank" rel="noopener" title="Open the PO in the Die Block portal">${esc(o.order_code)}</a>`);
    if (t.status === 'required' && showPo) {
      links.push(`<a class="fms-tool-create" href="${PORTAL}/orders/new?fms=${encodeURIComponent(t.id)}" target="_blank" rel="noopener" title="Create the PO in the Die Block portal">Create PO</a>`);
    }
    if (links.length) html += `<span class="fms-tool-links">${links.join(' ')}</span>`;
    return html + '</div>';
  }

  function renderCell(td) {
    const info = cellInfo(td);
    const data = info && cache.get(keyOf(info));
    if (!data) return;
    const lines = data.tools.filter((t) => t.set !== 'na').sort(byOrder).map((t) => compactToolHtml(t, td.dataset.po === '1'));
    // a status set in the worklist before the tools were kept: no tool tells which one it is
    for (const [column, name] of [['die', 'Die'], ['block', 'Block']]) {
      const value = td.dataset[column];
      if (value && value !== 'NA' && columnStatus(data.tools, column) === null) {
        lines.push(`<div class="fms-tools-muted">${name}: ${esc(value)} (tool not picked)</div>`);
      }
    }
    let html = lines.join('') || '<span class="fms-tools-muted">NA</span>';
    if (td.dataset.edit === '1') html += ` <button type="button" class="fms-tools-edit" title="Pick the tools this job needs">Tools…</button>`;
    td.innerHTML = html;
  }

  /** A job's Die or Block column from its tools; null when no tool of that column is picked. */
  function columnStatus(tools, column) {
    const statuses = tools.filter((t) => colOf(t.tool_type) === column).map((t) => t.status);
    if (!statuses.length) return null;
    return STATUS_TEXT[RANK.find((r) => statuses.includes(r)) || 'na'];
  }

  /** Tell script.js the Die / Block columns of these jobs (after the caller has drawn its rows). */
  function announce(keys) {
    const jobs = {};
    for (const k of keys) {
      const d = cache.get(k);
      if (d) jobs[k] = { die: columnStatus(d.tools, 'die'), block: columnStatus(d.tools, 'block') };
    }
    if (!Object.keys(jobs).length) return;
    setTimeout(() => window.dispatchEvent(new CustomEvent('fms-tools:columns', { detail: jobs })), 0);
  }

  function renderKey(key) {
    document.querySelectorAll('td.fms-tools-cell').forEach((td) => {
      const info = cellInfo(td);
      if (info && keyOf(info) === key) renderCell(td);
    });
  }

  /** Load the tool lists of every tools cell under root and draw them. */
  async function fill(root = document, { refresh = false } = {}) {
    const cells = Array.from(root.querySelectorAll('td.fms-tools-cell'));
    const want = new Map();
    for (const td of cells) {
      const info = cellInfo(td);
      if (!info) continue;
      const k = keyOf(info);
      if (refresh || !cache.has(k)) want.set(k, { source: info.source, fms_id: String(info.fms_id), segment: info.segment || '' });
    }
    const rows = Array.from(want.values());
    for (let i = 0; i < rows.length; i += 500) {
      try {
        const res = await send('POST', '/fms-tools/lookup', { rows: rows.slice(i, i + 500) });
        for (const [k, v] of Object.entries(res)) cache.set(k, v);
      } catch (e) {
        console.warn('[FMS tools] could not load the tool lists:', e.message);
      }
    }
    cells.forEach(renderCell);
    announce(new Set(cells.map((td) => cellInfo(td)).filter(Boolean).map(keyOf)));
  }

  // ------------------------------------------------------------ the Tools popup

  let modal = null;
  function closeModal() {
    if (modal) modal.remove();
    modal = null;
  }

  function openModal(td) {
    const info = td && cellInfo(td);
    if (!info) return;
    const key = keyOf(info);
    if (!cache.get(key)) return;
    closeModal();
    modal = document.createElement('div');
    modal.className = 'fms-tools-modal';
    let message = '';
    const draw = () => {
      const d = cache.get(key);
      const rows = d.offer.map((o) => {
        const t = d.tools.find((x) => x.tool_type === o.tool_type);
        const set = t ? t.set : 'na';
        const locked = !!t && t.orders.some((x) => x.status !== 'cancelled');
        const options = ['na', 'old', 'required'].map((v) => `<option value="${v}" ${set === v ? 'selected' : ''}>${STATUS_TEXT[v]}</option>`).join('');
        return `<tr>
          <td>${esc(o.label)}</td>
          <td><select data-tool="${esc(o.tool_type)}" ${locked ? 'disabled title="A PO is made: cancel it in the Die Block portal to change this"' : ''}>${options}</select></td>
          <td>${t && t.set !== 'na' ? toolHtml(t, true, false) : ''}</td>
        </tr>`;
      }).join('');
      modal.innerHTML = `<div class="fms-tools-box" role="dialog" aria-label="Tools for this job">
        <div class="fms-tools-head"><div><b>Tools for ${esc(info.job_no || 'this job')}</b>${info.client ? ` · ${esc(info.client)}` : ''}${info.job_name ? ` · ${esc(info.job_name)}` : ''}</div>
          <button type="button" class="fms-tools-close" aria-label="Close">×</button></div>
        <table class="fms-tools-table"><thead><tr><th>Tool</th><th>Needed</th><th>Status / PO</th></tr></thead><tbody>${rows}</tbody></table>
        <p class="fms-tools-note">Old: the existing tool is used, no PO. Required: a PO is to be made (Create PO opens the Die Block portal).
          Ordered and Received follow the PO in the Die Block portal.</p>
        <p class="fms-tools-error">${esc(message)}</p>
      </div>`;
    };
    draw();
    document.body.appendChild(modal);
    modal.addEventListener('click', (ev) => {
      if (ev.target === modal || ev.target.closest('.fms-tools-close')) closeModal();
    });
    modal.addEventListener('change', async (ev) => {
      const sel = ev.target.closest('select[data-tool]');
      if (!sel) return;
      modal.querySelector('.fms-tools-error').textContent = 'Saving…';
      sel.disabled = true;
      try {
        const s = session();
        const res = await send('PUT', '/fms-tools', {
          source: info.source, fms_id: String(info.fms_id), tool_type: sel.dataset.tool, status: sel.value,
          ledgerid: info.ledgerid || null, username: (s && s.displayName) || null,
          job: {
            site: info.site, job_no: info.job_no, client: info.client, mis: info.mis, job_name: info.job_name, segment: info.segment,
            executive: info.executive, plan_date: info.plan_date, remarks: info.remarks,
          },
        });
        const d = cache.get(key);
        d.tools = d.tools.filter((x) => x.tool_type !== res.tool.tool_type).concat([res.tool]);
        message = res.sync && res.sync.error
          ? `Saved. The worklist's Die/Block column could not be updated yet (${res.sync.error}); it is tried again on the next change.`
          : 'Saved.';
        renderKey(key);
        announce([key]);
      } catch (e) {
        message = e.message;
      }
      draw();
    });
  }

  document.addEventListener('click', (ev) => {
    const btn = ev.target.closest && ev.target.closest('.fms-tools-edit');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    openModal(btn.closest('td.fms-tools-cell'));
  }, true);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeModal();
  });
  // back from the portal's order form in another tab: show the new PO
  let focusTimer = null;
  window.addEventListener('focus', () => {
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      if (document.querySelector('td.fms-tools-cell')) fill(document, { refresh: true });
    }, 300);
  });

  window.FmsTools = { cellHtml, fill, infoFromWorklist, infoFromEntry, colOf, keyOf };
})();
