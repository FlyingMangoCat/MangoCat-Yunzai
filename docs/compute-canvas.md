# 统一计算工具与轻量渲染底座

> 状态：已实现（lib/compute.js、lib/canvas.js，2026-12-28）
> 维护：MangoCat-Yunzai 主线
> 适用：本体与所有第三方插件

---

## 1. 统一计算工具（lib/compute.js）

### 1.1 解决什么问题

JS 的 `Number` 是 IEEE 754 双精度浮点，只能精确表示 `-(2^53-1) ~ 2^53-1` 的整数。QQ 的 msg_id/seq、频道 guild_id 等 64 位长整型一旦经过 Number 运算就会丢精度——本体插件里已有手工绕法（`plugins/genshin/model/exportLog.js` 的"避免长整型id转成Number后精度丢失"注释）。本模块用 BigInt 提供精确整数运算与安全的字符串/数字互转。

### 1.2 设计边界

- 只做**整数**精确运算与格式化，不做浮点高精度（那是 decimal.js 的领域，按需再加）
- 不引入任何原生依赖：全部纯 JS，全平台（含 Termux）行为一致
- 转换宁报错不静默丢精度：超安全范围的 Number、非整数字符串一律拒绝

### 1.3 引入方式

```js
// 插件内（推荐）：e.runtime.compute
import { compute } from "#yunzai";
// 或直接路径
import compute from "../../lib/compute.js"; // 按插件相对位置调整
```

### 1.4 API

| 函数 | 说明 | 返回 |
|---|---|---|
| `isSafeInteger(value)` | 是否 Number 可精确表示的整数 | boolean |
| `toBigInt(value)` | 安全转 BigInt：number（须在安全范围）、bigint、纯整数字符串（可带符号）；浮点/科学计数法/非数字抛 TypeError | bigint |
| `toSafeNumber(value, strict=true)` | BigInt 转回 Number：超安全范围时 strict=true 抛 RangeError，false 返回 null | number \| null |
| `add(a, b)` / `subtract(a, b)` / `multiply(a, b)` | 精确整数加/减/乘 | bigint |
| `divide(a, b)` | 精确整数整除，**向零截断**（与 JS Number 一致：-17/5 = -3） | bigint |
| `modulo(a, b)` | 精确整数取余，符号跟随被除数（与 JS Number % 一致） | bigint |
| `power(base, exp)` | 精确整数幂，指数须非负（负指数抛 RangeError） | bigint |
| `isInt64String(value)` | 是否合法 64 位有符号整数字符串（QQ 长整型 id 常见形态） | boolean |
| `compare(a, b)` | 精确整数比较：a<b 返回 -1，a>b 返回 1，相等返回 0（长整型 id 排序用） | -1 \| 0 \| 1 |
| `thousandSeparators(value)` | 千分位格式化：`1234567` → `"1,234,567"` | string |
| `chineseAbbrev(value, digits=2)` | 万/亿中文单位缩写（见 1.5 规则） | string |

所有运算入参接受 `number | bigint | string` 三种形态（number 须在安全整数范围，string 须纯整数）。

### 1.5 chineseAbbrev 格式化规则

1. 小于一万原样输出：`9999` → `"9999"`
2. 单位选择：≥1 亿用"亿"，其余用"万"；**不足 0.5 亿降用万单位**（避免 `"0.99亿"` 这类误导显示）：`99999999` → `"10000万"`
3. 小数部分按 `digits` 四舍五入（默认 2 位），末尾 0 去除：`12345` → `"1.23万"`，`digits=0` 不保留小数
4. 四舍五入进位到整时不带小数点：`10000` → `"1万"`，`100000000` → `"1亿"`
5. 超安全整数范围精确：`"12345678901234567890"` → `"123456789012.35亿"`

### 1.6 典型用法：长整型 ID 排序

```js
// Number 排序会因精度丢失给出错误顺序（2^53+1 和 2^53+3 塌成同一个数）
const ids = ["9007199254740993", "9007199254740995", "9007199254740991"];
ids.sort((a, b) => compute.compare(a, b)); // BigInt 精确排序
```

---

## 2. 轻量渲染底座（lib/canvas.js）

### 2.1 定位：与 puppeteer 双轨并存

| 通道 | 适用 | 成本 |
|---|---|---|
| puppeteer（既有） | 富 HTML 模板卡片（生态几百个模板插件依赖） | Chromium 150MB+、每次渲染数百 ms、百次重启机制 |
| 轻量底座（本模块） | 图表/简单卡片/图像合成（抽卡概率曲线这类纯图形需求） | 毫秒级出图、无浏览器、全平台（含 Termux） |

富 HTML 模板继续走 puppeteer，一个不动；本底座是**增强而非依赖**——`@napi-rs/canvas` 加载失败时整体降级为 noop，启动不报错、puppeteer 主通道不受影响。

### 2.2 字体策略（三级，全部现成资产，不新增字体文件）

1. **插件自带字体**：插件自己调 `registerFont(filePath, family)` 注册，授权插件自负
2. **本体自带资源**：`resources/font/` 下的字体启动时主动注册为具名家族：
   - `HYWenHei-55W.ttf` → 家族名 `HYWenHei`
   - `tttgbnumber.ttf` → 家族名 `tttgbnumber`
   - `华文中宋.TTF` → 家族名 `STZhongsong`
3. **系统字体回退**：默认字体栈按 自带家族 → 系统常见中文字体（Microsoft YaHei / PingFang SC / Noto Sans CJK SC / WenQuanYi Micro Hei / SimHei）→ `sans-serif` 排列

注册用自定义英文家族名，避免字体内部名乱码（第三方插件雀魂已验证的坑位处理）。

### 2.3 字体缺失显性告警

启动时探测一次系统 CJK 字体（Linux/Android 走 `fc-list`，其他平台保守认为系统必带），一个都找不到就 `logger.warn` 进日志并给出安装指引，不再静默豆腐。探测结果缓存，重复调用不再探测。

### 2.4 初始化时机

`lib/bot.js` 启动流程在插件加载前调用 `canvas.init()`（幂等），失败仅记日志不阻断启动。插件无需自行初始化。

### 2.5 引入方式

```js
// 插件内（推荐）：e.runtime.canvas
import { canvas } from "#yunzai";
```

### 2.6 API

| 函数 | 说明 | 返回 |
|---|---|---|
| `init()` | 初始化底座（启动流程已自动调用；幂等）：加载包 → 注册自带字体 → 探测系统字体 | Promise\<boolean\> 通道是否可用 |
| `available()` | 轻量渲染通道是否可用（未初始化或加载失败为 false） | boolean |
| `createCanvas(width, height)` | 创建画布（透传 @napi-rs/canvas）；通道不可用时抛错提示 | Canvas |
| `loadImage(data)` | 加载图片二进制为 canvas Image（URL 图先经 axios 等取 buffer） | Promise\<Image\> |
| `registerFont(filePath, family)` | 注册插件自带字体；文件不存在/注册失败返回 false 不抛错 | boolean |
| `registerBundledFonts()` | 重新注册本体自带字体（一般无需调用，init 已做） | string[] 成功家族名 |
| `probeSystemFonts()` | 探测系统 CJK 字体（结果缓存） | Promise\<boolean\> |
| `defaultFontStack()` | 默认中文字体栈字符串（canvas ctx.font 与 HTML 模板共用同一回退逻辑） | string |
| `raw()` | 底层 @napi-rs/canvas 包直出（LoadImageOptions 等高级 API 用）；不可用时为 null | object \| null |

### 2.7 典型用法：概率曲线图

```js
const { canvas } = require("../lib/canvas.js"); // 或 e.runtime.canvas

const cv = canvas.createCanvas(600, 300);
const ctx = cv.getContext("2d");
ctx.font = `16px ${canvas.defaultFontStack()}`; // 统一字体栈，中文不豆腐
ctx.fillStyle = "#fff";
ctx.fillRect(0, 0, 600, 300);
// ... 绘制折线/坐标轴 ...
const png = cv.toBuffer("image/png");
// 发送：segment.image(png) 或走本体发送链路
```

---

## 3. 测试与验证

- `test/compute.test.mjs`：精度边界（2^53 往返）、64 位 ID 排序、运算截断语义、格式化规则
- `test/canvas.test.mjs`：字体注册、字体栈去重、PNG 魔数、中文绘制、图片加载、降级容错
- 跑法：`pnpm test:regression`（含全部既有回归，当前 554 项全过）

---

## 4. 部署环境字体覆盖（配套修复，2026-12-28）

| 环境 | 中文字体 | emoji 字体 |
|---|---|---|
| 本体官方 Dockerfile | fonts-wqy-microhei（既有） | **fonts-noto-color-emoji（本次补）** |
| one-button Dockerfile | fonts-wqy-microhei + zenhei（既有） | — |
| YZv3.sh Debian/Ubuntu/Arch | wqy 系（既有） | — |
| YZv3.sh **dnf/yum（Fedora/RHEL 系）** | **google-noto-sans-cjk-sc-fonts（本次补）** | — |
| YZv3.sh **zypper（openSUSE）** | **wqy-microhei-mono（本次补）** | — |
| YZv3.sh **apk（Alpine）** | **font-noto-cjk（本次补）** | — |
| YZv3.sh Termux | **Noto Sans SC 可变 TTF（本次从商业字体 SimHei 换成 OFL 开源字体，三源下载+魔数校验兼容 TTF/OTF）** | — |

裸机自装 Linux 环境仍靠用户自装字体包——底座启动时的 `probeSystemFonts` 告警会显性提示缺失与安装指引。