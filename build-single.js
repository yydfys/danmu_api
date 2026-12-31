// danmu_api 单文件构建脚本：esbuild CJS 打包，兼容 server.js 顶层 await 和 import.meta
// 用法: node build-single.js [--outfile=dist/danmu_api.js]
import * as esbuild from 'esbuild';
import fs from 'fs';

const outfile = process.argv.includes('--outfile')
  ? process.argv[process.argv.indexOf('--outfile') + 1]
  : 'dist/danmu_api.js';

// Banner：CJS 环境下注入 __import_meta_url shim（模拟 import.meta.url）
const banner = `
const __import_meta_url = require('url').pathToFileURL(__filename).href;
`;

// 轻量 JS 词法扫描：标出 server.js 里真正位于「模块顶层」的 await 语句。
// 返回 [{start, end}]（含分号），只覆盖「整条 await 语句」的顶层写法
// （例如 `await foo();`），函数/箭头函数/方法里的 await 一律不动（CJS 下它们本来就合法）。
function findTopLevelAwaitStatements(src) {
  const keywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
  const regexAfterKeywords = new Set([
    'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
    'throw', 'case', 'do', 'else', 'yield', 'await',
  ]);

  const tokens = [];
  let i = 0;
  const n = src.length;

  function skipLineComment(p) { while (p < n && src[p] !== '\n') p++; return p; }
  function skipBlockComment(p) { const e = src.indexOf('*/', p + 2); return e < 0 ? n : e + 2; }
  function skipString(p) {
    const q = src[p]; p++;
    while (p < n) {
      if (src[p] === '\\') { p += 2; continue; }
      if (src[p] === q) return p + 1;
      p++;
    }
    return n;
  }
  function skipRegex(p) {
    p++;
    let inClass = false;
    while (p < n) {
      const c = src[p];
      if (c === '\\') { p += 2; continue; }
      if (inClass) { if (c === ']') inClass = false; p++; continue; }
      if (c === '[') { inClass = true; p++; continue; }
      if (c === '/') { p++; while (p < n && /[a-z]/i.test(src[p])) p++; return p; }
      if (c === '\n') return p; // 退化：不是合法正则，按除号处理
      p++;
    }
    return n;
  }
  function skipTemplate(p) {
    p++; // 跳过 `
    while (p < n) {
      const c = src[p];
      if (c === '\\') { p += 2; continue; }
      if (c === '`') return p + 1;
      if (c === '$' && src[p + 1] === '{') { p = skipBalancedBraces(p + 2); continue; }
      p++;
    }
    return n;
  }
  function skipBalancedBraces(p) { // 从 ${ 之后开始，返回到匹配 } 之后
    let depth = 1;
    while (p < n && depth > 0) {
      const c = src[p];
      if (c === '/' && src[p + 1] === '/') { p = skipLineComment(p); continue; }
      if (c === '/' && src[p + 1] === '*') { p = skipBlockComment(p); continue; }
      if (c === '"' || c === "'") { p = skipString(p); continue; }
      if (c === '`') { p = skipTemplate(p); continue; }
      if (c === '{') depth++;
      else if (c === '}') depth--;
      p++;
    }
    return p;
  }

  const prevSig = () => (tokens.length ? tokens[tokens.length - 1] : null);
  const canStartRegex = () => {
    const t = prevSig();
    if (!t) return true;
    if (t.type === 'punct') return ![')', ']', '}'].includes(t.value);
    if (t.type === 'ident') return regexAfterKeywords.has(t.value);
    return false;
  };

  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { i = skipLineComment(i); continue; }
    if (c === '/' && src[i + 1] === '*') { i = skipBlockComment(i); continue; }
    if (c === '"' || c === "'") { const e = skipString(i); tokens.push({ type: 'str', start: i, end: e }); i = e; continue; }
    if (c === '`') { const e = skipTemplate(i); tokens.push({ type: 'tmpl', start: i, end: e }); i = e; continue; }
    if (c === '/' && canStartRegex()) { const e = skipRegex(i); tokens.push({ type: 'regex', start: i, end: e }); i = e; continue; }
    if (/[A-Za-z_$]/.test(c)) {
      let e = i + 1;
      while (e < n && /[A-Za-z0-9_$]/.test(src[e])) e++;
      tokens.push({ type: 'ident', value: src.slice(i, e), start: i, end: e });
      i = e; continue;
    }
    if (/[0-9]/.test(c)) {
      let e = i + 1;
      while (e < n && /[0-9a-fA-FxXoObBn._]/.test(src[e])) e++;
      tokens.push({ type: 'num', start: i, end: e });
      i = e; continue;
    }
    if (c === '=' && src[i + 1] === '>') { tokens.push({ type: 'punct', value: '=>', start: i, end: i + 2 }); i += 2; continue; }
    tokens.push({ type: 'punct', value: c, start: i, end: i + 1 });
    i++;
  }

  // 第二遍：判断每个 await 是否在函数体之外（= 模块顶层）
  const ctxStack = []; // 'func' | 'block'
  const parenKinds = [];
  let lastClosedParenKind = null;
  let stmtStartIdx = 0; // 上次语句边界之后的 token 索引
  const topAwait = [];

  const tokVal = (t) => (t.type === 'ident' ? t.value : (t.type === 'punct' ? t.value : ''));
  const inFunction = () => ctxStack.includes('func');

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    const prev = k > 0 ? tokens[k - 1] : null;
    if (t.type === 'punct' && t.value === '(') {
      let kind = 'other';
      if (prev && prev.type === 'ident' && keywords.has(prev.value)) kind = 'block';
      else if (prev && prev.type === 'ident' && prev.value === 'function') kind = 'func';
      else if (prev && prev.type === 'ident' && k >= 2 && tokens[k - 2].type === 'ident' && tokens[k - 2].value === 'function') kind = 'func';
      parenKinds.push(kind);
      lastClosedParenKind = null;
      continue;
    }
    if (t.type === 'punct' && t.value === ')') {
      lastClosedParenKind = parenKinds.pop() || 'other';
      continue;
    }
    if (t.type === 'punct' && t.value === '{') {
      let kind = 'block';
      if (prev && tokVal(prev) === '=>') kind = 'func';
      else if (prev && tokVal(prev) === ')' && lastClosedParenKind === 'func') kind = 'func';
      else if (prev && tokVal(prev) === ')' && lastClosedParenKind === 'other') kind = 'func'; // 方法简写 / function(...){} 兜底
      ctxStack.push(kind);
      lastClosedParenKind = null;
      stmtStartIdx = k + 1;
      continue;
    }
    if (t.type === 'punct' && t.value === '}') {
      ctxStack.pop();
      lastClosedParenKind = null;
      stmtStartIdx = k + 1;
      continue;
    }
    if (t.type === 'punct' && t.value === ';') {
      stmtStartIdx = k + 1;
      continue;
    }
    if (t.type === 'ident' && t.value === 'await' && (!prev || tokVal(prev) !== '.') && !inFunction()) {
      // 排除 `for await (...)` 以及箭头函数表达式体里的 await（同一语句区间出现 =>）
      const prevTok = prev ? tokVal(prev) : '';
      const slice = tokens.slice(stmtStartIdx, k).map(tokVal);
      const arrowExpr = slice.includes('=>');
      const isForAwait = prevTok === 'for' || slice[slice.length - 1] === 'for';
      const atStmtStart = !prev || ['{', '}', ';'].includes(prevTok) || slice.length === 0;
      if (!arrowExpr && !isForAwait && atStmtStart) {
        // 找同层的分号（看括号/花括号深度）
        let depth = 0;
        let endTok = null;
        for (let j = k + 1; j < tokens.length; j++) {
          const v = tokVal(tokens[j]);
          if (tokens[j].type === 'punct') {
            if (v === '(' || v === '[' || v === '{') depth++;
            else if (v === ')' || v === ']' || v === '}') { if (depth === 0) break; depth--; }
            else if (v === ';' && depth === 0) { endTok = tokens[j]; break; }
          }
        }
        if (endTok) topAwait.push({ awaitTok: t, endTok });
      }
    }
  }
  return topAwait;
}

function transformTopLevelAwait(src) {
  const list = findTopLevelAwaitStatements(src);
  if (!list.length) return src;
  let out = '';
  let pos = 0;
  for (const { awaitTok, endTok } of list) {
    out += src.slice(pos, awaitTok.start);
    const stmt = src.slice(awaitTok.start, endTok.end).trim();
    out += `(async () => { ${stmt} })();`;
    pos = endTok.end;
  }
  out += src.slice(pos);
  return out;
}

// 统一插件：import.meta.url 替换 + 仅对真正的顶层 await 做 CJS 兼容包装
const compatPlugin = {
  name: 'cjs-compat',
  setup(build) {
    build.onLoad({ filter: /\.(js|cjs)$/ }, async (args) => {
      if (args.path.includes('node_modules')) return;
      let contents = await fs.promises.readFile(args.path, 'utf8');
      let changed = false;
      if (contents.includes('import.meta.url')) {
        contents = contents.replace(/import\.meta\.url/g, '__import_meta_url');
        changed = true;
      }
      const isServer = /[\\/]danmu_api[\\/]server\.js$/.test(args.path);
      if (isServer) {
        const transformed = transformTopLevelAwait(contents);
        if (transformed !== contents) {
          contents = transformed;
          changed = true;
        }
      }
      if (changed) {
        return { contents, loader: 'js' };
      }
      return undefined; // 未变更，让 esbuild 默认处理
    });
  },
};

try {
  await esbuild.build({
    entryPoints: ['danmu_api/server.js'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outfile,
    banner: { js: banner },
    minify: false,
    sourcemap: false,
    logLevel: 'warning',
    plugins: [compatPlugin],
  });
  const size = (fs.statSync(outfile).size / 1024 / 1024).toFixed(2);
  console.log(`[build-single] OK: ${outfile} (${size} MB)`);
} catch (e) {
  console.error('[build-single] FAILED:', e.message);
  process.exit(1);
}
