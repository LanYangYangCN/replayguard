/**
 * 确定性审计（audit）。
 *
 * 两条腿：
 *   1. 静态扫描源码 —— 找出**没有被接管**的非确定性来源
 *      （`new Date()` 无参构造、裸 fetch、裸 fs 读……）。
 *      这些是"回放必然漂移"的地雷，即使录制时没踩到，代码一改就会踩。
 *   2. 动态审计轨迹 —— 找出录制里**步骤外**读取的熵。
 *      这类熵在回放时靠全局账本对齐，代码结构一变就会整体错位。
 *
 * 静态扫描必须先把注释和字符串抹掉，否则注释里的 `Date.now()` 会被当成真调用。
 * 这里手写了一个小词法器来做这件事（保持字符位置不变，用空格替换）。
 *
 * 本模块是叶子模块：不 import 任何其他内部模块。
 */

export const AUDIT_CODES = Object.freeze({
  UNCONTROLLED_CLOCK: 'RG030',
  UNCONTROLLED_NETWORK: 'RG031',
  UNCONTROLLED_IO: 'RG032',
  GLOBAL_ENTROPY: 'RG033',
  CONTROLLED_ENTROPY: 'RG034',
  UNCONTROLLED_PROCESS: 'RG035',
  RECORDED_FAILURE: 'RG036',
});

/** 受控熵源：录制时会被接管，回放时从账本里发牌。 */
const CONTROLLED_ENTROPY_PATTERNS = [
  { re: /\bDate\s*\.\s*now\s*\(/g, label: 'Date.now' },
  { re: /\bMath\s*\.\s*random\s*\(/g, label: 'Math.random' },
  { re: /\brandomUUID\s*\(/g, label: 'crypto.randomUUID' },
  { re: /\bperformance\s*\.\s*now\s*\(/g, label: 'performance.now' },
  { re: /\bprocess\s*\.\s*hrtime\b/g, label: 'process.hrtime' },
];

/**
 * 把注释与字符串字面量替换成等长空格（保留换行与列位置）。
 * @param {string} code
 * @returns {string}
 */
export function stripLiterals(code) {
  const chars = code.split('');
  const n = code.length;

  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k += 1) {
      if (chars[k] !== '\n') chars[k] = ' ';
    }
  };

  // 扫描 [from, to) 区间，处理注释、字符串、模板串
  const scan = (from, to) => {
    let i = from;
    while (i < to) {
      const c = code[i];
      const c2 = code[i + 1];

      // 行注释
      if (c === '/' && c2 === '/') {
        let e = i;
        while (e < to && code[e] !== '\n') e += 1;
        blank(i, e);
        i = e;
        continue;
      }

      // 块注释
      if (c === '/' && c2 === '*') {
        const end = code.indexOf('*/', i + 2);
        const e = end === -1 || end + 2 > to ? to : end + 2;
        blank(i, e);
        i = e;
        continue;
      }

      // 单引号 / 双引号字符串
      if (c === '"' || c === "'") {
        const quote = c;
        let e = i + 1;
        while (e < to) {
          if (code[e] === '\\') {
            e += 2;
            continue;
          }
          if (code[e] === quote) {
            e += 1;
            break;
          }
          if (code[e] === '\n') break;
          e += 1;
        }
        blank(i, e);
        i = e;
        continue;
      }

      // 模板字符串：字面量部分抹掉，${} 里的表达式递归处理后保留
      if (c === '`') {
        let e = i + 1;
        blank(i, i + 1);
        while (e < to) {
          if (code[e] === '\\') {
            blank(e, e + 2);
            e += 2;
            continue;
          }
          if (code[e] === '`') {
            blank(e, e + 1);
            e += 1;
            break;
          }
          if (code[e] === '$' && code[e + 1] === '{') {
            blank(e, e + 2);
            let depth = 1;
            let k = e + 2;
            while (k < to && depth > 0) {
              if (code[k] === '{') depth += 1;
              else if (code[k] === '}') depth -= 1;
              if (depth > 0) k += 1;
            }
            scan(e + 2, k); // 表达式内部的字符串/注释也要处理
            blank(k, k + 1); // 抹掉配对的 '}'
            e = k + 1;
            continue;
          }
          blank(e, e + 1);
          e += 1;
        }
        i = e;
        continue;
      }

      i += 1;
    }
    return i;
  };

  scan(0, n);
  return chars.join('');
}

function lineOf(code, index) {
  let line = 1;
  for (let i = 0; i < index && i < code.length; i += 1) {
    if (code[i] === '\n') line += 1;
  }
  return line;
}

function makeFinding(rule, severity, message, details = {}) {
  return { code: AUDIT_CODES[rule] ?? 'RG039', rule, severity, message, details };
}

/**
 * 静态扫描一段源码，列出非确定性风险。
 *
 * @param {string} code 源码文本
 * @param {{filename?:string}} [options]
 * @returns {object[]} findings
 */
export function auditSource(code, options = {}) {
  const filename = options.filename ?? '<source>';
  const findings = [];
  const stripped = stripLiterals(String(code));

  const report = (re, rule, severity, message) => {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(stripped)) !== null) {
      findings.push(
        makeFinding(rule, severity, message, {
          filename,
          line: lineOf(stripped, match.index),
          text: match[0].trim(),
        }),
      );
    }
  };

  // 未受控时钟：new Date() 无参构造直接读系统时钟，patch Date.now 拦不住
  report(
    /\bnew\s+Date\s*\(\s*\)/g,
    'UNCONTROLLED_CLOCK',
    'error',
    '无参 new Date() 直接读系统时钟，未被回放接管 —— 每次运行结果都不同',
  );

  // 未受控网络
  report(
    /\bfetch\s*\(/g,
    'UNCONTROLLED_NETWORK',
    'warn',
    '直接调用 fetch —— 必须包在录制步骤里，否则回放会发起真实请求',
  );

  // 未受控 IO
  report(
    /\b(?:fs\.|fsp\.|readFile|readFileSync|readdir|readdirSync|existsSync|statSync)\s*(?:\.|\()/g,
    'UNCONTROLLED_IO',
    'warn',
    '直接读取文件系统 —— 必须包在录制步骤里，否则回放会读到变化的数据',
  );

  // 子进程
  report(
    /\b(?:child_process|execSync|execFileSync|spawnSync)\b/g,
    'UNCONTROLLED_PROCESS',
    'warn',
    '调用子进程 —— 输出通常不可复现，必须包在录制步骤里',
  );

  // 受控熵（信息级）：已被接管，但要注意用法
  for (const { re, label } of CONTROLLED_ENTROPY_PATTERNS) {
    report(
      re,
      'CONTROLLED_ENTROPY',
      'info',
      `${label} 已被回放接管，但必须在步骤外使用（否则熵会被算进步骤内部账本）`,
    );
  }

  return findings;
}

/**
 * 动态审计一条录制好的轨迹。
 *
 * @param {{header:object, items:object[]}} trajectory
 * @returns {object[]} findings
 */
export function auditTrajectory(trajectory) {
  const findings = [];
  const items = trajectory?.items ?? [];

  const globalEntropy = items.filter((i) => i.t === 'x' && i.step === null);
  if (globalEntropy.length > 0) {
    const sources = {};
    for (const item of globalEntropy) {
      sources[item.source] = (sources[item.source] ?? 0) + 1;
    }
    findings.push(
      makeFinding(
        'GLOBAL_ENTROPY',
        'warn',
        `有 ${globalEntropy.length} 次熵访问发生在录制步骤之外 —— 回放时靠全局账本对齐，代码结构一变就会整体错位`,
        { count: globalEntropy.length, sources },
      ),
    );
  }

  const failed = items.filter((i) => i.t === 'e' && i.ok === false);
  for (const event of failed) {
    findings.push(
      makeFinding('RECORDED_FAILURE', 'info', `录制的步骤 "${event.name}" 当时就是失败的`, {
        seq: event.seq,
        name: event.name,
        error: event.error,
      }),
    );
  }

  return findings;
}

/**
 * 合并多份来源的审计结果，并按严重度排序。
 * @param {object[][]} groups
 */
export function mergeFindings(groups) {
  const all = groups.flat();
  const order = { error: 0, warn: 1, info: 2 };
  return all.sort((x, y) => (order[x.severity] ?? 3) - (order[y.severity] ?? 3));
}
