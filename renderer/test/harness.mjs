// 极简断言器：够用就好，不引测试框架。
// 每个测试文件末尾调 report()，有失败就以非零码退出。

let passed = 0;
const failures = [];

const J = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `${x}n` : x));

/** 严格相等（用 JSON 序列化比较，便于看差异）。 */
export function eq(name, got, want) {
  const g = J(got);
  const w = J(want);
  if (g === w) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL  ${name}\n        got  ${g}\n        want ${w}`);
  }
}

/** 浮点近似相等。 */
export function near(name, got, want, eps = 1e-9) {
  if (Math.abs(got - want) < eps) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL  ${name}\n        got  ${got}\n        want ${want}`);
  }
}

/** 布尔断言，extra 用于失败时补充现场信息。 */
export function ok(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL  ${name}${extra ? `\n        ${extra}` : ''}`);
  }
}

export function report() {
  console.log(failures.length
    ? `\n${passed} 通过 / ${failures.length} 失败`
    : `\n全部通过（${passed} 项）`);
  process.exit(failures.length ? 1 : 0);
}
