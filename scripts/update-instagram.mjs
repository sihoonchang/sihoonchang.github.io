// 인스타그램(@zululove333) 새 게시물 → 사이트 02 카드뉴스 고리 자동 반영
// GitHub Actions가 몇 시간마다 이 파일을 실행한다 (.github/workflows/site.yml).
//
// 인스타그램 게시물은 Behold(behold.so)의 JSON 피드로 읽는다. Behold가 인스타그램 접근 열쇠를 대신 관리해 주어서
// 이쪽에는 비밀값이 필요 없다(피드 주소는 공개돼도 안전함). 무료 요금제: 하루 한 번 갱신, 최근 6개, 월 1,200회 조회.
//
// 1) 피드(data/instagram.json의 feedUrl)를 읽는다.
// 2) data/instagram.json에 없는 게시물이 최신 SHOW개 안에 들면:
//    - 첫 장(여러 장 게시물은 첫 장, 영상은 표지)을 받아 864×1080(4:5)로 맞춰 images/carousel-N/01.jpg로 저장(메타데이터 제거)
//    - 첫 장 속 글씨를 읽어(scripts/ocr-title.mjs) 제목으로 삼는다. 못 읽으면 캡션 첫 줄, 그것도 없으면 빈칸
// 3) 이미 있는 게시물은 제목·사진을 건드리지 않는다(사이트 주인이 고친 제목 보존). 날짜·번호만 비어 있으면 채운다
// 4) 최신순으로 index.html의 <!-- carousel:cards:start --> ~ <!-- carousel:cards:end --> 사이 카드를 다시 만든다
//
// 실행 방법
//   node scripts/update-instagram.mjs            새 게시물 반영
//   node scripts/update-instagram.mjs --check    새 게시물이 있는지만 확인(GITHUB_OUTPUT에 new=true/false).
//                                                IG_FEED_SAVE=파일 이면 받은 피드를 그 파일에 저장(다음 단계가 다시 받지 않게)
//   node scripts/update-instagram.mjs --render   목록(data/instagram.json)으로 카드만 다시 만듦(제목을 손으로 고친 뒤)
// 시험할 때: IG_FEED_FILE=받아둔피드.json 이면 인터넷 대신 파일을 읽음
// 외부 패키지 없이 Node 18 이상 + convert(ImageMagick, webp 지원) + tesseract(한국어)로 돌아간다.

import { readFile, writeFile, mkdir, readdir, rm, mkdtemp } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const SHOW = 12;                                   // 고리에 보여 줄 최신 카드뉴스 수

const root = new URL('..', import.meta.url);
const dataFile = new URL('data/instagram.json', root);
const indexFile = new URL('index.html', root);
const pathOf = (rel) => fileURLToPath(new URL(rel, root));
const mode = process.argv[2] || '';

// ---------- 피드 읽기 ----------
async function loadFeed(url) {
  if (process.env.IG_FEED_FILE) return JSON.parse(await readFile(process.env.IG_FEED_FILE, 'utf8'));
  if (!url) throw new Error('data/instagram.json에 feedUrl이 없음');
  const res = await fetch(url, { headers: { 'user-agent': 'portfolio-sync (+https://sihoonchang.github.io)' } });
  if (!res.ok) throw new Error(`피드 응답 ${res.status}`);
  const feed = await res.json();
  if (process.env.IG_FEED_SAVE) await writeFile(process.env.IG_FEED_SAVE, JSON.stringify(feed));
  return feed;
}

// ---------- 목록 ----------
const shortcodeOf = (url) => (String(url).match(/instagram\.com\/(?:[^/]+\/)?(?:p|reel|tv)\/([^/?#]+)/) || [])[1] || '';
async function nextNumber(posts) {
  let max = 0;
  for (const p of posts) { const m = String(p.image || '').match(/carousel-(\d+)\//); if (m) max = Math.max(max, +m[1]); }
  try { for (const d of await readdir(new URL('images/', root))) { const m = d.match(/^carousel-(\d+)$/); if (m) max = Math.max(max, +m[1]); } } catch (e) { /* 없음 */ }
  return max + 1;
}
// 날짜가 있는 것은 최신순, 날짜를 모르는 것(손으로 넣고 아직 피드에서 못 찾은 것)은 원래 순서대로 맨 뒤
const sortPosts = (posts) => [
  ...posts.filter((p) => p.timestamp).sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
  ...posts.filter((p) => !p.timestamp),
];
// 첫 장 이미지 후보(앞에서부터 시도): Behold가 다듬은 큰 이미지 → 인스타그램 원본
function coverUrls(m) {
  const fromSizes = (o) => (o && o.sizes ? [o.sizes.full, o.sizes.large].filter(Boolean).map((s) => s.mediaUrl) : []);
  const list = [];
  if (m.mediaType === 'CAROUSEL_ALBUM' && Array.isArray(m.children) && m.children.length) {
    const c = m.children[0];
    list.push(...fromSizes(c));
    if (c.mediaType !== 'VIDEO' && c.mediaUrl) list.push(c.mediaUrl);
    if (c.thumbnailUrl) list.push(c.thumbnailUrl);
  }
  list.push(...fromSizes(m));
  if (m.mediaType === 'VIDEO') { if (m.thumbnailUrl) list.push(m.thumbnailUrl); } else if (m.mediaUrl) list.push(m.mediaUrl);
  return [...new Set(list.filter(Boolean))];
}
const captionTitle = (m) => {
  const text = m.prunedCaption || String(m.caption || '').replace(/#[^\s#]+/g, '');
  const line = text.split('\n').map((s) => s.trim()).find((s) => s.length >= 2) || '';
  return line.length > 60 ? `${line.slice(0, 58)}…` : line;
};

// ---------- 카드 만들기 ----------
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function cardHtml(p) {
  const pad = ' '.repeat(10);
  return `${pad}<a class="c3" href="https://www.instagram.com/p/${p.shortcode}/" target="_blank" rel="noopener" data-title="${esc(p.title || '')}">\n`
    + `${pad}  <div class="face"><img src="${esc(p.image)}" alt="${esc(p.alt || '카드뉴스 첫 장')}" width="864" height="1080"></div>\n`
    + `${pad}  <span class="tag">게시물 보기 ↗</span>\n`
    + `${pad}</a>\n`;
}
async function render(data) {
  const shown = sortPosts(data.posts).filter((p) => p.image).slice(0, SHOW);
  let html = await readFile(indexFile, 'utf8');
  const re = /(<!-- carousel:cards:start -->\n)[\s\S]*?([ \t]*<!-- carousel:cards:end -->)/;
  if (!re.test(html)) throw new Error('index.html에서 carousel:cards 표시를 찾지 못함');
  html = html.replace(re, (_, a, b) => a + shown.map(cardHtml).join('') + b);
  await writeFile(indexFile, html);
  return shown.length;
}

// 첫 장을 받아 864×1080으로 맞추고 메타데이터를 지움(후보 주소를 차례로 시도)
async function saveCover(urls, n) {
  const dir = await mkdtemp(join(tmpdir(), 'ig-'));
  const rel = `images/carousel-${n}/01.jpg`;
  try {
    for (const url of urls) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`응답 ${res.status}`);
        const src = join(dir, 'src');
        await writeFile(src, Buffer.from(await res.arrayBuffer()));
        await mkdir(new URL(`images/carousel-${n}/`, root), { recursive: true });
        await run('convert', [src, '-auto-orient', '-resize', '864x1080^', '-gravity', 'center', '-extent', '864x1080', '-strip', '-quality', '86', pathOf(rel)]);
        return rel;
      } catch (err) { console.warn(`  첫 장 받기 실패(${err.message}), 다음 주소로`); }
    }
    return '';
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// ---------- 실행 ----------
const data = JSON.parse(await readFile(dataFile, 'utf8'));
const byCode = new Map(data.posts.map((p) => [p.shortcode, p]));
const save = () => writeFile(dataFile, JSON.stringify(data, null, 2) + '\n');

if (mode === '--render') {
  console.log(`카드 ${await render(data)}장을 다시 만듦`);
  process.exit(0);
}

const feed = await loadFeed(data.feedUrl);
const media = Array.isArray(feed.posts) ? feed.posts : [];
console.log(`피드에서 게시물 ${media.length}개를 읽음 (@${feed.username || '?'})`);

// 이미 있는 게시물: 날짜·번호만 채움
for (const m of media) {
  const have = byCode.get(shortcodeOf(m.permalink));
  if (have) { if (!have.timestamp) have.timestamp = m.timestamp; if (!have.id) have.id = m.id; }
}

// 최신 SHOW개 안에 드는 새 게시물
const candidates = media
  .filter((m) => { const c = shortcodeOf(m.permalink); return c && !byCode.has(c); })
  .map((m) => ({ shortcode: shortcodeOf(m.permalink), timestamp: m.timestamp, _m: m }));
const fresh = sortPosts([...data.posts, ...candidates]).slice(0, SHOW).filter((p) => p._m);

if (mode === '--check') {
  if (process.env.GITHUB_OUTPUT) await writeFile(process.env.GITHUB_OUTPUT, `new=${fresh.length ? 'true' : 'false'}\n`, { flag: 'a' });
  console.log(fresh.length ? `새 게시물 ${fresh.length}개: ${fresh.map((p) => p.shortcode).join(', ')}` : '새 게시물 없음');
  await save();                                    // 날짜만 채운 경우도 저장
  process.exit(0);
}

const { ocrTitle } = await import('./ocr-title.mjs');
let n = await nextNumber(data.posts);
// 오래된 것부터 번호를 붙여 저장(번호가 클수록 최신)
for (const p of [...fresh].reverse()) {
  const m = p._m;
  const image = await saveCover(coverUrls(m), n);
  if (!image) { console.warn(`첫 장을 받지 못해 건너뜀: ${p.shortcode}`); continue; }
  let title = '', source = '';
  try { title = await ocrTitle(pathOf(image)); source = title ? 'ocr' : ''; } catch (err) { console.warn(`글씨 읽기 실패: ${err.message}`); }
  if (!title) { title = captionTitle(m); source = title ? 'caption' : ''; }
  const post = {
    shortcode: p.shortcode, id: m.id, timestamp: m.timestamp, image,
    title, titleSource: source || 'none',
    alt: title ? `카드뉴스 첫 장. '${title}' 문구` : '카드뉴스 첫 장',
  };
  data.posts.push(post); byCode.set(post.shortcode, post);
  console.log(`추가: ${post.timestamp} ${post.shortcode} → ${image} · 제목(${post.titleSource}) "${title}"`);
  n++;
}

data.posts = sortPosts(data.posts);
await save();
console.log(`카드 ${await render(data)}장으로 다시 만듦`);
