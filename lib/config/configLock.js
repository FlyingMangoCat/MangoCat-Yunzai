import fs from "node:fs";
import path from "node:path";

/**
 * 配置文件写入锁
 *
 * 面板与后续的群内配置指令是同一份配置文件的两个写入口。
 * 写入流程为「读文件 → 内存改 → 备份 → 原子替换」，两入口并发时后写者
 * 会基于过期内容整体覆盖，吞掉先写者的改动（lost update）。
 * 本模块提供跨进程互斥：获取锁 → 读改写 → 释放锁。
 *
 * 实现：mkdir 原子锁目录 + 锁内写持有者信息 + 超时自动抢占。
 * - mkdir 在文件系统上是原子操作，天然互斥，无需第三方依赖
 * - 持有者信息（pid/时间）用于诊断与超时抢占：进程崩溃遗留的锁在
 *   STALE_MS 后可被接管，避免一次崩溃把配置写永久锁死
 * - 超时抢占采用「重命名抢占」：把过期锁目录改名独占，改名失败说明
 *   原持有者刚刚释放或被他人抢先，本次获取失败，杜绝双持有
 *
 * 仅协调"使用本锁的写入口"之间的并发；绕过本模块直接写文件的进程不受约束。
 */

const LOCK_ROOT = path.resolve("data/config_lock");
/** 超过此时长视为持有者已崩溃，允许抢占 */
const STALE_MS = 10 * 1000;

function lockDir(file) {
  // 文件绝对路径转安全目录名：分隔符与盘符替换为 _，避免路径穿越与非法目录名
  const abs = path.resolve(file);
  return path.join(LOCK_ROOT, `${abs.replace(/[:\\/]/g, "_")}.lock`);
}

function readHolder(dir) {
  try {
    return fs.readFileSync(path.join(dir, "holder.json"), "utf8");
  } catch {
    return "";
  }
}

function isStale(dir) {
  try {
    const holder = JSON.parse(readHolder(dir) || "{}");
    return Date.now() - Number(holder.at || 0) > STALE_MS;
  } catch {
    // holder.json 缺失或损坏：以目录 mtime 兜底判断
    try {
      return Date.now() - fs.statSync(dir).mtimeMs > STALE_MS;
    } catch {
      return true;
    }
  }
}

/**
 * 获取指定文件的写入锁
 * @param {string} file 配置文件路径
 * @param {number} [timeoutMs=3000] 最长等待时间，超时抛错（防死等挂住请求）
 * @returns {{release: () => void}} 释放句柄；必须调用，否则锁持有到超时
 */
export function acquireConfigLock(file, timeoutMs = 3000) {
  const dir = lockDir(file);
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      // 先确保锁根目录存在（首次使用时 data/ 下可能还没有 config_lock）
      fs.mkdirSync(LOCK_ROOT, { recursive: true });
      fs.mkdirSync(dir);
      fs.writeFileSync(
        path.join(dir, "holder.json"),
        JSON.stringify({ pid: process.pid, at: Date.now() }),
      );
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {
            // 释放失败留给超时抢占兜底，不向上抛错干扰主流程
          }
        },
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      // 锁被占用：过期则尝试改名抢占，否则等待重试
      if (isStale(dir)) {
        const seized = `${dir}.seize-${process.pid}-${Date.now()}`;
        try {
          fs.renameSync(dir, seized);
          fs.rmSync(seized, { recursive: true, force: true });
          // 抢占成功：过期锁已清除，下一轮循环重新 mkdir 即拿到锁
          continue;
        } catch {
          // 抢占失败（原持有者已释放或他人抢先）：回到正常等待逻辑
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`配置写入繁忙：${path.basename(file)} 正被另一入口修改，请稍后重试`);
      }
      const waitUntil = Math.min(deadline, Date.now() + 50);
      const waitMs = Math.max(0, waitUntil - Date.now());
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
}
