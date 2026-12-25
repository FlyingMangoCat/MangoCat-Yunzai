/**
 * #设置 开关卡片渲染
 *
 * 开关类配置的卡片图照 liulian 的开关写法：状态渲染成「已开启/已关闭」色块，
 * 走本体渲染器（e.runtime.render → puppeteer 截图），模板与样式放在
 * plugins/other/resources/settings/ 下，复用 liulian 的通用布局与字体资源。
 *
 * 渲染失败不阻断：调用方（settings.js）捕获异常后降级为文字回执。
 */

/** 开关状态色块 HTML（照 liulian getStatus 的 class 约定，样式见 settings.css） */
function statusHtml(on) {
  return on
    ? '<div class="cfg-status">已开启</div>'
    : '<div class="cfg-status status-off">已关闭</div>';
}

/**
 * 渲染开关卡片图并发送
 * @param e 消息事件对象（提供 runtime.render 与 reply）
 * @param item 配置项定义（settingsItems.buildItems 产出）
 * @param on 目标开关状态
 * @returns {Promise<boolean>} 是否成功发送卡片
 */
export async function buildSwitchCard(e, item, on) {
  if (!e?.runtime?.render) return false;

  const data = {
    title: item.title,
    cmd: item.cmd,
    hint: item.hint || "",
    status: statusHtml(on),
    bgType: on ? "on" : "off",
  };

  // render 默认 retType 非 base64 时内部已调用 e.reply 发图；
  // 此处显式取 base64 再自行发送，便于失败时降级文字
  const base64 = await e.runtime.render("other", "settings/switch", data, { retType: "base64" });
  if (!base64) return false;

  await e.reply(base64);
  return true;
}
