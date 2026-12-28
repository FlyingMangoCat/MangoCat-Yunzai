/**
 * 统一计算工具
 *
 * 解决 Number（IEEE 754 双精度）的整数精度丢失问题：
 * JS 的 Number 只能精确表示 -(2^53-1) ~ 2^53-1 的整数，QQ 的 msg_id/seq、
 * 频道 guild_id 等 64 位长整型一旦经过 Number 运算就会丢精度（参考
 * plugins/genshin/model/exportLog.js 里"避免长整型id转成Number后精度丢失"的手工绕法）。
 * 本模块提供 BigInt 精确整数运算与安全的字符串/数字互转。
 *
 * 设计边界（生态扫描结论，2026-12-28）：
 * - 只做整数精确运算与格式化，不做浮点高精度（那是 decimal.js 的领域，按需再加）
 * - 不引入任何原生依赖：全部纯 JS，全平台（含 Termux）行为一致
 */

/** Number 能精确表示的整数上界 2^53-1 */
export const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

/** Number 能精确表示的整数下界 -(2^53-1) */
export const MIN_SAFE_INTEGER = Number.MIN_SAFE_INTEGER;

/**
 * 判断是否为 Number 可精确表示的整数
 * @param {*} value 待检查值
 * @returns {boolean}
 */
export function isSafeInteger(value) {
  return Number.isSafeInteger(value);
}

/**
 * 把任意输入安全转换为 BigInt（精确整数）
 * 支持 number（须在安全整数范围内）、bigint、纯整数字符串（可带正负号）。
 * 浮点数、科学计数法、非数字一律拒绝——宁报错不静默丢精度。
 * @param {number|bigint|string} value 输入
 * @returns {bigint}
 */
export function toBigInt(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`Number 不在安全整数范围，转 BigInt 会丢精度：${value}，请改用字符串`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) {
      throw new TypeError(`非法整数字符串：${value}`);
    }
    return BigInt(trimmed);
  }
  throw new TypeError(`无法转为 BigInt 的类型：${typeof value}`);
}

/**
 * 把 BigInt 安全转回 Number：超出安全整数范围时拒绝（返回 null 或抛错由调用方选）
 * @param {bigint} value BigInt
 * @param {boolean} [strict=true] true 超范围抛错；false 超范围返回 null
 * @returns {number|null}
 */
export function toSafeNumber(value, strict = true) {
  const big = typeof value === "bigint" ? value : toBigInt(value);
  if (big <= BigInt(MAX_SAFE_INTEGER) && big >= BigInt(MIN_SAFE_INTEGER)) {
    return Number(big);
  }
  if (strict) {
    throw new RangeError(`BigInt 超出 Number 安全整数范围：${big}，请勿转 Number`);
  }
  return null;
}

/**
 * 精确整数加法
 * @param {number|bigint|string} a 加数
 * @param {number|bigint|string} b 加数
 * @returns {bigint}
 */
export function add(a, b) {
  return toBigInt(a) + toBigInt(b);
}

/**
 * 精确整数减法
 * @param {number|bigint|string} a 被减数
 * @param {number|bigint|string} b 减数
 * @returns {bigint}
 */
export function subtract(a, b) {
  return toBigInt(a) - toBigInt(b);
}

/**
 * 精确整数乘法
 * @param {number|bigint|string} a 乘数
 * @param {number|bigint|string} b 乘数
 * @returns {bigint}
 */
export function multiply(a, b) {
  return toBigInt(a) * toBigInt(b);
}

/**
 * 精确整数整除（向零截断，与 JS Number 除法语义一致：-17/5 = -3 而非 -4）
 * @param {number|bigint|string} a 被除数
 * @param {number|bigint|string} b 除数
 * @returns {bigint}
 */
export function divide(a, b) {
  return toBigInt(a) / toBigInt(b);
}

/**
 * 精确整数取余（符号跟随被除数，与 JS Number % 语义一致）
 * @param {number|bigint|string} a 被除数
 * @param {number|bigint|string} b 除数
 * @returns {bigint}
 */
export function modulo(a, b) {
  return toBigInt(a) % toBigInt(b);
}

/**
 * 精确整数幂（指数须为非负安全整数；负指数在整数域无定义，拒绝）
 * @param {number|bigint|string} base 底数
 * @param {number|bigint|string} exp 非负指数
 * @returns {bigint}
 */
export function power(base, exp) {
  const e = toBigInt(exp);
  if (e < 0n) {
    throw new RangeError(`整数幂不支持负指数：${exp}`);
  }
  return toBigInt(base) ** e;
}

/**
 * 判断字符串是否为合法 64 位有符号整数字符串（QQ 长整型 id 的常见形态）
 * @param {*} value 待检查值
 * @returns {boolean}
 */
export function isInt64String(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return false;
  const big = BigInt(trimmed);
  return big >= BigInt("-9223372036854775808") && big <= BigInt("9223372036854775807");
}

/**
 * 比较两个精确整数：a<b 返回 -1，a>b 返回 1，相等返回 0
 * 用于长整型 id 排序（Number 排序会因精度丢失给出错误顺序）
 * @param {number|bigint|string} a 左操作数
 * @param {number|bigint|string} b 右操作数
 * @returns {number} -1 | 0 | 1
 */
export function compare(a, b) {
  const left = toBigInt(a);
  const right = toBigInt(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * 千分位格式化（BigInt 或安全整数），替代插件里手写的正则千分位
 * @param {bigint|number|string} value 数值
 * @returns {string} 如 "1,234,567"
 */
export function thousandSeparators(value) {
  const big = typeof value === "bigint" ? value : toBigInt(value);
  const negative = big < 0n;
  const digits = (negative ? -big : big).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (negative ? "-" : "") + grouped;
}

/**
 * 万/亿中文单位缩写格式化（QQ 群常用显示习惯）
 * 小数部分由 digits 控制精度，末尾 0 去除：
 * 例：12345 → digits=2 → "1.23万"；123456789 → "1.23亿"；12345678901 → "123.45亿"；小于一万原样输出
 * @param {bigint|number|string} value 数值
 * @param {number} [digits=2] 小数部分保留位数（0 表示不保留小数）
 * @returns {string}
 */
export function chineseAbbrev(value, digits = 2) {
  const big = typeof value === "bigint" ? value : toBigInt(value);
  const negative = big < 0n;
  const abs = negative ? -big : big;
  if (abs < 10000n) return abs.toString();
  const sign = negative ? "-" : "";
  const d = BigInt(Math.max(0, Math.floor(digits)));
  const pow10 = 10n ** d;

  // 单位选择：亿/万。digits>0 时若按亿四舍五入后整数部分归零（不足 0.5 亿），
  // 降用万单位，避免显示 "0.99亿" 这类误导（例：99999999 → 10000万 而非 1亿）
  let unit, divisor;
  if (abs >= 100000000n) {
    unit = "亿";
    divisor = 100000000n;
    if (d > 0n) {
      const yiInt = abs / divisor;
      const yiScaled = ((abs % divisor) * pow10 + divisor / 2n) / divisor;
      if (yiInt === 0n && yiScaled >= pow10) {
        unit = "万";
        divisor = 10000n;
      }
    }
  } else {
    unit = "万";
    divisor = 10000n;
  }

  if (d === 0n) return sign + (abs / divisor).toString() + unit;

  // 缩放：把 abs 放大 10^digits 倍后除以 divisor，四舍五入得到以 10^-digits 为单位的整数
  const scaled = (abs * pow10 + divisor / 2n) / divisor;
  // 进位：缩放值达到 10^digits 的整数倍时进到整数部分（覆盖余数进位与整体进位两种情况）
  let intPart = scaled / pow10;
  let fracVal = scaled % pow10;
  if (fracVal === 0n) return sign + intPart.toString() + unit;
  // 小数部分补零到 digits 位后去尾零
  let frac = fracVal.toString().padStart(Number(d), "0").replace(/0+$/, "");
  if (!frac) return sign + intPart.toString() + unit;
  return `${sign}${intPart}.${frac}${unit}`;
}

export default {
  MAX_SAFE_INTEGER,
  MIN_SAFE_INTEGER,
  isSafeInteger,
  toBigInt,
  toSafeNumber,
  add,
  subtract,
  multiply,
  divide,
  modulo,
  power,
  isInt64String,
  compare,
  thousandSeparators,
  chineseAbbrev,
};