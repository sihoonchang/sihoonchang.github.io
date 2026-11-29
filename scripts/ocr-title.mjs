// 카드뉴스 첫 장 이미지에서 제목 글씨를 읽어 내는 도구 (scripts/update-instagram.mjs가 씀)
// - ImageMagick(convert)으로 사진 위 글씨만 남기고(흰 글씨·검은 글씨 각각), tesseract(한국어+영어)로 읽는다
// - 큰 글씨 줄들을 위에서 아래로 이어 제목으로 삼는다. "Interview | People"처럼 위아래의 작은 분류 표시는 뺀다
// - tesseract가 한글을 한 글자씩 띄워 읽는 경우가 있어, 글자 사이가 좁으면 붙인다
// - 확신이 낮으면 빈 문자열을 돌려준다(그때는 캡션 첫 줄을 쓰거나 data/instagram.json의 title을 직접 적으면 됨)
//
// 직접 시험할 때: node scripts/ocr-title.mjs images/carousel-8/01.jpg ... (--debug 를 붙이면 후보를 모두 보여 줌)
// 필요한 프로그램: convert(ImageMagick), tesseract + 한국어 데이터. TESSDATA_PREFIX로 더 정확한 글꼴 데이터(tessdata_best)를 쓸 수 있음

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// [이름, convert 옵션]: 사진 위 흰 글씨를 검게 남기는 것 위주로, 어두운 글씨용도 하나
const VARIANTS = [
  ['white85@50', ['-colorspace', 'Gray', '-resize', '50%', '-threshold', '85%', '-negate']],
  ['white78@50', ['-colorspace', 'Gray', '-resize', '50%', '-threshold', '78%', '-negate']],
  ['white85@38', ['-colorspace', 'Gray', '-resize', '38%', '-threshold', '85%', '-negate']],
  ['dark22@50', ['-colorspace', 'Gray', '-resize', '50%', '-threshold', '22%']],
  ['gray@50', ['-colorspace', 'Gray', '-resize', '50%', '-negate', '-level', '15%,85%']],
];

const LABEL = /^\s*[A-Za-z]+\s*[|lI1!]\s*\S/;          // "Interview | People", "Story | Goldwin 0" 같은 분류 표시
const OK_CHARS = /[가-힣A-Za-z0-9]/g;
const HANGUL = /[가-힣]/;

function parseTsv(tsv) {
  const lines = new Map();
  for (const row of tsv.split('\n').slice(1)) {
    const c = row.split('\t');
    if (c.length < 12) continue;
    const text = c[11].trim();
    const conf = Number(c[10]);
    if (!text || conf < 0) continue;
    const key = `${c[2]}-${c[3]}-${c[4]}`;
    if (!lines.has(key)) lines.set(key, []);
    lines.get(key).push({ left: +c[6], top: +c[7], width: +c[8], height: +c[9], conf, text });
  }
  return [...lines.values()].map((ws) => {
    ws.sort((a, b) => a.left - b.left);
    const hs = ws.map((w) => w.height).sort((a, b) => a - b);
    const h = hs[Math.floor(hs.length / 2)];
    // 한글 낱글자 사이가 좁으면 붙여 씀(글자 높이의 25%보다 좁은 틈. 띄어쓰기 틈은 보통 그보다 넓음)
    let text = '';
    ws.forEach((w, i) => {
      if (i > 0) {
        const p = ws[i - 1];
        const gap = w.left - (p.left + p.width);
        const tight = gap < h * 0.25 && HANGUL.test(p.text.slice(-1)) && HANGUL.test(w.text[0]);
        text += tight ? '' : ' ';
      }
      text += w.text;
    });
    const n = (text.match(OK_CHARS) || []).length;
    const conf = ws.reduce((s, w) => s + w.conf * w.text.length, 0) / Math.max(1, ws.reduce((s, w) => s + w.text.length, 0));
    return { text, h, top: Math.min(...ws.map((w) => w.top)), conf, n };
  });
}

function pickTitle(lines) {
  const good = lines.filter((l) => l.conf >= 75 && l.n >= 2 && l.h >= 12 && !LABEL.test(l.text));
  if (!good.length) return { title: '', score: 0, conf: 0 };
  const maxH = Math.max(...good.map((l) => l.h));
  const picked = good.filter((l) => l.h >= maxH * 0.45).sort((a, b) => a.top - b.top);
  const title = picked.map((l) => l.text).join(' ')
    .replace(/[|_~`^"“”‘’<>{}\[\]\\=*®©]/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const n = (title.match(OK_CHARS) || []).length;
  const conf = picked.reduce((s, l) => s + l.conf * l.n, 0) / Math.max(1, picked.reduce((s, l) => s + l.n, 0));
  // 점수: 확신도 × 글자 수 (제목이 지나치게 길면 깎음)
  const score = (conf / 100) * Math.min(n, 45) * (n > 70 ? 0.5 : 1);
  return { title, score, conf };
}

export async function ocrTitle(imagePath, { debug = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ocr-'));
  let best = { title: '', score: 0, conf: 0 };
  try {
    for (const [name, opts] of VARIANTS) {
      const img = join(dir, `${name}.png`);
      await run('convert', [imagePath, ...opts, img]);
      let tsv = '';
      try {
        ({ stdout: tsv } = await run('tesseract', [img, 'stdout', '-l', 'kor+eng', '--psm', '11', '-c', 'tessedit_create_tsv=1'], { maxBuffer: 16 << 20 }));
      } catch (err) { if (debug) console.error(`  ${name}: tesseract 실패 ${err.message}`); continue; }
      const r = pickTitle(parseTsv(tsv));
      if (debug) console.error(`  ${name}: ${r.score.toFixed(1)} ${r.conf ? r.conf.toFixed(0) : 0} ${r.title}`);
      if (r.score > best.score) best = r;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  if (best.conf < 80 || (best.title.match(OK_CHARS) || []).length < 2) return '';
  return best.title;
}

// 직접 실행했을 때: 받은 이미지들의 제목을 출력
if (import.meta.url === `file://${process.argv[1]}`) {
  const debug = process.argv.includes('--debug');
  for (const f of process.argv.slice(2).filter((a) => a !== '--debug')) {
    console.log(`${f}\t${await ocrTitle(f, { debug })}`);
  }
}
