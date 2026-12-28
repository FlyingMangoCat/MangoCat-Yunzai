import assert from "node:assert/strict"
import test from "node:test"
import compute from "../lib/compute.js"

const {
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
} = compute

test("isSafeInteger: boundary values", () => {
  assert.equal(isSafeInteger(0), true)
  assert.equal(isSafeInteger(Number.MAX_SAFE_INTEGER), true)
  assert.equal(isSafeInteger(Number.MAX_SAFE_INTEGER + 1), false)
  assert.equal(isSafeInteger(1.5), false)
  assert.equal(isSafeInteger("123"), false)
})

test("toBigInt: accepts safe numbers, bigints, integer strings", () => {
  assert.equal(toBigInt(123), 123n)
  assert.equal(toBigInt(-456), -456n)
  assert.equal(toBigInt(123n), 123n)
  assert.equal(toBigInt("789"), 789n)
  assert.equal(toBigInt(" -789 "), -789n)
  assert.equal(toBigInt("+789"), 789n)
  // 超出安全整数范围的 number 必须拒绝（宁报错不静默丢精度）
  assert.throws(() => toBigInt(Number.MAX_SAFE_INTEGER + 2), TypeError)
  // 非整数字符串拒绝
  assert.throws(() => toBigInt("1.5"), TypeError)
  assert.throws(() => toBigInt("1e3"), TypeError)
  assert.throws(() => toBigInt("abc"), TypeError)
  assert.throws(() => toBigInt(null), TypeError)
  assert.throws(() => toBigInt({}), TypeError)
})

test("toBigInt: 64-bit ID round-trip beyond Number precision", () => {
  // QQ 长整型 id 典型场景：超过 2^53 的 id 经字符串往返不丢精度
  const id = "9007199254740993" // 2^53 + 1，Number 表示不了
  assert.equal(Number(id), 9007199254740992) // Number 已经丢了精度
  assert.equal(toBigInt(id).toString(), id) // BigInt 完整保留
})

test("toSafeNumber: strict and lenient modes", () => {
  assert.equal(toSafeNumber(123n), 123)
  assert.equal(toSafeNumber("123"), 123)
  assert.throws(() => toSafeNumber(9223372036854775807n), RangeError)
  assert.equal(toSafeNumber(9223372036854775807n, false), null)
  assert.equal(toSafeNumber(-9223372036854775808n, false), null)
})

test("arithmetic: exact beyond double precision", () => {
  const a = "9007199254740993" // 2^53 + 1
  const b = "9007199254740993"
  // 9007199254740993 × 2 = 18014398509481986（BigInt 精确）
  assert.equal(add(a, b), 18014398509481986n)
  // Number 视角：2^53+1 已超安全整数范围，加法结果塌成 2^54（丢精度）
  assert.equal(Number(a) + Number(b), 18014398509481984)
  assert.equal(add(a, 1n), 9007199254740994n)
  assert.equal(subtract(b, a), 0n)
  assert.equal(multiply("123456789", "987654321"), 121932631112635269n)
  assert.equal(divide(17n, 5n), 3n) // 向零截断，与 JS Number 一致
  assert.equal(divide(-17n, 5n), -3n) // -17/5 向零截断 = -3（非 -4）
  assert.equal(modulo(17n, 5n), 2n)
  assert.equal(modulo(-17n, 5n), -2n) // 符号跟随被除数
  assert.equal(power(2n, 64n), 18446744073709551616n) // 超过 uint64 也精确
  assert.throws(() => power(2n, -1n), RangeError)
})

test("isInt64String: valid and invalid forms", () => {
  assert.equal(isInt64String("123"), true)
  assert.equal(isInt64String("-123"), true)
  assert.equal(isInt64String("9223372036854775807"), true) // int64 max
  assert.equal(isInt64String("-9223372036854775808"), true) // int64 min
  assert.equal(isInt64String("9223372036854775808"), false) // 超界
  assert.equal(isInt64String("1.5"), false)
  assert.equal(isInt64String("1e3"), false)
  assert.equal(isInt64String(123), false) // 非字符串
  assert.equal(isInt64String(null), false)
})

test("compare: long-id ordering that Number gets wrong", () => {
  const a = "9007199254740993" // 2^53+1
  const b = "9007199254740995" // 2^53+3
  assert.equal(Number(a) === Number(b), false) // Number 视角：2^53+1 与 2^53+3 都超安全整数范围，各自塌成可表示的偶数后不相等
  assert.equal(compare(a, b), -1) // BigInt 视角 a < b
  assert.equal(compare(b, a), 1)
  assert.equal(compare(a, a), 0)
  assert.equal(compare("-5", 3), -1)
})

test("thousandSeparators: grouping and sign", () => {
  assert.equal(thousandSeparators(1234567), "1,234,567")
  assert.equal(thousandSeparators("1234567890"), "1,234,567,890")
  assert.equal(thousandSeparators(-12345), "-12,345")
  assert.equal(thousandSeparators(999), "999")
  assert.equal(thousandSeparators(1000), "1,000")
  assert.equal(thousandSeparators(0n), "0")
  // 超安全整数范围也精确
  assert.equal(thousandSeparators("12345678901234567890123456789"), "12,345,678,901,234,567,890,123,456,789")
})

test("chineseAbbrev: wan/yi units with rounding", () => {
  assert.equal(chineseAbbrev(9999), "9999") // 小于一万原样
  assert.equal(chineseAbbrev(10000), "1万") // 整万不带小数点
  assert.equal(chineseAbbrev(12345), "1.23万")
  assert.equal(chineseAbbrev(12345, 1), "1.2万")
  assert.equal(chineseAbbrev(12345, 0), "1万") // digits=0 不保留小数
  assert.equal(chineseAbbrev(123456789), "1.23亿")
  assert.equal(chineseAbbrev(12345678901), "123.46亿") // 123.45678901 亿四舍五入到 2 位
  assert.equal(chineseAbbrev(-12345), "-1.23万")
  assert.equal(chineseAbbrev("100000000"), "1亿")
  // 不足 0.5 亿降用万单位（避免 "0.99亿" 误导）：99999999 → 10000万
  assert.equal(chineseAbbrev(99999999), "10000万")
  // 99995000 = 0.99995亿，亿整数部分为 0 → 降万单位显示 9999.5万
  assert.equal(chineseAbbrev(99995000), "9999.5万")
  // 99994999 = 0.99994999亿 → 降万单位显示 9999.5万
  assert.equal(chineseAbbrev(99994999), "9999.5万")
  // 超安全整数范围精确：99999999999999999999 = 9999.99...亿 → 进位
  assert.equal(chineseAbbrev("99999999999999999999"), "1000000000000亿")
  assert.equal(chineseAbbrev("12345678901234567890"), "123456789012.35亿")
})