// Renders the blog post list from posts.json with tag filtering.
// Search uses Pagefind (full-text index) when available, falling back
// to a substring match on title/description/tags if it fails to load.

let posts = [];
let activeFilter = null;
let searchQuery = '';
let pagefindMod = null;
let pagefindReady = false;
let pagefindUrls = null;
let pagefindReqId = 0;

// Special (non-tag) filter: the N most recent posts by date.
const RECENT = '__recent__';
const RECENT_N = 10;
// Pagination: render this many cards at a time, "Load more" for the rest.
const PAGE_SIZE = 24;
let shownCount = PAGE_SIZE;
let lastRenderKey = null;

async function initPagefind() {
  try {
    pagefindMod = await import('/pagefind/pagefind.js');
    if (pagefindMod.options) await pagefindMod.options({ baseUrl: '/' });
    pagefindReady = true;
  } catch (e) {
    pagefindReady = false;
  }
}
initPagefind();

async function runPagefind(query) {
  const myReq = ++pagefindReqId;
  if (!pagefindReady || !pagefindMod || !query.trim()) {
    pagefindUrls = null;
    return;
  }
  try {
    const result = await pagefindMod.search(query);
    if (myReq !== pagefindReqId) return;
    const set = new Set();
    await Promise.all(result.results.map(async r => {
      const d = await r.data();
      try {
        const u = new URL(d.url, location.href);
        set.add(u.pathname.replace(/^\//, ''));
      } catch {}
    }));
    if (myReq !== pagefindReqId) return;
    pagefindUrls = set;
  } catch (e) {
    pagefindUrls = null;
  }
}

const t = (k) => (window.Sp1r4I18n ? window.Sp1r4I18n.t(k) : k);
const lang = () => (window.Sp1r4I18n ? window.Sp1r4I18n.getLang() : 'en');

function formatDate(d) {
  const date = new Date(d + 'T00:00:00');
  const locale = window.Sp1r4I18n && window.Sp1r4I18n.getLang() === 'el' ? 'el-GR' : 'en-US';
  return date.toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric' });
}

// Named tag groups for the filter bar (fixed order). Any tag not listed here
// is treated as a Topic and shown alphabetically under that group.
const TAG_GROUPS = [
  { key: 'platform', tags: ['cisco', 'mikrotik'] },
  { key: 'series',   tags: ['build', 'surgery', 'broken-by-design', 'ipv6', 'htb', 'labs'] },
];

function presentTags() {
  const set = new Set();
  posts.forEach(p => (p.tags || []).forEach(tg => set.add(tg)));
  return set;
}

// Keep the active tag in ?tag= so a category view can be linked (e.g. blog.html?tag=build).
function syncTagParam() {
  const url = new URL(location.href);
  if (activeFilter && activeFilter !== RECENT) url.searchParams.set('tag', activeFilter);
  else url.searchParams.delete('tag');
  history.replaceState(null, '', url);
}

function makeFilterPill(tag) {
  const btn = document.createElement('button');
  btn.className = 'filter-pill' + (activeFilter === tag ? ' active' : '')
               + (tag === 'build' ? ' filter-pill-build' : '');
  btn.textContent = tag;
  btn.addEventListener('click', () => { activeFilter = tag; syncTagParam(); renderFilterBar(); renderList(); });
  return btn;
}

function makeSpecialPill(labelKey, value) {
  const btn = document.createElement('button');
  btn.className = 'filter-pill' + (activeFilter === value ? ' active' : '');
  btn.textContent = t(labelKey);
  btn.addEventListener('click', () => { activeFilter = value; syncTagParam(); renderFilterBar(); renderList(); });
  return btn;
}

function renderFilterBar() {
  const bar = document.getElementById('filter-bar');
  bar.innerHTML = '';
  const present = presentTags();
  if (present.size <= 1) { bar.style.display = 'none'; return; }
  bar.style.display = 'flex';

  // Primary row: All + Recent. Empty label keeps the pills aligned with groups.
  const primary = document.createElement('div');
  primary.className = 'filter-group';
  const spacer = document.createElement('span');
  spacer.className = 'filter-group-label';
  primary.appendChild(spacer);
  const primaryPills = document.createElement('div');
  primaryPills.className = 'filter-group-pills';
  primaryPills.appendChild(makeSpecialPill('blog.filter.all', null));
  primaryPills.appendChild(makeSpecialPill('blog.filter.recent', RECENT));
  primary.appendChild(primaryPills);
  bar.appendChild(primary);

  // Build the groups: named groups in fixed order, then every remaining tag
  // as an alphabetical Topic group.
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
    g.tags.forEach(tag => pills.appendChild(makeFilterPill(tag)));
    row.appendChild(pills);
    bar.appendChild(row);
  });
}

function renderList() {
  const list = document.getElementById('post-list');
  const countEl = document.getElementById('post-count');
  list.innerHTML = '';
  if (posts.length === 0) {
    list.innerHTML = `<div class="empty-state">${t('blog.empty')}</div>`;
    countEl.textContent = '';
    return;
  }
  const q = searchQuery.trim().toLowerCase();
  const tagFilter = activeFilter && activeFilter !== RECENT;
  let sorted = [...posts]
    .filter(p => !tagFilter || (p.tags && p.tags.includes(activeFilter)))
    .filter(p => {
      if (!q) return true;
      const haystack = [p.title, p.description, p.title_el, p.description_el, ...(p.tags || [])].join(' ').toLowerCase();
      const substr = haystack.includes(q);
      // Pagefind builds a per-language index, so in Greek (lang=el) it returns
      // the -el twin URLs; match against both language URLs, and keep the
      // substring match as a union so twin-less posts stay findable in el mode.
      if (pagefindUrls) {
        const urls = [p.html, p.html_el].filter(Boolean);
        return urls.some(u => pagefindUrls.has(u)) || substr;
      }
      return substr;
    })
    .sort((a, b) => b.date.localeCompare(a.date));

  // "Recent" limits to the N newest (after any active search).
  if (activeFilter === RECENT) sorted = sorted.slice(0, RECENT_N);

  const noun = sorted.length === 1 ? t('blog.post') : t('blog.posts');
  const inLabel = activeFilter === RECENT ? ' ' + t('blog.filter.recent').toLowerCase()
                : tagFilter ? ' ' + t('blog.in') + ' "' + activeFilter + '"' : '';
  countEl.textContent = `${sorted.length} ${noun}${inLabel}`;

  if (sorted.length === 0) {
    list.innerHTML = `<div class="empty-state">${t('blog.emptyCat')}</div>`;
    return;
  }

  // Reset paging when the filter/search changes; keep it when loading more.
  const key = (activeFilter || '') + '|' + searchQuery;
  if (key !== lastRenderKey) { shownCount = PAGE_SIZE; lastRenderKey = key; }
  const visible = sorted.slice(0, shownCount);

  const isEl = lang() === 'el';
  visible.forEach((post, i) => {
    const el = document.createElement('a');
    el.className = 'post-card' + (post.tags && post.tags.includes('htb') ? ' post-card-htb' : '')
                 + (post.tags && post.tags.includes('build') ? ' post-card-build' : '');
    el.href = (isEl && post.html_el) ? post.html_el : post.html;
    el.style.setProperty('--i', i);

    const title = document.createElement('div');
    title.className = 'post-title';
    title.textContent = (isEl && post.title_el) ? post.title_el : post.title;

    const desc = document.createElement('div');
    desc.className = 'post-desc';
    desc.textContent = (isEl && post.description_el) ? post.description_el : post.description;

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
    if (post.tags) {
      post.tags.forEach(t => {
        const tag = document.createElement('span');
        tag.className = 'post-tag post-tag-' + t;
        tag.textContent = t;
        meta.appendChild(tag);
      });
    }

    el.appendChild(title);
    el.appendChild(desc);
    el.appendChild(meta);
    list.appendChild(el);
  });

  if (sorted.length > visible.length) {
    const more = document.createElement('button');
    more.className = 'load-more';
    more.textContent = `${t('blog.loadMore') || 'Load more'} (${sorted.length - visible.length})`;
    more.addEventListener('click', () => { shownCount += PAGE_SIZE; renderList(); });
    list.appendChild(more);
  }
}

fetch('posts.json')
  .then(r => r.json())
  .then(data => {
    posts = data;
    // Only accept a ?tag= that names a real tag; anything else falls back to "All".
    const wanted = new URLSearchParams(location.search).get('tag');
    if (wanted && presentTags().has(wanted)) activeFilter = wanted;
    renderFilterBar();
    renderList();
  });

const searchEl = document.getElementById('post-search');
let searchDebounce = null;
if (searchEl) {
  searchEl.addEventListener('input', () => {
    searchQuery = searchEl.value;
    renderList();
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(async () => {
      await runPagefind(searchQuery);
      renderList();
    }, 140);
  });
}

// Focus search with `/` from anywhere on the blog page (when not already in an input).
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement?.tagName !== 'INPUT') {
    e.preventDefault();
    if (searchEl) searchEl.focus();
  }
});

document.addEventListener('langchange', () => {
  if (posts.length) {
    renderFilterBar();
    renderList();
  }
});
