// Blog post list: multi-tag (AND) filtering + an advanced, dependency-free search bar.
//
// Search is instant over title/description/tags (EN+EL):
//   - word-prefix matching (every query word must prefix a word in the post)
//   - quoted "phrases", -exclusions, and field scopes  tag:  title:  desc:
//   - a small synonym map for domain shorthand (ros->routeros, htb->hackthebox…)
//   - typo tolerance (edit-distance 1) as a FALLBACK only, when nothing matches
//   - relevance ranking (title > tag > description), toggleable with newest-first
//   - matched terms highlighted in the results
// Full post-body matches are appended as a secondary section via the Pagefind
// index (the same index behind the global Ctrl/Cmd+K modal, js/search.js).
// State is reflected in the URL (?q=, ?tag=a,b, ?sort=) so searches are shareable.

let posts = [];
const activeTags = new Set();   // AND filter over real tags
let recentOnly = false;         // the "Recent" pill (N newest)
let searchQuery = '';
let userSort = null;            // null = auto (relevance while searching, else date)

const RECENT_N = 10;
const PAGE_SIZE = 24;
let shownCount = PAGE_SIZE;
let lastRenderKey = null;

// Domain shorthand → phrases that should also satisfy the term (field-null terms only).
const SYNONYMS = {
  ros: ['routeros'], ap: ['access point'], aps: ['access point'],
  htb: ['hackthebox'], pq: ['post-quantum', 'post quantum'],
  wg: ['wireguard'], poe: ['power over ethernet'],
  rf: ['wireless', 'wi-fi', 'wifi'], wifi: ['wi-fi', 'wireless'],
  k8s: ['kubernetes'], ad: ['active directory'], ztna: ['zero trust'],
};

const t = (k) => (window.Sp1r4I18n ? window.Sp1r4I18n.t(k) : k);
const lang = () => (window.Sp1r4I18n ? window.Sp1r4I18n.getLang() : 'en');
const L = (en, el) => (lang() === 'el' ? el : en);

// ---------- query engine (pure; unit-tested in Node) ----------

function searchWords(s) {
  return (s || '').toLowerCase().split(/[^a-z0-9α-ωάέήίόύώϊϋΐΰ]+/i).filter(Boolean);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Damerau-Levenshtein (optimal string alignment): counts an adjacent transposition
// as distance 1, so "mikrtoik" -> "mikrotik" is one edit. Early-exits above 1.
function editDistance(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 1) return 2; // same-length transposition included — still can't be <=1
  const d = [];
  for (let i = 0; i <= m; i++) d[i] = [i];
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    let best = Infinity;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      if (d[i][j] < best) best = d[i][j];
    }
    if (best > 1) return 2;
  }
  return d[m][n];
}

const FIELDS = { tag: 'tag', title: 'title', desc: 'desc', description: 'desc' };

// Parse a raw query into clauses + the positives used for scoring/highlighting.
function parseQuery(raw) {
  const clauses = [];
  const positiveTokens = [];
  const positivePhrases = [];
  const re = /(-)?(?:([a-zA-Z]+):)?(?:"([^"]*)"|(\S+))/g;
  let m;
  while ((m = re.exec(raw || '')) !== null) {
    if (m[0] === '') { re.lastIndex++; continue; }
    const neg = !!m[1];
    const fieldRaw = m[2] ? m[2].toLowerCase() : null;
    const field = fieldRaw && FIELDS[fieldRaw] ? FIELDS[fieldRaw] : null;
    const quoted = m[3] !== undefined;
    let value = quoted ? m[3] : (m[4] || '');
    // An unrecognised "word:" prefix on a bare token is kept literal.
    if (fieldRaw && !field && !quoted) value = fieldRaw + ':' + value;
    value = value.trim().toLowerCase();
    if (!value) continue;
    const kind = quoted ? 'phrase' : 'tokens';
    const tokens = kind === 'tokens' ? searchWords(value) : [];
    if (kind === 'tokens' && !tokens.length) continue;
    clauses.push({ neg, field, kind, value, tokens });
    if (!neg) {
      if (kind === 'phrase') positivePhrases.push(value);
      else tokens.forEach(tok => positiveTokens.push(tok));
    }
  }
  return { clauses, positiveTokens, positivePhrases };
}

function fieldText(p, field) {
  if (field === 'tag') return (p.tags || []).join(' ');
  if (field === 'title') return [p.title, p.title_el].filter(Boolean).join(' ');
  if (field === 'desc') return [p.description, p.description_el].filter(Boolean).join(' ');
  return [p.title, p.description, p.title_el, p.description_el, (p.tags || []).join(' ')].filter(Boolean).join(' ');
}

function clauseMatches(p, c, fuzzy) {
  const text = fieldText(p, c.field).toLowerCase();
  if (c.kind === 'phrase') {
    // Match word-adjacency, ignoring punctuation: "dual stack" hits "Dual-Stack".
    const needle = searchWords(c.value).join(' ');
    return needle !== '' && searchWords(text).join(' ').includes(needle);
  }
  const words = searchWords(text);
  return c.tokens.every(tok => {
    if (words.some(w => w.startsWith(tok))) return true;
    if (!c.field && SYNONYMS[tok] && SYNONYMS[tok].some(s => text.includes(s))) return true;
    if (fuzzy && tok.length >= 4 && words.some(w => editDistance(w, tok) <= 1)) return true;
    return false;
  });
}

function matchesQuery(p, parsed, fuzzy) {
  // Exclusions are never fuzzy (a near-miss shouldn't drop a post).
  return parsed.clauses.every(c => (c.neg ? !clauseMatches(p, c, false) : clauseMatches(p, c, fuzzy)));
}

// Relevance: a hit in the title beats a tag beats the description.
function scorePost(p, parsed) {
  let s = 0;
  const titleWords = searchWords([p.title, p.title_el].filter(Boolean).join(' '));
  const descWords = searchWords([p.description, p.description_el].filter(Boolean).join(' '));
  const tags = (p.tags || []).map(x => x.toLowerCase());
  const titleJoined = titleWords.join(' ');
  parsed.positiveTokens.forEach(tok => {
    if (titleWords.some(w => w.startsWith(tok))) s += 10;
    else if (tags.includes(tok)) s += 6;
    else if (descWords.some(w => w.startsWith(tok))) s += 2;
    else s += 1;
  });
  parsed.positivePhrases.forEach(ph => { s += titleJoined.includes(searchWords(ph).join(' ')) ? 8 : 2; });
  return s;
}

function highlightHtml(text, parsed) {
  const esc = escapeHtml(text || '');
  if (!parsed) return esc;
  const pats = [];
  const seen = new Set();
  parsed.positivePhrases.forEach(ph => {
    const e = escapeRe(escapeHtml(ph));
    if (ph && !seen.has(e)) { seen.add(e); pats.push(e); }
  });
  parsed.positiveTokens.forEach(tok => {
    const e = escapeRe(escapeHtml(tok));
    if (tok && !seen.has(e)) { seen.add(e); pats.push(e + '[\\wα-ωά-ώΐΰϊϋ-]*'); }
  });
  if (!pats.length) return esc;
  let re;
  try { re = new RegExp('(' + pats.join('|') + ')', 'gi'); } catch { return esc; }
  return esc.replace(re, '<mark>$1</mark>');
}

// Full computation: returns {list, sortMode, usedFuzzy, queryActive}.
function computeResults() {
  const parsed = parseQuery(searchQuery);
  const queryActive = parsed.clauses.length > 0;
  const sortMode = userSort || (queryActive ? 'relevance' : 'date');

  let list = posts.filter(passesTagFilter).filter(p => matchesQuery(p, parsed, false));
  let usedFuzzy = false;
  if (!list.length && queryActive && parsed.positiveTokens.length) {
    const fz = posts.filter(passesTagFilter).filter(p => matchesQuery(p, parsed, true));
    if (fz.length) { list = fz; usedFuzzy = true; }
  }
  if (sortMode === 'relevance' && queryActive) {
    list.sort((a, b) => (scorePost(b, parsed) - scorePost(a, parsed)) || b.date.localeCompare(a.date));
  } else {
    list.sort((a, b) => b.date.localeCompare(a.date));
  }
  if (recentOnly) list = list.slice(0, RECENT_N);
  return { parsed, list, sortMode, usedFuzzy, queryActive };
}

// ---------- rendering ----------

function formatDate(d) {
  const date = new Date(d + 'T00:00:00');
  const locale = lang() === 'el' ? 'el-GR' : 'en-US';
  return date.toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric' });
}

const TAG_GROUPS = [
  { key: 'platform', tags: ['cisco', 'mikrotik'] },
  { key: 'series', tags: ['build', 'surgery', 'broken-by-design', 'troubleshooting', 'ipv6', 'htb', 'labs'] },
];

function presentTags() {
  const set = new Set();
  posts.forEach(p => (p.tags || []).forEach(tg => set.add(tg)));
  return set;
}

function passesTagFilter(p) {
  if (!activeTags.size) return true;
  const tags = new Set(p.tags || []);
  for (const tg of activeTags) if (!tags.has(tg)) return false;
  return true;
}

function syncParams() {
  const url = new URL(location.href);
  if (searchQuery.trim()) url.searchParams.set('q', searchQuery.trim());
  else url.searchParams.delete('q');
  if (activeTags.size) url.searchParams.set('tag', [...activeTags].join(','));
  else url.searchParams.delete('tag');
  if (userSort) url.searchParams.set('sort', userSort);
  else url.searchParams.delete('sort');
  history.replaceState(null, '', url);
}

function makeTagPill(tag) {
  const btn = document.createElement('button');
  btn.className = 'filter-pill' + (activeTags.has(tag) ? ' active' : '')
               + (tag === 'build' ? ' filter-pill-build' : '');
  btn.textContent = tag;
  btn.setAttribute('aria-pressed', activeTags.has(tag) ? 'true' : 'false');
  btn.addEventListener('click', () => {
    if (activeTags.has(tag)) activeTags.delete(tag); else activeTags.add(tag);
    recentOnly = false;
    syncParams(); renderFilterBar(); renderList();
  });
  return btn;
}

function makeSpecialPill(label, active, onClick) {
  const btn = document.createElement('button');
  btn.className = 'filter-pill' + (active ? ' active' : '');
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

function renderFilterBar() {
  const bar = document.getElementById('filter-bar');
  bar.innerHTML = '';
  const present = presentTags();
  if (present.size <= 1) { bar.style.display = 'none'; return; }
  bar.style.display = 'flex';

  const primary = document.createElement('div');
  primary.className = 'filter-group';
  primary.appendChild(Object.assign(document.createElement('span'), { className: 'filter-group-label' }));
  const primaryPills = document.createElement('div');
  primaryPills.className = 'filter-group-pills';
  primaryPills.appendChild(makeSpecialPill(t('blog.filter.all'), !activeTags.size && !recentOnly,
    () => { activeTags.clear(); recentOnly = false; syncParams(); renderFilterBar(); renderList(); }));
  primaryPills.appendChild(makeSpecialPill(t('blog.filter.recent'), recentOnly,
    () => { recentOnly = !recentOnly; syncParams(); renderFilterBar(); renderList(); }));
  primary.appendChild(primaryPills);
  bar.appendChild(primary);

  const claimed = new Set(TAG_GROUPS.flatMap(g => g.tags));
  const groups = TAG_GROUPS.map(g => ({ key: g.key, tags: g.tags.filter(tg => present.has(tg)) }));
  groups.push({ key: 'topic', tags: [...present].filter(tg => !claimed.has(tg)).sort() });

  groups.forEach(g => {
    if (!g.tags.length) return;
    const row = document.createElement('div');
    row.className = 'filter-group';
    const label = document.createElement('span');
    label.className = 'filter-group-label';
    label.textContent = t('blog.filter.group.' + g.key);
    row.appendChild(label);
    const pills = document.createElement('div');
    pills.className = 'filter-group-pills';
    g.tags.forEach(tag => pills.appendChild(makeTagPill(tag)));
    row.appendChild(pills);
    bar.appendChild(row);
  });
}

function buildCard(post, i, parsed) {
  const isEl = lang() === 'el';
  const el = document.createElement('a');
  el.className = 'post-card' + (post.tags && post.tags.includes('htb') ? ' post-card-htb' : '')
               + (post.tags && post.tags.includes('build') ? ' post-card-build' : '');
  el.href = (isEl && post.html_el) ? post.html_el : post.html;
  el.style.setProperty('--i', i);

  const title = document.createElement('div');
  title.className = 'post-title';
  const titleText = (isEl && post.title_el) ? post.title_el : post.title;
  if (parsed) title.innerHTML = highlightHtml(titleText, parsed); else title.textContent = titleText;

  const desc = document.createElement('div');
  desc.className = 'post-desc';
  const descText = (isEl && post.description_el) ? post.description_el : post.description;
  if (parsed) desc.innerHTML = highlightHtml(descText, parsed); else desc.textContent = descText;

  const meta = document.createElement('div');
  meta.className = 'post-meta';
  const date = document.createElement('span');
  date.textContent = formatDate(post.date);
  meta.appendChild(date);
  if (post.reading_time) {
    const rt = document.createElement('span');
    rt.className = 'post-reading';
    rt.textContent = `${post.reading_time} min ${t('blog.read') || 'read'}`;
    meta.appendChild(rt);
  }
  (post.tags || []).forEach(tg => {
    const tag = document.createElement('span');
    tag.className = 'post-tag post-tag-' + tg + (activeTags.has(tg) ? ' post-tag-on' : '');
    tag.textContent = tg;
    meta.appendChild(tag);
  });

  el.appendChild(title);
  el.appendChild(desc);
  el.appendChild(meta);
  return el;
}

function renderControls(r) {
  const el = document.getElementById('search-controls');
  if (!el) return;
  el.innerHTML = '';
  if (!r.queryActive) { el.style.display = 'none'; return; }
  el.style.display = 'flex';

  const sortWrap = document.createElement('div');
  sortWrap.className = 'sort-toggle';
  const sortLabel = document.createElement('span');
  sortLabel.className = 'sort-label';
  sortLabel.textContent = L('Sort', 'Ταξινομηση');
  sortWrap.appendChild(sortLabel);
  [['relevance', L('Relevance', 'Σχετικοτητα')], ['date', L('Newest', 'Νεοτερα')]].forEach(([mode, text]) => {
    const b = document.createElement('button');
    b.className = 'sort-btn' + (r.sortMode === mode ? ' active' : '');
    b.textContent = text;
    b.addEventListener('click', () => { userSort = mode; syncParams(); renderList(); });
    sortWrap.appendChild(b);
  });
  el.appendChild(sortWrap);

  const hint = document.createElement('span');
  hint.className = 'search-hint';
  hint.innerHTML = r.usedFuzzy
    ? L('showing closest matches', 'κατα προσεγγιση')
    : '<code>tag:</code> <code>title:</code> <code>"phrase"</code> <code>-exclude</code>';
  el.appendChild(hint);
}

function renderList() {
  const list = document.getElementById('post-list');
  const countEl = document.getElementById('post-count');
  const bodyEl = document.getElementById('body-results');
  list.innerHTML = '';
  if (bodyEl) bodyEl.innerHTML = '';
  if (posts.length === 0) {
    list.innerHTML = `<div class="empty-state">${t('blog.empty')}</div>`;
    countEl.textContent = '';
    return;
  }

  const r = computeResults();
  renderControls(r);

  const noun = r.list.length === 1 ? t('blog.post') : t('blog.posts');
  const parts = [];
  if (activeTags.size) parts.push(t('blog.in') + ' "' + [...activeTags].join(' + ') + '"');
  if (recentOnly) parts.push(t('blog.filter.recent').toLowerCase());
  countEl.textContent = `${r.list.length} ${noun}${parts.length ? ' ' + parts.join(' · ') : ''}`;

  if (r.list.length === 0) {
    list.innerHTML = `<div class="empty-state">${t('blog.emptyCat')}</div>`;
    if (r.queryActive) scheduleBodySearch(r);
    return;
  }

  const key = [...activeTags].join(',') + '|' + recentOnly + '|' + searchQuery + '|' + r.sortMode;
  if (key !== lastRenderKey) { shownCount = PAGE_SIZE; lastRenderKey = key; }
  const visible = r.list.slice(0, shownCount);
  const parsed = r.queryActive ? r.parsed : null;
  visible.forEach((post, i) => list.appendChild(buildCard(post, i, parsed)));

  if (r.list.length > visible.length) {
    const more = document.createElement('button');
    more.className = 'load-more';
    more.textContent = `${t('blog.loadMore') || 'Load more'} (${r.list.length - visible.length})`;
    more.addEventListener('click', () => { shownCount += PAGE_SIZE; renderList(); });
    list.appendChild(more);
  }

  if (r.queryActive) scheduleBodySearch(r);
}

// ---------- full-text (Pagefind) secondary section ----------

let pagefindMod = null;
let bodyReqId = 0;
let bodyDebounce = null;

async function ensurePagefind() {
  if (pagefindMod) return pagefindMod;
  try {
    const mod = await import('/pagefind/pagefind.js');
    if (mod.options) await mod.options({ baseUrl: '/' });
    pagefindMod = mod;
  } catch { pagefindMod = null; }
  return pagefindMod;
}

function scheduleBodySearch(r) {
  if (bodyDebounce) clearTimeout(bodyDebounce);
  const shown = new Set(r.list.map(p => p.html));
  bodyDebounce = setTimeout(() => renderBodyMatches(searchQuery, shown), 160);
}

async function renderBodyMatches(rawQuery, shownHtml) {
  const container = document.getElementById('body-results');
  if (!container) return;
  const myReq = ++bodyReqId;
  // Strip operators/quotes for Pagefind's own full-text query.
  const q = (rawQuery || '').replace(/-\S+/g, ' ').replace(/[a-zA-Z]+:/g, ' ').replace(/"/g, ' ').trim();
  if (q.length < 2) { container.innerHTML = ''; return; }
  const pf = await ensurePagefind();
  if (!pf || myReq !== bodyReqId) return;
  let res;
  try { res = await pf.search(q); } catch { container.innerHTML = ''; return; }
  if (myReq !== bodyReqId) return;
  const urls = new Set();
  await Promise.all(res.results.slice(0, 40).map(async rr => {
    try {
      const d = await rr.data();
      urls.add(new URL(d.url, location.href).pathname.replace(/^\//, '').replace(/-el\.html$/, '.html'));
    } catch {}
  }));
  if (myReq !== bodyReqId) return;
  const extra = posts.filter(p => urls.has(p.html) && !shownHtml.has(p.html) && passesTagFilter(p)).slice(0, 10);
  container.innerHTML = '';
  if (!extra.length) return;
  const label = document.createElement('div');
  label.className = 'body-results-label';
  label.textContent = L('Also found in the post body', 'Βρεθηκε και μεσα στο κειμενο');
  container.appendChild(label);
  extra.forEach((p, i) => container.appendChild(buildCard(p, i, null)));
}

// ---------- init + wiring ----------

function applyUrlState() {
  const sp = new URLSearchParams(location.search);
  const present = presentTags();
  const tagParam = sp.get('tag');
  if (tagParam) tagParam.split(',').map(s => s.trim()).filter(tg => present.has(tg)).forEach(tg => activeTags.add(tg));
  const qParam = sp.get('q');
  if (qParam) { searchQuery = qParam; const el = document.getElementById('post-search'); if (el) el.value = qParam; }
  const sortParam = sp.get('sort');
  if (sortParam === 'relevance' || sortParam === 'date') userSort = sortParam;
}

if (typeof document !== 'undefined') initBlog();

function initBlog() {
fetch('posts.json')
  .then(r => r.json())
  .then(data => { posts = data; applyUrlState(); renderFilterBar(); renderList(); });

const searchEl = document.getElementById('post-search');
if (searchEl) {
  searchEl.addEventListener('input', () => {
    searchQuery = searchEl.value;
    userSort = null; // a new query resets to relevance
    syncParams();
    renderList();
  });
  // ArrowDown moves into the results; Enter opens the top result.
  searchEl.addEventListener('keydown', e => {
    const list = document.getElementById('post-list');
    if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.post-card')?.focus(); }
    else if (e.key === 'Enter') { e.preventDefault(); list.querySelector('.post-card')?.click(); }
  });
}

// Arrow-key navigation within the results list (cards are links, so Enter opens).
const listEl = document.getElementById('post-list');
if (listEl) {
  listEl.addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const cards = [...listEl.querySelectorAll('.post-card')];
    const idx = cards.indexOf(document.activeElement);
    e.preventDefault();
    if (e.key === 'ArrowDown') (cards[idx + 1] || cards[0])?.focus();
    else if (idx <= 0) searchEl?.focus();
    else cards[idx - 1].focus();
  });
}

// `/` focuses the search from anywhere on the page.
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement?.tagName !== 'INPUT') {
    e.preventDefault();
    searchEl?.focus();
  }
});

document.addEventListener('langchange', () => {
  if (posts.length) { renderFilterBar(); renderList(); }
});
} // initBlog

// Export the pure engine for Node tests (no-op in the browser).
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseQuery, matchesQuery, scorePost, editDistance, searchWords, highlightHtml };
}
