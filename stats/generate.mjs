// CodePulse profile stats: renders GitHub activity cards (public + private + organizations) as SVG.
// Usage: GH_TOKEN=<token with repo, read:org> node generate.mjs [outDir]
// Private repositories only contribute to totals; their names are never written to the cards
// (the top-repositories card lists public repositories only).
import { mkdirSync, writeFileSync } from 'node:fs';

const TOKEN = process.env.GH_TOKEN;
const TZ = process.env.STATS_TZ || 'Asia/Kolkata';
const OUT = process.argv[2] || 'dist';
if (!TOKEN) throw new Error('GH_TOKEN is required');

const C = { bg: '#0d0d0d', panel: '#151515', border: '#2a2400', gold: '#FFD700', amber: '#FFC200', text: '#e6e6e6', muted: '#8a8a8a', grid: '#262626' };
const SERIES = [
  { key: 'commits', label: 'Commits', color: '#FFD700' },
  { key: 'prs', label: 'Pull requests', color: '#FF9F1C' },
  { key: 'reviews', label: 'Reviews', color: '#E9E3C9' },
  { key: 'issues', label: 'Issues', color: '#8C7A2E' },
];

// ---------------- GitHub GraphQL ----------------
async function gql(query, variables = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'codepulse-profile-stats' },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && !body.errors) return body.data;
    if (attempt === 2 || (res.status < 500 && res.status !== 403)) {
      throw new Error(`GraphQL ${res.status}: ${JSON.stringify(body.errors || body).slice(0, 400)}`);
    }
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
}

const REPO_FIELDS = `id nameWithOwner isPrivate pushedAt owner { login __typename }
  defaultBranchRef { name } primaryLanguage { name color }
  languages(first: 8, orderBy: { field: SIZE, direction: DESC }) { totalSize edges { size node { name color } } }`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every repository the token can see (personal, collaborator, organization; public and private),
// plus public repositories contributed to from outside. Only repos pushed to in the last year.
async function allRepos(since) {
  const repos = new Map(); let after = null;
  do {
    const d = await gql(`query($after: String) { viewer { repositories(first: 100, after: $after,
        affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]) {
        pageInfo { hasNextPage endCursor } nodes { ${REPO_FIELDS} } } } }`, { after });
    const page = d.viewer.repositories;
    for (const r of page.nodes) if (new Date(r.pushedAt) >= since) repos.set(r.id, r);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  const d = await gql(`query { viewer { repositoriesContributedTo(first: 100, includeUserRepositories: true,
      contributionTypes: [COMMIT, PULL_REQUEST]) { nodes { ${REPO_FIELDS} } } } }`);
  for (const r of d.viewer.repositoriesContributedTo.nodes) if (new Date(r.pushedAt) >= since) repos.set(r.id, r);
  return [...repos.values()];
}

// Timestamps of my commits on a repo's default branch since `since`.
async function commitTimes(repo, authorId, since) {
  const out = []; let after = null;
  if (!repo.defaultBranchRef) return out;
  for (let page = 0; page < 50; page++) {
    const d = await gql(`query($id: ID!, $author: ID!, $since: GitTimestamp!, $after: String) { node(id: $id) { ... on Repository {
      defaultBranchRef { target { ... on Commit { history(first: 100, after: $after, since: $since, author: { id: $author }) {
        pageInfo { hasNextPage endCursor } nodes { authoredDate } } } } } } } }`,
      { id: repo.id, author: authorId, since: since.toISOString(), after });
    const h = d.node?.defaultBranchRef?.target?.history;
    if (!h) break;
    for (const n of h.nodes) out.push(n.authoredDate);
    if (!h.pageInfo.hasNextPage) break;
    after = h.pageInfo.endCursor;
  }
  return out;
}

// Search covers private and organization repositories the token can see.
async function searchCount(q) {
  await sleep(250);
  const d = await gql(`query($q: String!) { search(query: $q, type: ISSUE, first: 1) { issueCount } }`, { q });
  return d.search.issueCount;
}

async function collect() {
  const now = new Date();
  const yearAgo = new Date(now); yearAgo.setFullYear(now.getFullYear() - 1);
  const { viewer } = await gql(`query { viewer { login name id createdAt organizations(first: 100) { totalCount } } }`);
  const me = viewer.login;

  // Commits: walk every accessible repository.
  const byRepo = []; const times = [];
  for (const repo of await allRepos(yearAgo)) {
    const t = await commitTimes(repo, viewer.id, yearAgo);
    if (!t.length) continue;
    byRepo.push({ repository: repo, contributions: { totalCount: t.length } });
    times.push(...t);
  }

  // Monthly buckets for the last 12 months (current month included).
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 1));
    const range = `${from.toISOString().slice(0, 10)}..${new Date(next - 86400000).toISOString().slice(0, 10)}`;
    months.push({
      label: from.toLocaleString('en', { month: 'short', timeZone: 'UTC' }),
      commits: times.filter((t) => { const d = new Date(t); return d >= from && d < next; }).length,
      prs: await searchCount(`is:pr author:${me} created:${range}`),
      reviews: await searchCount(`is:pr reviewed-by:${me} -author:${me} created:${range}`),
      issues: await searchCount(`is:issue author:${me} created:${range}`),
    });
  }

  // Daily contribution calendar for every year since the account was created (streaks, lifetime total).
  const days = new Map(); let lifetime = 0;
  for (let y = new Date(viewer.createdAt).getUTCFullYear(); y <= now.getUTCFullYear(); y++) {
    const from = new Date(Date.UTC(y, 0, 1)); const to = y === now.getUTCFullYear() ? now : new Date(Date.UTC(y, 11, 31, 23, 59, 59));
    const d = await gql(`query($from: DateTime!, $to: DateTime!) { viewer { contributionsCollection(from: $from, to: $to) {
      contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } } } } }`,
      { from: from.toISOString(), to: to.toISOString() });
    const cal = d.viewer.contributionsCollection.contributionCalendar;
    lifetime += cal.totalContributions;
    for (const w of cal.weeks) for (const day of w.contributionDays) days.set(day.date, day.contributionCount);
  }
  const yearKey = yearAgo.toISOString().slice(0, 10);
  const sum = (k) => months.reduce((s, m) => s + m[k], 0);
  const totals = {
    contributions: [...days].filter(([k]) => k > yearKey).reduce((s, [, v]) => s + v, 0),
    commits: times.length, prs: sum('prs'), reviews: sum('reviews'), issues: sum('issues'), repos: byRepo.length,
  };
  return { viewer, months, days, lifetime, times, now, byRepo, totals };
}

// ---------------- metrics ----------------
function streaks(days, todayKey) {
  const keys = [...days.keys()].sort();
  let longest = 0, run = 0, prev = null;
  for (const k of keys) {
    const has = days.get(k) > 0;
    const consecutive = prev && (Date.parse(k) - Date.parse(prev) === 86400000);
    run = has ? (consecutive && run > 0 ? run + 1 : 1) : 0;
    longest = Math.max(longest, run);
    prev = k;
  }
  // Current streak: count back from today (or yesterday, if today has no contributions yet).
  let cur = 0; let d = new Date(todayKey + 'T00:00:00Z');
  if (!(days.get(todayKey) > 0)) d = new Date(d - 86400000);
  while (days.get(d.toISOString().slice(0, 10)) > 0) { cur++; d = new Date(d - 86400000); }
  return { longest, current: cur };
}

function zoned(iso) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(new Date(iso));
  const wd = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.find((p) => p.type === 'weekday').value);
  const hour = Number(parts.find((p) => p.type === 'hour').value) % 24;
  return { wd, hour };
}

// Same rules as CodePulse Wrapped (first match wins, needs 10+ commits).
function personality(times) {
  if (times.length < 10) return { name: 'Getting Started', icon: '🌱' };
  const z = times.map(zoned); const n = z.length;
  const share = (f) => z.filter(f).length / n;
  if (share((t) => t.wd >= 5) >= 0.3) return { name: 'Weekend Warrior', icon: '🏖️' };
  if (share((t) => t.hour >= 22 || t.hour < 4) >= 0.3) return { name: 'Night Owl', icon: '🦉' };
  if (share((t) => t.hour >= 5 && t.hour < 9) >= 0.25) return { name: 'Early Bird', icon: '🐦' };
  if (share((t) => t.hour >= 9 && t.hour < 18) >= 0.7) return { name: 'Nine-to-Fiver', icon: '💼' };
  return { name: 'Steady Shipper', icon: '🚢' };
}

function languages(byRepo) {
  // Weight each repo's language mix by the commits made there.
  const totals = new Map();
  for (const r of byRepo) {
    const { totalSize, edges } = r.repository.languages;
    if (!totalSize) continue;
    for (const e of edges) {
      const prev = totals.get(e.node.name) || { name: e.node.name, color: e.node.color || C.gold, w: 0 };
      prev.w += (e.size / totalSize) * r.contributions.totalCount;
      totals.set(e.node.name, prev);
    }
  }
  const list = [...totals.values()].sort((a, b) => b.w - a.w);
  const sum = list.reduce((s, l) => s + l.w, 0) || 1;
  const top = list.slice(0, 6).map((l) => ({ ...l, pct: (l.w / sum) * 100 }));
  const rest = list.slice(6).reduce((s, l) => s + l.w, 0);
  if (rest > 0) top.push({ name: 'Other', color: '#555', pct: (rest / sum) * 100 });
  return top;
}

function reach(byRepo, login) {
  let own = 0, org = 0, others = 0, pub = 0, priv = 0;
  for (const r of byRepo) {
    const n = r.contributions.totalCount; const o = r.repository.owner;
    if (o.login === login) own += n; else if (o.__typename === 'Organization') org += n; else others += n;
    if (r.repository.isPrivate) priv++; else pub++;
  }
  return { own, org, others, pub, priv };
}

// ---------------- SVG helpers ----------------
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmt = (n) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString('en-US'));
const FONT = `font-family="'Segoe UI', Ubuntu, 'Helvetica Neue', Arial, sans-serif"`;

function frame(w, h, title, subtitle, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" ${FONT}>
<style>.fade{opacity:0;animation:fade .8s ease forwards}@keyframes fade{to{opacity:1}}
.grow{transform-box:fill-box;transform-origin:bottom;animation:grow .9s ease-out both}@keyframes grow{from{transform:scaleY(0)}}</style>
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="12" fill="${C.bg}" stroke="${C.border}"/>
<g class="fade">
  <path d="M24 34h7l4-10 6 20 4-10h7" fill="none" stroke="${C.gold}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="62" y="39" fill="${C.gold}" font-size="18" font-weight="700" letter-spacing="0.5">${esc(title)}</text>
  ${subtitle ? `<text x="${w - 24}" y="38" fill="${C.muted}" font-size="12" text-anchor="end">${esc(subtitle)}</text>` : ''}
</g>
${body}
</svg>`;
}

function overviewCard(d) {
  const t = d.totals;
  const tiles = [
    ['Contributions', t.contributions, 'last 12 months'],
    ['Commits', t.commits, 'default branches'],
    ['Pull requests', t.prs, 'opened'],
    ['Reviews', t.reviews, "on others' PRs"],
    ['Issues', t.issues, 'opened'],
    ['Repositories', t.repos, 'committed to'],
  ];
  const tw = 150, gap = 12, x0 = 24, y0 = 64;
  const tileSvg = tiles.map(([label, val, sub], i) => {
    const x = x0 + i * (tw + gap);
    return `<g class="fade" style="animation-delay:${0.1 * i}s"><rect x="${x}" y="${y0}" width="${tw}" height="86" rx="10" fill="${C.panel}" stroke="#222"/>
      <text x="${x + 14}" y="${y0 + 24}" fill="${C.muted}" font-size="12">${label}</text>
      <text x="${x + 14}" y="${y0 + 56}" fill="${i === 0 ? C.gold : C.text}" font-size="28" font-weight="700">${fmt(val)}</text>
      <text x="${x + 14}" y="${y0 + 75}" fill="#666" font-size="11">${sub}</text></g>`;
  }).join('');

  const s = d.streak; const p = d.personality; const r = d.reach;
  const sumR = r.own + r.org + r.others || 1; const bw = 470; let bx = 24;
  const seg = [['Personal', r.own, C.gold], ['Organizations', r.org, C.amber], ['Others', r.others, '#8C7A2E']]
    .filter(([, v]) => v > 0).map(([l, v, col]) => {
      const w = (v / sumR) * bw; const out = `<rect x="${bx}" y="200" width="${Math.max(w, 2)}" height="12" fill="${col}"/>`; bx += w; return out;
    }).join('');
  const segLegend = [['Personal', r.own, C.gold], ['Organizations', r.org, C.amber], ['Others', r.others, '#8C7A2E']]
    .map(([l, v, col], i) => `<circle cx="${30 + i * 160}" cy="232" r="5" fill="${col}"/><text x="${40 + i * 160}" y="236" fill="${C.text}" font-size="12">${l} <tspan fill="${C.muted}">${Math.round((v / sumR) * 100)}%</tspan></text>`).join('');

  const right = 540;
  const body = `${tileSvg}
  <g class="fade" style="animation-delay:.6s">
    <text x="24" y="186" fill="${C.muted}" font-size="12">Where my commits go</text>
    <clipPath id="bar"><rect x="24" y="200" width="${bw}" height="12" rx="6"/></clipPath><g clip-path="url(#bar)">${seg}</g>
    ${segLegend}
    <text x="24" y="262" fill="#666" font-size="11">${r.pub} public + ${r.priv} private repositories · ${d.viewer.organizations.totalCount} organization${d.viewer.organizations.totalCount === 1 ? '' : 's'}</text>
  </g>
  <g class="fade" style="animation-delay:.8s">
    <rect x="${right}" y="172" width="210" height="96" rx="10" fill="${C.panel}" stroke="#222"/>
    <text x="${right + 14}" y="194" fill="${C.muted}" font-size="12">🔥 Current streak</text>
    <text x="${right + 14}" y="230" fill="${C.gold}" font-size="30" font-weight="700">${s.current}<tspan font-size="14" fill="${C.muted}"> day${s.current === 1 ? '' : 's'}</tspan></text>
    <text x="${right + 14}" y="254" fill="#666" font-size="11">Longest ever: ${s.longest} days</text>
    <rect x="${right + 222}" y="172" width="214" height="96" rx="10" fill="${C.panel}" stroke="#222"/>
    <text x="${right + 236}" y="194" fill="${C.muted}" font-size="12">Coding personality</text>
    <text x="${right + 236}" y="230" fill="${C.text}" font-size="20" font-weight="700">${p.icon} ${esc(p.name)}</text>
    <text x="${right + 236}" y="254" fill="#666" font-size="11">${fmt(d.lifetime)} contributions since ${new Date(d.viewer.createdAt).getUTCFullYear()}</text>
  </g>`;
  return frame(1000, 290, `${d.viewer.login.toUpperCase()} · CODEPULSE`, `Public + private + organizations · updated ${d.updated}`, body);
}

function activityCard(months) {
  const x0 = 60, y0 = 70, w = 900, h = 170;
  const tot = months.map((m) => SERIES.reduce((s, k) => s + m[k.key], 0));
  const max = Math.max(1, ...tot); const step = niceStep(max);
  const top = Math.ceil(max / step) * step; const slot = w / months.length; const bw = slot * 0.56;
  let grid = '';
  for (let v = 0; v <= top; v += step) {
    const y = y0 + h - (v / top) * h;
    grid += `<line x1="${x0}" x2="${x0 + w}" y1="${y}" y2="${y}" stroke="${C.grid}"/><text x="${x0 - 10}" y="${y + 4}" fill="${C.muted}" font-size="11" text-anchor="end">${fmt(v)}</text>`;
  }
  const bars = months.map((m, i) => {
    let y = y0 + h; const x = x0 + i * slot + (slot - bw) / 2;
    const rects = SERIES.map((sr) => {
      const bh = (m[sr.key] / top) * h; y -= bh;
      return bh > 0 ? `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" fill="${sr.color}"/>` : '';
    }).join('');
    return `<g class="grow" style="animation-delay:${0.05 * i}s">${rects}</g>
      <text x="${x + bw / 2}" y="${y0 + h + 18}" fill="${C.muted}" font-size="11" text-anchor="middle">${m.label}</text>
      ${tot[i] ? `<text x="${x + bw / 2}" y="${y - 6}" fill="${C.text}" font-size="10" text-anchor="middle">${fmt(tot[i])}</text>` : ''}`;
  }).join('');
  const legend = SERIES.map((sr, i) => `<rect x="${60 + i * 140}" y="${y0 + h + 34}" width="10" height="10" rx="2" fill="${sr.color}"/><text x="${76 + i * 140}" y="${y0 + h + 43}" fill="${C.text}" font-size="12">${sr.label}</text>`).join('');
  return frame(1000, 300, 'ACTIVITY · LAST 12 MONTHS', 'Contributions per month, all repositories', `<g class="fade">${grid}</g>${bars}<g class="fade">${legend}</g>`);
}

function niceStep(max) {
  const raw = max / 4; const mag = 10 ** Math.floor(Math.log10(raw)); const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

function languagesCard(langs) {
  const cx = 120, cy = 170, R = 78, r = 50; let a = -Math.PI / 2;
  const arcs = langs.map((l) => {
    const sweep = (l.pct / 100) * Math.PI * 2; const a2 = a + sweep;
    const large = sweep > Math.PI ? 1 : 0;
    const p = (ang, rad) => `${cx + rad * Math.cos(ang)} ${cy + rad * Math.sin(ang)}`;
    const path = sweep >= Math.PI * 2 - 1e-6
      ? `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="${l.color}" stroke-width="${R - r}"/>`
      : `<path d="M ${p(a, R)} A ${R} ${R} 0 ${large} 1 ${p(a2, R)} L ${p(a2, r)} A ${r} ${r} 0 ${large} 0 ${p(a, r)} Z" fill="${l.color}" stroke="${C.bg}" stroke-width="1.5"/>`;
    a = a2; return path;
  }).join('');
  const legend = langs.map((l, i) => `<g class="fade" style="animation-delay:${0.08 * i}s"><circle cx="250" cy="${96 + i * 26}" r="6" fill="${l.color}"/>
    <text x="264" y="${100 + i * 26}" fill="${C.text}" font-size="13">${esc(l.name)}</text>
    <text x="466" y="${100 + i * 26}" fill="${C.muted}" font-size="13" text-anchor="end">${l.pct.toFixed(1)}%</text></g>`).join('');
  return frame(490, 290, 'LANGUAGES', 'weighted by my commits', `<g class="fade">${arcs}<text x="${cx}" y="${cy + 6}" fill="${C.gold}" font-size="15" font-weight="700" text-anchor="middle">${langs.length ? esc(langs[0].name) : '—'}</text></g>${legend}`);
}

function rhythmCard(times) {
  const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const t of times) { const z = zoned(t); grid[z.wd][z.hour]++; }
  const max = Math.max(1, ...grid.flat());
  const x0 = 56, y0 = 70, cw = 16.5, ch = 22;
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const cells = grid.map((row, d) => row.map((v, h) => {
    const o = v === 0 ? 0 : 0.18 + 0.82 * (v / max);
    return `<rect x="${x0 + h * cw}" y="${y0 + d * ch}" width="${cw - 2.5}" height="${ch - 3}" rx="3" fill="${v ? C.gold : '#1c1c1c'}" fill-opacity="${v ? o.toFixed(2) : 1}"><title>${days[d]} ${h}:00 – ${v} commit${v === 1 ? '' : 's'}</title></rect>`;
  }).join('')).join('');
  const labels = days.map((d, i) => `<text x="${x0 - 10}" y="${y0 + i * ch + 14}" fill="${C.muted}" font-size="11" text-anchor="end">${d}</text>`).join('')
    + [0, 6, 12, 18, 23].map((h) => `<text x="${x0 + h * cw + cw / 2}" y="${y0 + 7 * ch + 14}" fill="${C.muted}" font-size="11" text-anchor="middle">${String(h).padStart(2, '0')}h</text>`).join('');
  const busiest = grid.flatMap((row, d) => row.map((v, h) => ({ v, d, h }))).sort((a, b) => b.v - a.v)[0];
  const note = times.length ? `Busiest slot: ${days[busiest.d]} around ${String(busiest.h).padStart(2, '0')}:00 · ${times.length} commits` : 'No commits yet';
  return frame(490, 290, 'WHEN I CODE', `commits by weekday & hour · ${TZ.split('/').pop().replace('_', ' ')}`,
    `<g class="fade">${cells}${labels}<text x="24" y="${y0 + 7 * ch + 40}" fill="#666" font-size="11">${esc(note)}</text></g>`);
}

function topReposCard(byRepo, login) {
  const top = byRepo.filter((r) => !r.repository.isPrivate).sort((a, b) => b.contributions.totalCount - a.contributions.totalCount).slice(0, 3);
  const max = Math.max(1, ...top.map((r) => r.contributions.totalCount));
  const tw = 309, gap = 12;
  const tiles = top.map((r, i) => {
    const repo = r.repository; const x = 24 + i * (tw + gap); const y = 62;
    const name = repo.nameWithOwner.startsWith(login + '/') ? repo.nameWithOwner.slice(login.length + 1) : repo.nameWithOwner;
    const kind = repo.owner.login === login ? 'Personal' : repo.owner.__typename === 'Organization' ? 'Organization' : 'Collaborator';
    const lang = repo.primaryLanguage;
    const n = r.contributions.totalCount; const bw = ((tw - 28) * n) / max;
    const label = name.length > 30 ? name.slice(0, 29) + '…' : name;
    return `<g class="fade" style="animation-delay:${0.15 * i}s"><rect x="${x}" y="${y}" width="${tw}" height="92" rx="10" fill="${C.panel}" stroke="#222"/>
      <text x="${x + 14}" y="${y + 26}" fill="${C.gold}" font-size="15" font-weight="700">#${i + 1}</text>
      <text x="${x + 44}" y="${y + 26}" fill="${C.text}" font-size="15" font-weight="600">${esc(label)}</text>
      <text x="${x + 14}" y="${y + 48}" fill="${C.muted}" font-size="12">${fmt(n)} commits · ${kind}${lang ? ` · ` : ''}</text>
      ${lang ? `<circle cx="${x + 14 + measure(`${fmt(n)} commits · ${kind} · `) + 5}" cy="${y + 44}" r="4.5" fill="${lang.color || C.gold}"/><text x="${x + 14 + measure(`${fmt(n)} commits · ${kind} · `) + 13}" y="${y + 48}" fill="${C.muted}" font-size="12">${esc(lang.name)}</text>` : ''}
      <rect x="${x + 14}" y="${y + 66}" width="${tw - 28}" height="8" rx="4" fill="#222"/>
      <rect x="${x + 14}" y="${y + 66}" width="${Math.max(bw, 6)}" height="8" rx="4" fill="${C.gold}"/></g>`;
  }).join('');
  return frame(1000, 176, 'TOP REPOSITORIES', 'public repos · by my commits · last 12 months', tiles);
}
// Rough text width for 12px sans-serif (no DOM in Node).
function measure(t) { return [...t].reduce((w, ch) => w + (/[ilI.,·:'|!]/.test(ch) ? 3.4 : /[mwMW]/.test(ch) ? 10 : /[A-Z0-9]/.test(ch) ? 7.8 : 6.6), 0); }

// ---------------- main ----------------
const data = await collect();
const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(data.now);
const byRepo = data.byRepo;
const view = {
  ...data,
  streak: streaks(data.days, todayKey),
  personality: personality(data.times),
  reach: reach(byRepo, data.viewer.login),
  updated: new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' }).format(data.now),
};
mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/overview.svg`, overviewCard(view));
writeFileSync(`${OUT}/activity.svg`, activityCard(data.months));
writeFileSync(`${OUT}/languages.svg`, languagesCard(languages(byRepo)));
writeFileSync(`${OUT}/rhythm.svg`, rhythmCard(data.times));
writeFileSync(`${OUT}/top-repos.svg`, topReposCard(byRepo, data.viewer.login));
console.log(`Wrote 5 cards to ${OUT}: ${data.times.length} commit timestamps, ${byRepo.length} repositories, lifetime ${data.lifetime} contributions.`);
