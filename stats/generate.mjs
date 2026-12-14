// CodePulse profile stats: renders GitHub activity cards (public + private + organizations) as SVG,
// in several themes. Usage: GH_TOKEN=<token with repo, read:org> node stats/generate.mjs [outDir]
// Private repositories only contribute to totals; their names are never written to the cards
// (in the top-repositories card a private repository shows its stats under a masked title).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = process.env.GH_TOKEN;
const TZ = process.env.STATS_TZ || 'Asia/Kolkata';
const OUT = process.argv[2] || 'dist';
if (!TOKEN) throw new Error('GH_TOKEN is required');

// ---------------- themes ----------------
// anim: 0 = static, 1 = gentle fades, 2 = everything (glow, shimmer, typing, scanlines)
const THEMES = {
  gold: { dir: '', anim: 1, bg: '#0d0d0d', panel: '#151515', border: '#2a2400', stroke: '#222', accent: '#FFD700', accent2: '#FFC200', text: '#e6e6e6', muted: '#8a8a8a', faint: '#666', grid: '#262626', empty: '#1c1c1c',
    series: ['#FFD700', '#FF9F1C', '#E9E3C9', '#8C7A2E'], heat: '#FFD700', langs: null, artDim: '#5c4a12', artBright: '#FFD700', good: '#9ece6a', bad: '#f7768e' },
  mono: { dir: 'mono', anim: 0, bg: '#0a0a0a', panel: '#111111', border: '#262626', stroke: '#1f1f1f', accent: '#fafafa', accent2: '#a3a3a3', text: '#e5e5e5', muted: '#8a8a8a', faint: '#5c5c5c', grid: '#1c1c1c', empty: '#171717',
    series: ['#fafafa', '#a3a3a3', '#6b6b6b', '#404040'], heat: '#fafafa', langs: ['#fafafa', '#d4d4d4', '#a3a3a3', '#737373', '#525252', '#404040', '#2a2a2a'], artDim: '#3d3d3d', artBright: '#fafafa', good: '#d4d4d4', bad: '#737373' },
  catppuccin: { dir: 'catppuccin', anim: 1, bg: '#1e1e2e', panel: '#181825', border: '#313244', stroke: '#313244', accent: '#cba6f7', accent2: '#89b4fa', text: '#cdd6f4', muted: '#9399b2', faint: '#6c7086', grid: '#313244', empty: '#262637',
    series: ['#cba6f7', '#89b4fa', '#a6e3a1', '#fab387'], heat: '#cba6f7', langs: ['#cba6f7', '#89b4fa', '#94e2d5', '#a6e3a1', '#f9e2af', '#fab387', '#585b70'], artDim: '#7f849c', artBright: '#cba6f7', good: '#a6e3a1', bad: '#f38ba8' },
  neon: { dir: 'neon', anim: 2, bg: '#0d0b14', panel: '#15121f', border: '#3b2a5c', stroke: '#2a2340', accent: '#f472b6', accent2: '#22d3ee', accent3: '#a78bfa', text: '#e2e8f0', muted: '#8b89a8', faint: '#5f5c7a', grid: '#221d33', empty: '#1a1626',
    series: ['#22d3ee', '#f472b6', '#a78bfa', '#34d399'], heat: '#22d3ee', langs: ['#22d3ee', '#f472b6', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#475569'], artDim: '#7a5cc4', artBright: '#22d3ee', good: '#34d399', bad: '#fb7185' },
};
const SERIES_KEYS = [['commits', 'Commits'], ['prs', 'Pull requests'], ['reviews', 'Reviews'], ['issues', 'Issues']];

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REPO_FIELDS = `id nameWithOwner isPrivate pushedAt owner { login __typename }
  defaultBranchRef { name } primaryLanguage { name color }
  languages(first: 8, orderBy: { field: SIZE, direction: DESC }) { totalSize edges { size node { name color } } }`;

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

// My commits on a repo's default branch since `since`.
async function myCommits(repo, authorId, since) {
  const out = []; let after = null;
  if (!repo.defaultBranchRef) return out;
  for (let page = 0; page < 50; page++) {
    const d = await gql(`query($id: ID!, $author: ID!, $since: GitTimestamp!, $after: String) { node(id: $id) { ... on Repository {
      defaultBranchRef { target { ... on Commit { history(first: 100, after: $after, since: $since, author: { id: $author }) {
        pageInfo { hasNextPage endCursor } nodes { authoredDate additions deletions } } } } } } } }`,
      { id: repo.id, author: authorId, since: since.toISOString(), after });
    const h = d.node?.defaultBranchRef?.target?.history;
    if (!h) break;
    out.push(...h.nodes);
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
  const { viewer } = await gql(`query { viewer { login name id createdAt
    organizations(first: 100) { totalCount } followers { totalCount }
    repositories(first: 100, ownerAffiliations: OWNER) { totalCount nodes { stargazerCount } } } }`);
  const me = viewer.login;

  const byRepo = []; const commits = [];
  for (const repo of await allRepos(yearAgo)) {
    const c = await myCommits(repo, viewer.id, yearAgo);
    if (!c.length) continue;
    byRepo.push({ repository: repo, contributions: { totalCount: c.length } });
    commits.push(...c);
  }
  const times = commits.map((c) => c.authoredDate);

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
    additions: commits.reduce((s, c) => s + c.additions, 0), deletions: commits.reduce((s, c) => s + c.deletions, 0),
    ownedRepos: viewer.repositories.totalCount, stars: viewer.repositories.nodes.reduce((s, r) => s + r.stargazerCount, 0),
    followers: viewer.followers.totalCount,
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
  const totals = new Map();
  for (const r of byRepo) {
    const { totalSize, edges } = r.repository.languages;
    if (!totalSize) continue;
    for (const e of edges) {
      const prev = totals.get(e.node.name) || { name: e.node.name, color: e.node.color || '#888', w: 0 };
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

function uptime(createdAt, now) {
  const a = new Date(createdAt);
  let y = now.getUTCFullYear() - a.getUTCFullYear(); let m = now.getUTCMonth() - a.getUTCMonth(); let d = now.getUTCDate() - a.getUTCDate();
  if (d < 0) { m--; d += new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).getUTCDate(); }
  if (m < 0) { y--; m += 12; }
  const p = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return `${p(y, 'year')}, ${p(m, 'month')}, ${p(d, 'day')}`;
}

// ---------------- SVG helpers ----------------
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmt = (n) => (n >= 100000 ? `${Math.round(n / 1000)}k` : n.toLocaleString('en-US'));
const FONT = `font-family="'Segoe UI', Ubuntu, 'Helvetica Neue', Arial, sans-serif"`;
const MONO = `font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace"`;

function styles(T) {
  if (!T.anim) return '';
  let css = `.fade{opacity:0;animation:fade .8s ease forwards}@keyframes fade{to{opacity:1}}
.grow{transform-box:fill-box;transform-origin:bottom;animation:grow .9s ease-out both}@keyframes grow{from{transform:scaleY(0)}}`;
  if (T.anim > 1) {
    css += `.glow{filter:url(#glow)}.pulse{stroke-dasharray:60;stroke-dashoffset:60;animation:dash 1.6s ease forwards,flick 3s ease-in-out 1.6s infinite}
@keyframes dash{to{stroke-dashoffset:0}}@keyframes flick{0%,100%{opacity:1}50%{opacity:.55}}
.blink{animation:blink 1s steps(1) infinite}@keyframes blink{50%{opacity:0}}`;
  }
  return `<style>${css}</style>`;
}

function defs(T) {
  if (T.anim < 2) return '';
  return `<defs>
  <filter id="glow" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="2.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
  <linearGradient id="shine" x1="0" x2="1" y1="0" y2="0">
    <stop offset="0" stop-color="${T.accent}"/><stop offset=".5" stop-color="${T.accent2}"/><stop offset="1" stop-color="${T.accent3}"/>
    <animateTransform attributeName="gradientTransform" type="translate" values="-1 0;1 0;-1 0" dur="6s" repeatCount="indefinite"/>
  </linearGradient>
  <linearGradient id="edge" x1="0" x2="1"><stop offset="0" stop-color="${T.accent}"/><stop offset="1" stop-color="${T.accent2}"/></linearGradient>
</defs>`;
}

function frame(T, w, h, title, subtitle, body) {
  const titleFill = T.anim > 1 ? 'url(#shine)' : T.accent;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" ${FONT}>
${styles(T)}${defs(T)}
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="12" fill="${T.bg}" stroke="${T.anim > 1 ? 'url(#edge)' : T.border}" stroke-opacity="${T.anim > 1 ? 0.55 : 1}"/>
<g class="fade">
  <path class="pulse${T.anim > 1 ? ' glow' : ''}" d="M24 34h7l4-10 6 20 4-10h7" fill="none" stroke="${T.anim > 1 ? T.accent2 : T.accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="62" y="39" fill="${titleFill}" font-size="18" font-weight="700" letter-spacing="0.5"${T.anim > 1 ? ' class="glow"' : ''}>${esc(title)}</text>
  ${subtitle ? `<text x="${w - 24}" y="38" fill="${T.muted}" font-size="12" text-anchor="end">${esc(subtitle)}</text>` : ''}
</g>
${body}
</svg>`;
}

const delay = (T, s) => (T.anim ? ` style="animation-delay:${s}s"` : '');

function overviewCard(T, d) {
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
    return `<g class="fade"${delay(T, 0.1 * i)}><rect x="${x}" y="${y0}" width="${tw}" height="86" rx="10" fill="${T.panel}" stroke="${T.stroke}"/>
      <text x="${x + 14}" y="${y0 + 24}" fill="${T.muted}" font-size="12">${label}</text>
      <text x="${x + 14}" y="${y0 + 56}" fill="${i === 0 ? (T.anim > 1 ? 'url(#shine)' : T.accent) : T.text}" font-size="28" font-weight="700">${fmt(val)}</text>
      <text x="${x + 14}" y="${y0 + 75}" fill="${T.faint}" font-size="11">${sub}</text></g>`;
  }).join('');

  const s = d.streak; const p = d.personality; const r = d.reach;
  const sumR = r.own + r.org + r.others || 1; const bw = 470; let bx = 24;
  const parts = [['Personal', r.own, T.series[0]], ['Organizations', r.org, T.series[1]], ['Others', r.others, T.series[2]]];
  const seg = parts.filter(([, v]) => v > 0).map(([, v, col]) => {
    const w = (v / sumR) * bw; const out = `<rect x="${bx}" y="200" width="${Math.max(w, 2)}" height="12" fill="${col}"/>`; bx += w; return out;
  }).join('');
  const segLegend = parts.map(([l, v, col], i) => `<circle cx="${30 + i * 160}" cy="232" r="5" fill="${col}"/><text x="${40 + i * 160}" y="236" fill="${T.text}" font-size="12">${l} <tspan fill="${T.muted}">${Math.round((v / sumR) * 100)}%</tspan></text>`).join('');
  const orgs = d.viewer.organizations.totalCount;
  const right = 540;
  const body = `${tileSvg}
  <g class="fade"${delay(T, 0.6)}>
    <text x="24" y="186" fill="${T.muted}" font-size="12">Where my commits go</text>
    <clipPath id="bar"><rect x="24" y="200" width="${bw}" height="12" rx="6"/></clipPath><g clip-path="url(#bar)">${seg}</g>
    ${segLegend}
    <text x="24" y="262" fill="${T.faint}" font-size="11">${r.pub} public + ${r.priv} private repositories · ${orgs} organization${orgs === 1 ? '' : 's'}</text>
  </g>
  <g class="fade"${delay(T, 0.8)}>
    <rect x="${right}" y="172" width="210" height="96" rx="10" fill="${T.panel}" stroke="${T.stroke}"/>
    <text x="${right + 14}" y="194" fill="${T.muted}" font-size="12">🔥 Current streak</text>
    <text x="${right + 14}" y="230" fill="${T.anim > 1 ? 'url(#shine)' : T.accent}" font-size="30" font-weight="700">${s.current}<tspan font-size="14" fill="${T.muted}"> day${s.current === 1 ? '' : 's'}</tspan></text>
    <text x="${right + 14}" y="254" fill="${T.faint}" font-size="11">Longest ever: ${s.longest} days</text>
    <rect x="${right + 222}" y="172" width="214" height="96" rx="10" fill="${T.panel}" stroke="${T.stroke}"/>
    <text x="${right + 236}" y="194" fill="${T.muted}" font-size="12">Coding personality</text>
    <text x="${right + 236}" y="230" fill="${T.text}" font-size="20" font-weight="700">${p.icon} ${esc(p.name)}</text>
    <text x="${right + 236}" y="254" fill="${T.faint}" font-size="11">${fmt(d.lifetime)} contributions since ${new Date(d.viewer.createdAt).getUTCFullYear()}</text>
  </g>`;
  return frame(T, 1000, 290, `${d.viewer.login.toUpperCase()} · CODEPULSE`, `Public + private + organizations · updated ${d.updated}`, body);
}

function niceStep(max) {
  const raw = max / 4; const mag = 10 ** Math.floor(Math.log10(raw)); const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

function activityCard(T, months) {
  const x0 = 60, y0 = 70, w = 900, h = 170;
  const tot = months.map((m) => SERIES_KEYS.reduce((s, [k]) => s + m[k], 0));
  const max = Math.max(1, ...tot); const step = niceStep(max);
  const top = Math.ceil(max / step) * step; const slot = w / months.length; const bw = slot * 0.56;
  let grid = '';
  for (let v = 0; v <= top; v += step) {
    const y = y0 + h - (v / top) * h;
    grid += `<line x1="${x0}" x2="${x0 + w}" y1="${y}" y2="${y}" stroke="${T.grid}"/><text x="${x0 - 10}" y="${y + 4}" fill="${T.muted}" font-size="11" text-anchor="end">${fmt(v)}</text>`;
  }
  const bars = months.map((m, i) => {
    let y = y0 + h; const x = x0 + i * slot + (slot - bw) / 2;
    const rects = SERIES_KEYS.map(([k], si) => {
      const bh = (m[k] / top) * h; y -= bh;
      return bh > 0 ? `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" fill="${T.series[si]}"/>` : '';
    }).join('');
    return `<g class="grow${T.anim > 1 ? ' glow' : ''}"${delay(T, 0.05 * i)}>${rects}</g>
      <text x="${x + bw / 2}" y="${y0 + h + 18}" fill="${T.muted}" font-size="11" text-anchor="middle">${m.label}</text>
      ${tot[i] ? `<text x="${x + bw / 2}" y="${y - 6}" fill="${T.text}" font-size="10" text-anchor="middle">${fmt(tot[i])}</text>` : ''}`;
  }).join('');
  const legend = SERIES_KEYS.map(([, label], i) => `<rect x="${60 + i * 140}" y="${y0 + h + 34}" width="10" height="10" rx="2" fill="${T.series[i]}"/><text x="${76 + i * 140}" y="${y0 + h + 43}" fill="${T.text}" font-size="12">${label}</text>`).join('');
  return frame(T, 1000, 300, 'ACTIVITY · LAST 12 MONTHS', 'Contributions per month, all repositories', `<g class="fade">${grid}</g>${bars}<g class="fade">${legend}</g>`);
}

function languagesCard(T, langs0) {
  const langs = langs0.map((l, i) => ({ ...l, color: T.langs ? (l.name === 'Other' ? T.langs[6] : T.langs[i]) : l.color }));
  const cx = 120, cy = 170, R = 78, r = 50; let a = -Math.PI / 2;
  const arcs = langs.map((l) => {
    const sweep = (l.pct / 100) * Math.PI * 2; const a2 = a + sweep;
    const large = sweep > Math.PI ? 1 : 0;
    const p = (ang, rad) => `${cx + rad * Math.cos(ang)} ${cy + rad * Math.sin(ang)}`;
    const path = sweep >= Math.PI * 2 - 1e-6
      ? `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="${l.color}" stroke-width="${R - r}"/>`
      : `<path d="M ${p(a, R)} A ${R} ${R} 0 ${large} 1 ${p(a2, R)} L ${p(a2, r)} A ${r} ${r} 0 ${large} 0 ${p(a, r)} Z" fill="${l.color}" stroke="${T.bg}" stroke-width="1.5"/>`;
    a = a2; return path;
  }).join('');
  const spin = T.anim > 1 ? `<animateTransform attributeName="transform" type="rotate" from="-90 ${cx} ${cy}" to="0 ${cx} ${cy}" dur="1.2s" fill="freeze"/>` : '';
  const legend = langs.map((l, i) => `<g class="fade"${delay(T, 0.08 * i)}><circle cx="250" cy="${96 + i * 26}" r="6" fill="${l.color}"/>
    <text x="264" y="${100 + i * 26}" fill="${T.text}" font-size="13">${esc(l.name)}</text>
    <text x="466" y="${100 + i * 26}" fill="${T.muted}" font-size="13" text-anchor="end">${l.pct.toFixed(1)}%</text></g>`).join('');
  return frame(T, 490, 290, 'LANGUAGES', 'weighted by my commits',
    `<g class="fade${T.anim > 1 ? ' glow' : ''}">${arcs}${spin}</g><text x="${cx}" y="${cy + 6}" fill="${T.anim > 1 ? 'url(#shine)' : T.accent}" font-size="15" font-weight="700" text-anchor="middle">${langs.length ? esc(langs[0].name) : '—'}</text>${legend}`);
}

function rhythmCard(T, times) {
  const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const t of times) { const z = zoned(t); grid[z.wd][z.hour]++; }
  const max = Math.max(1, ...grid.flat());
  const x0 = 56, y0 = 70, cw = 16.5, ch = 22;
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const cells = grid.map((row, d) => row.map((v, h) => {
    const o = v === 0 ? 1 : 0.18 + 0.82 * (v / max);
    const twinkle = T.anim > 1 && v / max > 0.6 ? `<animate attributeName="fill-opacity" values="${o.toFixed(2)};0.35;${o.toFixed(2)}" dur="${(2 + ((d * 24 + h) % 5) * 0.4).toFixed(1)}s" repeatCount="indefinite"/>` : '';
    return `<rect x="${x0 + h * cw}" y="${y0 + d * ch}" width="${cw - 2.5}" height="${ch - 3}" rx="3" fill="${v ? T.heat : T.empty}" fill-opacity="${o.toFixed(2)}"><title>${days[d]} ${h}:00 – ${v} commit${v === 1 ? '' : 's'}</title>${twinkle}</rect>`;
  }).join('')).join('');
  const labels = days.map((d, i) => `<text x="${x0 - 10}" y="${y0 + i * ch + 14}" fill="${T.muted}" font-size="11" text-anchor="end">${d}</text>`).join('')
    + [0, 6, 12, 18, 23].map((h) => `<text x="${x0 + h * cw + cw / 2}" y="${y0 + 7 * ch + 14}" fill="${T.muted}" font-size="11" text-anchor="middle">${String(h).padStart(2, '0')}h</text>`).join('');
  const busiest = grid.flatMap((row, d) => row.map((v, h) => ({ v, d, h }))).sort((a, b) => b.v - a.v)[0];
  const note = times.length ? `Busiest slot: ${days[busiest.d]} around ${String(busiest.h).padStart(2, '0')}:00 · ${fmt(times.length)} commits` : 'No commits yet';
  return frame(T, 490, 290, 'WHEN I CODE', `commits by weekday & hour · ${TZ.split('/').pop().replace('_', ' ')}`,
    `<g class="fade">${cells}${labels}<text x="24" y="${y0 + 7 * ch + 40}" fill="${T.faint}" font-size="11">${esc(note)}</text></g>`);
}

// Rough text width for 12px sans-serif (no DOM in Node).
function measure(t) { return [...t].reduce((w, ch) => w + (/[ilI.,·:'|!]/.test(ch) ? 3.4 : /[mwMW]/.test(ch) ? 10 : /[A-Z0-9]/.test(ch) ? 7.8 : 6.6), 0); }

// Masked titles for private repositories: commits, type and language are shown, the name never is.
const SECRET_TITLES = ["Something's cooking", 'Top secret build', 'Under wraps'];

function topReposCard(T, byRepo, login) {
  const top = [...byRepo].sort((a, b) => b.contributions.totalCount - a.contributions.totalCount).slice(0, 3);
  const max = Math.max(1, ...top.map((r) => r.contributions.totalCount));
  const tw = 309, gap = 12; let secret = 0;
  const tiles = top.map((r, i) => {
    const repo = r.repository; const x = 24 + i * (tw + gap); const y = 62;
    const kind = repo.owner.login === login ? 'Personal' : repo.owner.__typename === 'Organization' ? 'Organization' : 'Collaborator';
    const lang = repo.primaryLanguage;
    const n = r.contributions.totalCount; const bw = ((tw - 28) * n) / max;
    let title;
    if (repo.isPrivate) {
      const label = SECRET_TITLES[secret++ % SECRET_TITLES.length];
      // Animated ellipsis in the full-animation theme, a plain one otherwise.
      const dots = T.anim > 1
        ? [0, 1, 2].map((k) => `<tspan>.<animate attributeName="opacity" values="0;1;1;0" keyTimes="0;${(0.2 + k * 0.2).toFixed(1)};0.85;1" dur="1.6s" repeatCount="indefinite"/></tspan>`).join('')
        : '…';
      title = `<tspan fill="${T.muted}">🔒 </tspan><tspan fill="${T.text}" font-style="italic">${esc(label)}</tspan><tspan fill="${T.text}">${dots}</tspan>`;
    } else {
      const name = repo.nameWithOwner.startsWith(login + '/') ? repo.nameWithOwner.slice(login.length + 1) : repo.nameWithOwner;
      title = `<tspan fill="${T.text}">${esc(name.length > 30 ? name.slice(0, 29) + '…' : name)}</tspan>`;
    }
    const meta = `${fmt(n)} commits · ${repo.isPrivate ? 'Private · ' : ''}${kind}`;
    const langSpan = lang ? ` · <tspan fill="${lang.color || T.accent}">●</tspan> ${esc(lang.name)}` : '';
    const barFill = T.anim > 1 ? 'url(#shine)' : T.accent;
    const grow = T.anim > 1 ? `<animate attributeName="width" from="0" to="${Math.max(bw, 6)}" dur="1.2s" fill="freeze"/>` : '';
    return `<g class="fade"${delay(T, 0.15 * i)}><rect x="${x}" y="${y}" width="${tw}" height="92" rx="10" fill="${T.panel}" stroke="${T.stroke}"${repo.isPrivate ? ' stroke-dasharray="5 4"' : ''}/>
      <text x="${x + 14}" y="${y + 26}" fill="${T.anim > 1 ? T.accent2 : T.accent}" font-size="15" font-weight="700">#${i + 1}</text>
      <text x="${x + 44}" y="${y + 26}" font-size="15" font-weight="600">${title}</text>
      <text x="${x + 14}" y="${y + 48}" fill="${T.muted}" font-size="12">${esc(meta)}${langSpan}</text>
      <rect x="${x + 14}" y="${y + 66}" width="${tw - 28}" height="8" rx="4" fill="${T.empty}"/>
      <rect x="${x + 14}" y="${y + 66}" width="${Math.max(bw, 6)}" height="8" rx="4" fill="${barFill}">${grow}</rect></g>`;
  }).join('');
  return frame(T, 1000, 176, 'TOP REPOSITORIES', 'by my commits · last 12 months · private repos stay anonymous', tiles);
}

// Terminal "neofetch" card: ASCII avatar on the left, profile + live GitHub stats on the right.
function neofetchCard(T, d, profile, ascii, toneMap, logo, logoToneMap) {
  const t = d.totals;
  const W = 58; // characters per info line
  const CW = 8.4, LH = 19, FS = 14; // char width, line height, font size (info column)
  const art = ascii.split('\n');
  const tone = (toneMap || '').split('\n');
  const AW = Math.max(...art.map((l) => [...l].length));
  // Fit the portrait into ~440px; character cells keep a 0.485 width/height ratio so it isn't squashed.
  const ACW = 440 / AW; const ALH = ACW / 0.485; const AFS = ALH * 0.9;
  const x0 = 28, ix = x0 + AW * ACW + 34, y0 = 46;
  const key = T.anim > 1 ? T.accent2 : T.accent;
  const head = T.anim > 1 ? T.accent : T.accent2;

  const lines = [];
  const kv = (k, v) => {
    const dots = Math.max(1, W - k.length - String(v).length - 3);
    lines.push([[k, key], [': ', T.faint], ['.'.repeat(dots) + ' ', T.faint], [String(v), T.text]]);
  };
  const header = (label) => lines.push([[`- ${label} `, head], ['—'.repeat(Math.max(2, W - label.length - 3)), T.faint]]);
  const blank = () => lines.push([]);
  lines.push([[profile.prompt, head], [' ' + '—'.repeat(Math.max(2, W - profile.prompt.length - 1)), T.faint]]);
  for (const sec of profile.sections) {
    if (sec.title) header(sec.title);
    for (const [k, v] of sec.rows) kv(k, v === '{uptime}' ? uptime(d.viewer.createdAt, d.now) : v);
    blank();
  }
  header('GitHub Stats');
  kv('Repos', `${t.ownedRepos} {Contributed: ${t.repos}} | Stars: ${fmt(t.stars)}`);
  kv('Commits (1y)', `${fmt(t.commits)} | Followers: ${fmt(t.followers)}`);
  kv('PRs (1y)', `${fmt(t.prs)} | Streak: ${d.streak.current}d (best ${d.streak.longest}d)`);
  {
    const net = fmt(t.additions - t.deletions); const add = `${fmt(t.additions)}++`; const del = `${fmt(t.deletions)}--`;
    const v = `${net} ( ${add}, ${del} )`; const k = 'Lines of Code (1y)';
    const dots = Math.max(1, W - k.length - v.length - 3);
    lines.push([[k, key], [': ', T.faint], ['.'.repeat(dots) + ' ', T.faint], [net + ' ( ', T.text], [add, T.good], [', ', T.text], [del, T.bad], [' )', T.text]]);
  }

  const w = Math.round(ix + W * CW + 28);
  const lerp = (c1, c2, k) => '#' + [1, 3, 5].map((o) => Math.round(parseInt(c1.slice(o, o + 2), 16) * (1 - k) + parseInt(c2.slice(o, o + 2), 16) * k).toString(16).padStart(2, '0')).join('');
  // 'W' marks white parts of the logo; digits 1-9 are brightness levels on the theme's dim -> bright scale.
  const toneColor = (t) => (t === 'W' ? T.text : lerp(T.artDim, T.artBright, (Number(t) - 1) / 8));
  const artH = art.length * ALH;
  const artTop = y0 - FS + Math.max(0, (lines.length * LH - artH) / 2) + AFS;
  const h = Math.max(y0 + lines.length * LH, artTop + artH) + 24;
  // One <text> per row; runs of the same brightness tone share a tspan.
  const rowSvg = (l, tl, y, attrs = '') => {
    const chars = [...l]; if (!l.trim()) return '';
    let spans = '', run = '', cur = null;
    chars.forEach((ch, j) => {
      const t = tl[j] && tl[j] !== '0' ? tl[j] : (ch.trim() && ch !== '\u2800' ? '5' : '0');
      if (t !== cur && run) { spans += `<tspan fill="${cur === '0' ? 'none' : toneColor(cur)}">${esc(run)}</tspan>`; run = ''; }
      cur = t; run += ch;
    });
    if (run) spans += `<tspan fill="${cur === '0' ? 'none' : toneColor(cur)}">${esc(run)}</tspan>`;
    return `<text x="${x0}" y="${y.toFixed(1)}" font-size="${AFS}" xml:space="preserve" textLength="${(chars.length * ACW).toFixed(1)}" lengthAdjust="spacingAndGlyphs"${attrs}>${spans}</text>`;
  };

  // Photo <-> logo morph: hold the photo, a scan sweeps down flipping each row to the logo,
  // hold the logo, the next sweep flips back. Rows switch the moment the scanline passes them.
  const logoRows = logo ? logo.split('\n') : null;
  const morph = Boolean(logoRows && T.anim);
  const P = 12.5, HOLD1 = 4.5, SWEEP = 1.5, HOLD2 = 4.5; // seconds (P leaves slack so every keyTime stays <= 1)
  const sw1 = HOLD1, sw2 = HOLD1 + SWEEP + HOLD2;
  const kt = (t) => (t / P).toFixed(4);
  const scanTop = artTop - AFS, scanBot = artTop + artH - AFS;
  // A row flips the moment the scanline reaches its middle; f = how far down the sweep that is.
  const flip = (y, showFirst) => {
    const f = Math.min(1, Math.max(0, (y - AFS * 0.55 - scanTop) / (scanBot - scanTop)));
    const a1 = sw1 + SWEEP * f; const a2 = sw2 + SWEEP * f; const e = 0.02;
    const [v0, v1] = showFirst ? ['1', '0'] : ['0', '1'];
    return `<animate attributeName="opacity" values="${v0};${v0};${v1};${v1};${v0};${v0}" keyTimes="0;${kt(a1)};${kt(a1 + e)};${kt(a2)};${kt(a2 + e)};1" dur="${P}s" repeatCount="indefinite"/>`;
  };
  const logoTop = morph ? artTop + (artH - logoRows.length * ALH) / 2 : 0;
  const logoTone = (logoToneMap || '').split('\n');
  const artSvg = art.map((l, i) => {
    const el = rowSvg(l, [...(tone[i] || '')], artTop + i * ALH, T.anim ? ` class="fade"${delay(T, 0.025 * i)}` : '');
    return morph && el ? `<g>${flip(artTop + i * ALH, true)}${el}</g>` : el;
  }).join('') + (morph ? logoRows.map((l, i) => {
    const el = rowSvg(l, [...(logoTone[i] || '')], logoTop + i * ALH);
    return el ? `<g opacity="0">${flip(logoTop + i * ALH, false)}${el}</g>` : '';
  }).join('') : '');
  // A quick horizontal glitch on the whole portrait at each switch.
  const jitter = morph && T.anim > 1
    ? `<animateTransform attributeName="transform" type="translate" dur="${P}s" repeatCount="indefinite" values="0 0;0 0;-4 0;3 0;0 0;0 0;-4 0;3 0;0 0;0 0" keyTimes="0;${kt(sw1 - 0.15)};${kt(sw1 - 0.1)};${kt(sw1 - 0.05)};${kt(sw1)};${kt(sw2 - 0.15)};${kt(sw2 - 0.1)};${kt(sw2 - 0.05)};${kt(sw2)};1"/>`
    : '';

  const lineSvg = lines.map((segs, i) => {
    if (!segs.length) return '';
    const text = segs.map(([s]) => s).join('');
    const y = y0 + i * LH;
    const spans = segs.map(([s, c]) => `<tspan fill="${c}">${esc(s)}</tspan>`).join('');
    const el = `<text x="${ix}" y="${y}" font-size="${FS}" xml:space="preserve" textLength="${(text.length * CW).toFixed(1)}" lengthAdjust="spacingAndGlyphs">${spans}</text>`;
    if (T.anim > 1) {
      const begin = (0.35 + i * 0.16).toFixed(2);
      return `<clipPath id="ln${i}"><rect x="${ix - 2}" y="${y - FS}" height="${LH}" width="0"><animate attributeName="width" from="0" to="${(text.length * CW + 4).toFixed(1)}" begin="${begin}s" dur="0.35s" fill="freeze"/></rect></clipPath><g clip-path="url(#ln${i})">${el}</g>`;
    }
    return T.anim ? `<g class="fade"${delay(T, 0.25 + i * 0.05)}>${el}</g>` : el;
  }).join('');

  const lastY = y0 + (lines.length - 1) * LH;
  const lastLen = lines[lines.length - 1].map(([s]) => s).join('').length;
  const cursor = T.anim > 1
    ? `<g opacity="0"><animate attributeName="opacity" from="0" to="1" begin="${(0.7 + lines.length * 0.16).toFixed(2)}s" dur="0.01s" fill="freeze"/><rect class="blink" x="${ix + lastLen * CW + 8}" y="${lastY - FS + 2}" width="9" height="${FS + 2}" fill="${T.accent2}"/></g>`
    : '';
  const scan = T.anim > 1
    ? (morph
      // In sync with the morph: sweeps during each switch, idles faintly at the top while holding.
      ? `<rect x="${x0 - 8}" y="${scanTop}" width="${AW * ACW + 16}" height="3" fill="${T.accent2}" class="glow">
          <animate attributeName="y" dur="${P}s" repeatCount="indefinite" values="${scanTop};${scanTop};${scanBot};${scanTop};${scanTop};${scanBot};${scanTop};${scanTop}" keyTimes="0;${kt(sw1)};${kt(sw1 + SWEEP)};${kt(sw1 + SWEEP + 0.01)};${kt(sw2)};${kt(sw2 + SWEEP)};${kt(sw2 + SWEEP + 0.01)};1"/>
          <animate attributeName="opacity" dur="${P}s" repeatCount="indefinite" values=".15;.15;.9;.15;.15;.9;.15;.15" keyTimes="0;${kt(sw1)};${kt(sw1 + SWEEP)};${kt(sw1 + SWEEP + 0.01)};${kt(sw2)};${kt(sw2 + SWEEP)};${kt(sw2 + SWEEP + 0.01)};1"/></rect>`
      : `<rect x="${x0 - 8}" y="0" width="${AW * ACW + 16}" height="3" fill="${T.accent2}" opacity=".35" class="glow"><animate attributeName="y" values="${scanTop};${scanBot};${scanTop}" dur="5s" repeatCount="indefinite"/></rect>`)
    : '';
  const artDefs = '';
  const bar = `<circle cx="22" cy="20" r="5" fill="#ff5f57"/><circle cx="40" cy="20" r="5" fill="#febc2e"/><circle cx="58" cy="20" r="5" fill="#28c840"/>
    <text x="${w / 2}" y="24" fill="${T.faint}" font-size="12" text-anchor="middle">${esc(profile.prompt)} — neofetch</text>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h + 14}" viewBox="0 0 ${w} ${h + 14}" ${MONO}>
${styles(T)}${defs(T)}${artDefs}
<rect x="0.5" y="0.5" width="${w - 1}" height="${h + 13}" rx="12" fill="${T.bg}" stroke="${T.anim > 1 ? 'url(#edge)' : T.border}" stroke-opacity="${T.anim > 1 ? 0.55 : 1}"/>
${bar}
<g transform="translate(0,14)">
  <g${T.anim > 1 ? ' class="glow"' : ''}>${jitter}${artSvg}</g>${scan}
  ${lineSvg}${cursor}
</g>
</svg>`;
}

// ---------------- main ----------------
const data = await collect();
const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(data.now);
const view = {
  ...data,
  streak: streaks(data.days, todayKey),
  personality: personality(data.times),
  reach: reach(data.byRepo, data.viewer.login),
  updated: new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' }).format(data.now),
};
const langs = languages(data.byRepo);
const profile = JSON.parse(readFileSync(join(HERE, 'profile.json'), 'utf8'));
const ascii = readFileSync(join(HERE, 'ascii.txt'), 'utf8').replace(/\r/g, '').replace(/\n+$/, '');
let toneMap = '';
try { toneMap = readFileSync(join(HERE, 'ascii-tone.txt'), 'utf8').replace(/\r/g, ''); } catch { /* optional */ }
// Optional logo the portrait morphs into (same character grid as ascii.txt).
let logo = null, logoToneMap = '';
try { logo = readFileSync(join(HERE, 'logo.txt'), 'utf8').replace(/\r/g, '').replace(/\n+$/, ''); } catch { /* no logo */ }
try { logoToneMap = readFileSync(join(HERE, 'logo-tone.txt'), 'utf8').replace(/\r/g, ''); } catch { /* optional */ }

for (const T of Object.values(THEMES)) {
  const dir = join(OUT, T.dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'overview.svg'), overviewCard(T, view));
  writeFileSync(join(dir, 'activity.svg'), activityCard(T, data.months));
  writeFileSync(join(dir, 'languages.svg'), languagesCard(T, langs));
  writeFileSync(join(dir, 'rhythm.svg'), rhythmCard(T, data.times));
  writeFileSync(join(dir, 'top-repos.svg'), topReposCard(T, data.byRepo, data.viewer.login));
  writeFileSync(join(dir, 'neofetch.svg'), neofetchCard(T, view, profile, ascii, toneMap, logo, logoToneMap));
}
console.log(`Wrote ${Object.keys(THEMES).length} themes to ${OUT}: ${data.times.length} commits, ${data.byRepo.length} repositories, lifetime ${data.lifetime} contributions.`);
