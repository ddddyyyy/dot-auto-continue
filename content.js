(() => {
  const DEFAULT_MESSAGE = "继续";
  const IDLE_REQUIRED_MS = 10000; // 连续确认空闲满 10 秒才发送
  const MIN_SEND_INTERVAL_MS = 25000; // 两次发送之间的硬性最短冷却（25 秒）
  const SEND_CONFIRM_TIMEOUT_MS = 5000; // 点击发送后等待确认的最长时间
  const REPLY_WAIT_TIMEOUT_MS = 180000; // 发送成功后，等待新回复出现的最长时间
  const MAX_SEND_FAILURES = 3; // 连续发送失败达到该次数后自动关闭
  const TEXT_BUFFER_MS = 2500; // 文本停止变化后的缓冲时间
  const DOM_ACTIVITY_WINDOW_MS = 3000; // 统计页面变动的时间窗口
  // 页面上有一个元素会持续改样式（页面在后台时约每秒 1 次，在前台时约每秒 7~8 次），
  // Dot 空闲时也是如此，所以它不能作为运行依据：
  // 单纯的样式变动必须在窗口内非常密集（达到这个批次数，约每秒 10 次以上）才算运行
  const MUTATION_BURST_THRESHOLD = 30;
  const MIN_REPLY_CHARS = 3; // 自动消息之后出现至少这么多有效字符，才算有新回复

  document.getElementById("dot-auto-continue-panel")?.remove();

  let enabled = false;
  let rounds = 0;
  let maxRounds = 10; // 默认 10 次；设为 0 表示不限次数（∞）
  let autoMessage = DEFAULT_MESSAGE;
  let currentStateText = "已关";
  let idleSince = null;
  let pendingDraft = null;
  let waitingForReply = false;
  let sendAttemptAt = 0;
  let sendCounted = false;
  let consecutiveSendFailures = 0;
  let sentMessage = null;
  let sentMessageCount = 0;
  let dotSend = null;
  let sentTailSnapshot = "";
  let sentBaseText = ""; // 发送前的对话文本，用于按位置定位自动消息
  let lastSentAt = 0;
  let lastTextChangeAt = Date.now() - 5000;
  let lastMainText = "";
  let saveTimer = null;
  let lastHref = location.href;
  let lastStructuralAt = 0; // 最近一次“内容或结构”变动（非样式）的时间
  let ignoreActivityUntil = 0; // 在此时间之前，脚本自己操作输入框引起的页面变动不计入运行判断
  let activityBatches = []; // 时间窗口内每批页面变动的时间戳
  let editorRef = null;
  let composerRef = null;
  let tickText = null; // 同一次定时器内复用的主区域文本
  const visualSig = new WeakMap(); // 视觉元素 -> 上一次像素签名
  const pixChangeAt = new WeakMap(); // 视觉元素 -> 最近一次像素变化的时间
  const pixSkip = new WeakSet(); // 跨域无法读取像素的元素

  const panel = document.createElement("div");
  panel.id = "dot-auto-continue-panel";

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";

  const maxInput = document.createElement("input");
  maxInput.type = "number";
  maxInput.min = "0";
  maxInput.value = String(maxRounds);
  maxInput.title = "最大发送次数（0 为不限）";
  maxInput.setAttribute("aria-label", maxInput.title);

  const statusEl = document.createElement("span");
  const grip = document.createElement("div");
  grip.className = "dot-panel-grip";
  grip.title = "拖动移动浮窗，双击恢复默认位置";
  panel.append(grip, toggleBtn, maxInput, statusEl);
  document.body.appendChild(panel);

  // 保存可移动范围内的相对位置，让贴边的面板在窗口和状态文字变化时仍然可见。
  let position = null;
  let drag = null;
  const bounds = () => ({
    x: Math.max(0, document.documentElement.clientWidth - panel.offsetWidth),
    y: Math.max(0, document.documentElement.clientHeight - panel.offsetHeight),
  });
  const placePanel = () => {
    if (!position) return;
    const limit = bounds();
    panel.style.inset = `${position.y * limit.y}px auto auto ${position.x * limit.x}px`;
  };
  const sizeObserver = new ResizeObserver(placePanel);
  sizeObserver.observe(panel);
  window.addEventListener("resize", placePanel);

  grip.addEventListener("pointerdown", (event) => {
    if (drag || event.button !== 0 || !event.isPrimary) return;
    const rect = panel.getBoundingClientRect();
    grip.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top };
  });
  const fraction = (value, limit) => limit ? Math.min(1, Math.max(0, value / limit)) : 0;
  grip.addEventListener("pointermove", (event) => {
    if (event.pointerId !== drag?.id) return;
    const limit = bounds();
    position = {
      x: fraction(event.clientX - drag.dx, limit.x),
      y: fraction(event.clientY - drag.dy, limit.y),
    };
    placePanel();
  });
  grip.addEventListener("lostpointercapture", (event) => {
    if (event.pointerId !== drag?.id) return;
    drag = null;
    if (position) chrome.storage?.local.set({ panelPosition: position });
  });
  grip.addEventListener("dblclick", () => {
    position = null;
    panel.style.removeProperty("inset");
    chrome.storage?.local.remove("panelPosition");
  });

  const reachedLimit = () => maxRounds > 0 && rounds >= maxRounds;

  const render = (stateText = currentStateText) => {
    currentStateText = stateText;
    const toggleLabel = enabled ? "自动继续：开" : "自动继续：关";
    if (toggleBtn.textContent !== toggleLabel) {
      toggleBtn.textContent = toggleLabel;
      toggleBtn.setAttribute("aria-pressed", String(enabled));
    }
    const maxLabel = maxRounds === 0 ? "∞" : String(maxRounds);
    const statusLabel = `${stateText} ${rounds}/${maxLabel}`;
    if (statusEl.textContent !== statusLabel) statusEl.textContent = statusLabel;
  };

  chrome.storage?.local.get(["maxRounds", "autoMessage", "panelPosition"], (res) => {
    if (chrome.runtime?.lastError || !res) return;
    if (Number.isInteger(res.maxRounds) && res.maxRounds >= 0) {
      maxRounds = res.maxRounds;
      maxInput.value = String(maxRounds);
      render();
    }
    if (typeof res.autoMessage === "string") {
      autoMessage = res.autoMessage.trim() || DEFAULT_MESSAGE;
    }
    const saved = res.panelPosition;
    if (!drag && !position && saved && [saved.x, saved.y].every(
      (n) => Number.isFinite(n) && n >= 0 && n <= 1
    )) {
      position = saved;
      placePanel();
    }
  });

  // normalize 为 true 时把输入框内容规范化回合法数字（失焦/回车时）
  const saveMaxRounds = (normalize) => {
    const parsed = parseInt(maxInput.value, 10);
    // 输入为空或为负数时保持原值，避免清空输入框被当成 0（不限次数）
    if (Number.isNaN(parsed) || parsed < 0) {
      if (normalize) maxInput.value = String(maxRounds);
      return;
    }
    maxRounds = parsed;
    if (normalize) maxInput.value = String(maxRounds);
    render();

    clearTimeout(saveTimer);
    const write = () => chrome.storage?.local.set({ maxRounds });
    if (normalize) write();
    else saveTimer = setTimeout(write, 300);
  };

  maxInput.addEventListener("input", () => saveMaxRounds(false));
  maxInput.addEventListener("change", () => saveMaxRounds(true));

  const isVisible = (el) => {
    if (!el || panel.contains(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const getMainRoot = () => document.querySelector("main") || document.body;

  const getEditor = () => {
    const preferred = [...document.querySelectorAll('main [data-composer-markdown][contenteditable="true"], #prompt-textarea')].find(isVisible);
    if (preferred) return preferred;

    const candidates = [
      ...document.querySelectorAll(
        '#prompt-textarea, [contenteditable="true"], textarea, [role="textbox"]'
      ),
    ].filter(isVisible);
    candidates.sort(
      (a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom
    );
    return candidates[0] || null;
  };

  const readEditorText = (el) => (el?.value ?? el?.innerText ?? "").trim();

  const getMainText = (editor) => {
    if (tickText && tickText.editor === editor) return tickText.text;
    const root = getMainRoot();
    let text = root.innerText || "";
    if (root.contains(panel) && panel.innerText) text = text.replace(panel.innerText, "");
    if (editor?.innerText && root.contains(editor)) {
      const draftAt = text.lastIndexOf(editor.innerText);
      if (draftAt !== -1) text = text.slice(0, draftAt) + text.slice(draftAt + editor.innerText.length);
    }
    tickText = { editor, text: text.trim() };
    return tickText.text;
  };

  // 去掉空白和标点符号，只留有效字符
  const compact = (s) => s.replace(/[\s\p{P}\p{S}]+/gu, "");

  // 自动消息之后的对话文本；有新回复时这段文本会出现或变长
  const getReplyTail = (editor, message) => {
    const text = getMainText(editor);
    if (sentBaseText) {
      // 按位置定位：发送前文本之后应出现本次自动消息
      const anchor = sentBaseText.slice(-300);
      const pos = text.lastIndexOf(anchor);
      if (pos !== -1) {
        const after = text.slice(pos + anchor.length);
        const i = after.indexOf(message);
        return { text: i !== -1 && i <= 40 ? after.slice(i + message.length) : "", positional: true };
      }
    }
    const idx = text.lastIndexOf(message);
    return {
      text: idx === -1 ? text.slice(-200) : text.slice(idx + message.length).trim(),
      positional: false,
    };
  };

  const countMessageBubbles = (editor, message) => {
    const root = getMainRoot();
    let count = 0;
    const els = root.querySelectorAll("div, p, span");
    for (const el of els) {
      if (panel.contains(el) || editor?.contains(el) || el.children.length > 0) continue;
      if ((el.textContent || "").trim() === message) count += 1;
    }
    return count;
  };

  const getDotTurns = () => [...getMainRoot().querySelectorAll("article[data-message-id][data-dot-quote-author]")];
  const isDotReply = (turn) => turn.getAttribute("data-dot-message") === "true";
  const readDotBody = (turn) => readEditorText(turn.querySelector("[data-dot-selectable-message], [data-selected-text-overlay-target]"));
  const getDotTurnId = (turn) => turn?.getAttribute("data-message-id");

  const hasUnansweredMessage = (editor) => {
    const lastDotTurn = getDotTurns().at(-1);
    const matches = (text) => text === autoMessage || text === sentMessage;
    if (lastDotTurn) return !isDotReply(lastDotTurn) && matches(readDotBody(lastDotTurn));
    const turns = getMainRoot().querySelectorAll("[data-message-author-role]");
    const lastTurn = turns[turns.length - 1];
    if (lastTurn) {
      return lastTurn.getAttribute("data-message-author-role") === "user" && matches(readEditorText(lastTurn));
    }
    const text = getMainText(editor);
    return matches(text.slice(text.lastIndexOf("\n") + 1));
  };

  toggleBtn.addEventListener("click", () => {
    enabled = !enabled;
    idleSince = null;
    releaseDraft(true);
    waitingForReply = false;
    sendCounted = false;
    dotSend = null;
    consecutiveSendFailures = 0;
    sentBaseText = "";
    if (enabled) {
      rounds = 0;
      tickText = null;
      lastHref = location.href;
      lastMainText = getMainText(getEditor());
      lastTextChangeAt = Date.now() - 5000;
    }
    render(enabled ? "检测中" : "已关");
  });

  // 按 DOM 结构定位顶部 Dot 标题栏（标题 + 头像所在的紧凑容器），结果缓存 2 秒
  let headerBoxCache = { el: null, at: 0 };
  const getDotHeaderBox = (editor) => {
    const now = Date.now();
    if (headerBoxCache.el && headerBoxCache.el.isConnected && now - headerBoxCache.at < 2000) {
      return headerBoxCache.el;
    }
    headerBoxCache = { el: null, at: now };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    const boxes = [];
    while ((node = walker.nextNode())) {
      // 去掉空白和零宽字符再比较，避免标题里夹带不可见字符时匹配失败
      const txt = (node.nodeValue || "").replace(/[\s\u200b\ufeff\u00ad]/g, "");
      if (!/^dot[›>❯]?$/i.test(txt)) continue;
      const el = node.parentElement;
      // 左侧边栏的会话列表、消息里的作者名（小写 dot）也会匹配，跳过，只认顶部标题
      if (
        !isVisible(el) ||
        el.closest(
          'nav, aside, article, [data-message-author-role], [data-sidebar-cycle-item], [data-sidebar-destination], [data-testid*="sidebar" i]'
        )
      ) {
        continue;
      }

      // 从标题往上找：在容器还“紧凑”（不高、文字不多）的范围内，取最大的那个包含视觉元素的容器。
      // 以前遇到标题旁的小图标就停住，容器太小时会把旁边的头像漏掉
      let cur = el;
      let best = null;
      while (cur.parentElement && cur.parentElement !== document.body) {
        const parent = cur.parentElement;
        if (editor && parent.contains(editor)) break;
        const rect = parent.getBoundingClientRect();
        const textLen = (parent.innerText || "").trim().length;
        if (rect.height > 140 || textLen > 80) break;
        cur = parent;
        if (parent.querySelector("canvas, video, img, svg, [style*='background-image' i]")) {
          best = cur;
        }
      }
      if (best) boxes.push(best);
    }
    // 多个匹配时取位置最靠上的（顶部标题栏）
    boxes.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    headerBoxCache.el = boxes[0] || null;
    return headerBoxCache.el;
  };

  // ---------- 头像动画检测：CSS 动画、播放中的视频、画布/图片的像素变化 ----------
  let sampleCanvas = document.createElement("canvas");
  let sampleCtx = null;
  const resetSampleCanvas = () => {
    sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = sampleCanvas.height = 12;
    sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
  };
  resetSampleCanvas();

  // 读取元素当前画面的签名；跨域无法读取时返回 null
  const pixelSig = (el) => {
    try {
      if (el.tagName === "IMG" && !(el.complete && el.naturalWidth > 0)) return null;
      sampleCtx.clearRect(0, 0, 12, 12);
      sampleCtx.drawImage(el, 0, 0, 12, 12);
      const d = sampleCtx.getImageData(0, 0, 12, 12).data;
      let h = 0;
      for (let i = 0; i < d.length; i += 4) {
        h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7 + d[i + 3] * 11) | 0;
      }
      return h;
    } catch (err) {
      // 采样画布被跨域图片污染后无法再读取：换一块新画布，并跳过该元素
      if (err && err.name === "SecurityError") {
        pixSkip.add(el);
        resetSampleCanvas();
      }
      return null;
    }
  };

  // 记录一次像素采样；与上次不同就记下变化时间
  const notePixels = (el) => {
    if (pixSkip.has(el)) return;
    const sig = pixelSig(el);
    if (sig === null) return;
    const prev = visualSig.get(el);
    visualSig.set(el, sig);
    if (prev !== undefined && prev !== sig) pixChangeAt.set(el, Date.now());
  };

  const isMessageContent = (el) =>
    Boolean(
      el.closest(
        "article, [data-message-author-role], [data-testid^='conversation-turn'], blockquote, pre, li"
      )
    );

  // 可能是头像/动画载体的视觉元素：标题栏内的全部，加上页面上的小画布、视频、图片
  const collectVisualCandidates = (editor) => {
    const out = [];
    const seen = new Set();
    const add = (el) => {
      if (el && !seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    };
    const inSize = (el, min, max) => {
      const r = el.getBoundingClientRect();
      const size = Math.max(r.width, r.height);
      return size >= min && size <= max;
    };
    const box = getDotHeaderBox(editor);
    if (box) for (const el of box.querySelectorAll("canvas, video, img, svg")) add(el);
    for (const el of document.querySelectorAll("canvas, video")) {
      if (panel.contains(el) || isMessageContent(el) || !isVisible(el) || !inSize(el, 8, 240)) {
        continue;
      }
      add(el);
    }
    for (const el of document.querySelectorAll("img")) {
      if (panel.contains(el) || isMessageContent(el) || !isVisible(el) || !inSize(el, 8, 120)) {
        continue;
      }
      add(el);
    }
    return out.slice(0, 16);
  };

  // 扫描视觉元素是否在动；结果在同一个定时器周期内复用
  let visualScan = { at: 0, editor: undefined, result: [] };
  const scanVisuals = (editor) => {
    const now = Date.now();
    if (visualScan.editor === editor && now - visualScan.at < 400) return visualScan.result;
    const result = [];
    for (const el of collectVisualCandidates(editor)) {
      notePixels(el);
      const videoPlaying = el.tagName === "VIDEO" && !el.paused && !el.ended;
      const cssAnim =
        typeof el.getAnimations === "function" &&
        el.getAnimations().some((a) => a.playState === "running");
      result.push({ el, videoPlaying, cssAnim, pixRecent: now - (pixChangeAt.get(el) || 0) < 1500 });
    }
    visualScan = { at: now, editor, result };
    // 130 毫秒后再采一次样，错开采样间隔；否则动画周期恰好等于采样周期时每次都会采到同一帧
    setTimeout(() => {
      if (document.hidden) return;
      for (const item of result) notePixels(item.el);
    }, 130);
    return result;
  };

  const isHeaderBoxAnimating = (editor) => {
    const box = getDotHeaderBox(editor);
    if (!box) return false;
    const nodes = [box, ...box.querySelectorAll("*")].slice(0, 120);
    for (const el of nodes) {
      if (
        typeof el.getAnimations === "function" &&
        el.getAnimations().some((a) => a.playState === "running")
      ) {
        return true;
      }
      const cs = getComputedStyle(el);
      if (cs.animationName && cs.animationName !== "none" && cs.animationPlayState !== "paused") {
        return true;
      }
    }
    return false;
  };

  const isDotAvatarAnimating = (editor) => {
    if (isHeaderBoxAnimating(editor)) return true;
    return scanVisuals(editor).some((v) => v.videoPlaying || v.cssAnim || v.pixRecent);
  };

  // 找到包含多个按钮的底部输入栏容器
  const getComposerContainer = (editor) => {
    if (!editor) return null;
    let node = editor.parentElement;
    while (node && node !== document.body) {
      const btns = [...node.querySelectorAll("button")].filter(isVisible);
      if (btns.length >= 2) return node;
      node = node.parentElement;
    }
    return editor.parentElement;
  };

  // 按 DOM 邻接关系（输入栏前序兄弟节点 + 主区域末尾节点）检测等待条，不写死像素距离
  const hasPendingStatusPill = (editor) => {
    const candidates = [];
    const composer = getComposerContainer(editor);
    let anchor = composer;
    while (anchor && anchor !== document.body) {
      let prev = anchor.previousElementSibling;
      let steps = 0;
      while (prev && steps < 3) {
        candidates.push(prev, ...prev.querySelectorAll("div, span, p"));
        prev = prev.previousElementSibling;
        steps += 1;
      }
      if (candidates.length > 0) break;
      anchor = anchor.parentElement;
    }

    const rootLeaves = [...getMainRoot().querySelectorAll("div, span, p")].slice(-25);
    candidates.push(...rootLeaves);

    // 等待条也可能位于输入栏容器内部（输入框上方）；这部分只认“…”类符号，避免误判输入栏里的按钮文字
    const composerOnly = new Set();
    if (composer) {
      for (const el of composer.querySelectorAll("div, span, p")) {
        candidates.push(el);
        composerOnly.add(el);
      }
    }

    // Dot 标题栏里的状态文字（如“正在处理”）也算运行标志
    const box = getDotHeaderBox(editor);
    if (box) candidates.push(...box.querySelectorAll("div, span, p"));

    const DOTS = /^(\.{2,}|…|•{2,}|·{2,})/;
    const STATUS =
      /^(正在|思考中|运行中|执行中|处理中|工作中|加载中|生成中|Thinking|Working|Running|Generating|Loading|In progress|Processing)/i;
    for (const el of candidates) {
      if (!isVisible(el) || (editor && editor.contains(el))) continue;
      if (isMessageContent(el) || el.querySelector("article[data-message-id]")) continue;
      const t = (el.innerText || "").trim();
      if (t.length <= 24) {
        if (DOTS.test(t)) return true;
        if (!composerOnly.has(el) && STATUS.test(t)) return true;
      }
      if (composerOnly.has(el)) continue;
      const dots = el.querySelectorAll("svg circle");
      if (dots.length >= 3 && t.length <= 2) {
        return true;
      }
    }
    return false;
  };

  const getActionButton = (editor) => {
    const composer = getComposerContainer(editor);
    if (!composer) return null;
    const btns = [...composer.querySelectorAll("button")].filter(isVisible);
    if (!btns.length) return null;
    // 只识别有发送标识或明确提交表单的按钮。
    const NON_SEND =
      /stop|停止|中断|取消|cancel|microphone|dictat|speech|voice|语音|麦克风|attach|upload|文件|附件|上传/i;
    const labelOf = (btn) =>
      `${btn.getAttribute("data-testid") || ""} ${btn.getAttribute("aria-label") || ""}`;
    const safe = btns.filter((btn) => !NON_SEND.test(labelOf(btn)));
    const sendBtn = safe.find((btn) =>
      btn.matches('button[data-testid="send-button" i], button[aria-label="Send" i], button[aria-label="Send message" i], button[aria-label="发送"], button[aria-label="发送消息"]')
    );
    return sendBtn ?? safe.find((btn) =>
      btn.matches('button[type="submit"]') && btn.form?.contains(editor)
    );
  };

  const getStopButton = () =>
    document.querySelector(
      'button[data-testid="stop-button"], button[data-testid*="stop" i], button[aria-label*="stop" i], button[aria-label*="停止"], button[aria-label*="中断"]'
    );

  // 真正可见：有尺寸，且自身和往上 8 层祖先都没有被隐藏
  const isShown = (el) => {
    if (!isVisible(el)) return false;
    let cur = el;
    for (let i = 0; cur && i < 8; i += 1, cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
    }
    return true;
  };

  const pruneActivityBatches = (now) => {
    while (activityBatches.length && now - activityBatches[0] > DOM_ACTIVITY_WINDOW_MS) {
      activityBatches.shift();
    }
  };

  // 最近 3 秒内页面是否有足以说明“Dot 在运行”的变动
  const hasRecentPageActivity = () => {
    const now = Date.now();
    pruneActivityBatches(now);
    return (
      now - lastStructuralAt < DOM_ACTIVITY_WINDOW_MS ||
      activityBatches.length >= MUTATION_BURST_THRESHOLD
    );
  };

  // Dot 头像装饰的动画开关：页面用 CSS 变量 --decorative-animation-play-state 表示播放/暂停
  const isDecorativePlaying = () => {
    for (const el of document.querySelectorAll('[class*="decorative-animation-play-state"]')) {
      const cls = el.getAttribute("class") || "";
      if (cls.includes("decorative-animation-play-state:running")) return true;
      try {
        const v = getComputedStyle(el)
          .getPropertyValue("--decorative-animation-play-state")
          .trim();
        if (v && v !== "paused") return true;
      } catch {
        // 读取失败时忽略
      }
    }
    return false;
  };

  // Dot 工作时会显示一个带闪光效果的状态提示，它交替出现和隐藏
  const hasLoadingShimmer = (editor) => {
    const composer = getComposerContainer(editor);
    for (const el of getMainRoot().querySelectorAll('[class*="loading-shimmer"]')) {
      if (composer && composer.contains(el)) continue;
      if (el.closest('[aria-hidden="true"]')) continue;
      if (isShown(el)) return true;
    }
    return false;
  };

  const hasStreamingReply = (editor) => {
    const root = getMainRoot();
    const turnSelector = "article[data-message-id][data-dot-quote-author], [data-message-author-role]";
    const turns = root.querySelectorAll(turnSelector);
    const latest = turns[turns.length - 1];
    const composer = getComposerContainer(editor);
    const streaming = '[data-is-streaming="true"], [data-streaming="true"], .result-streaming';

    // aria-busy 也用于附件预览等控件，只信任最新回复本身的忙碌状态。
    for (const el of root.querySelectorAll(`${streaming}, [aria-busy="true"]`)) {
      if (el.closest('nav, aside, [aria-hidden="true"]') || !isShown(el)) continue;
      if (composer?.contains(el) && (!latest || !composer.contains(latest))) continue;
      const turn = el.closest(turnSelector);
      if (turn) {
        if (turn !== latest) continue;
        const role = turn.getAttribute("data-message-author-role");
        if (role ? role !== "assistant" : !isDotReply(turn)) continue;
      }
      if (el === latest || el.matches(streaming)) return true;
    }
    return false;
  };

  const getRunningReason = (editor, ignoreTextChange = false, ignoreActivity = false) => {
    if (hasLoadingShimmer(editor)) return "状态提示";
    if (hasPendingStatusPill(editor)) return "等待条";
    if (isVisible(getStopButton())) return "stop按钮";
    if (isDecorativePlaying()) return "dot动画";
    if (isDotAvatarAnimating(editor)) return "头像动画";

    if (hasStreamingReply(editor)) return "输出中";

    // 正在输入的提示条出现，说明 Dot 正在处理
    const typing = document.querySelector(".typing-indicator");
    if (typing && isShown(typing)) return "输入提示";

    // 文字输出、状态刷新等内容变动直接算运行；
    // 只有样式变动时，要短时间内大量出现才算（空闲时页面也有零星的样式变动）
    if (!ignoreActivity && hasRecentPageActivity()) return "页面变动";

    if (!ignoreTextChange) {
      const currentText = getMainText(editor);
      if (currentText !== lastMainText) {
        lastMainText = currentText;
        lastTextChangeAt = Date.now();
        return "字变";
      }
      if (Date.now() - lastTextChangeAt < TEXT_BUFFER_MS) return "缓冲";
    }

    return null;
  };

  const fillText = (el, text) => {
    ignoreActivityUntil = Date.now() + 1500;
    el.focus();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const proto =
        el.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
      el.dispatchEvent(
        new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" })
      );
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);

    const beforeInput = new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: text,
    });
    el.dispatchEvent(beforeInput);
    // 编辑器已自行处理 beforeinput 时不再重复插入
    if (beforeInput.defaultPrevented) return;

    document.execCommand("insertText", false, text);
    if (readEditorText(el) === text) return;

    // execCommand 未生效时的兜底
    el.textContent = text;
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: text,
      })
    );
  };

  // 清掉本次脚本填入的话术，用户改过的内容会保留
  const clearEditor = (el, message) => {
    if (readEditorText(el) !== message) return;
    ignoreActivityUntil = Date.now() + 1500;
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, "");
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      return;
    }

    if (document.activeElement !== el) {
      el.textContent = "";
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      return;
    }
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);

    const beforeInput = new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "deleteContentBackward",
    });
    el.dispatchEvent(beforeInput);
    if (beforeInput.defaultPrevented) return;
    document.execCommand("delete");
  };

  const pressEnter = (el) => {
    const opts = {
      key: "Enter",
      code: "Enter",
      bubbles: true,
      cancelable: true,
    };
    // 构造函数会忽略 keyCode/which，这里补上以兼容读取它们的页面
    for (const type of ["keydown", "keypress", "keyup"]) {
      const ev = new KeyboardEvent(type, opts);
      Object.defineProperty(ev, "keyCode", { get: () => 13 });
      Object.defineProperty(ev, "which", { get: () => 13 });
      el.dispatchEvent(ev);
    }
  };

  const failSend = (label) => {
    releaseDraft(true);
    waitingForReply = false;
    dotSend = null;
    sentBaseText = "";
    consecutiveSendFailures += 1;
    idleSince = null;
    if (consecutiveSendFailures >= MAX_SEND_FAILURES) {
      enabled = false;
      render(`${label}，已关闭`);
    } else {
      render(label);
    }
  };

  const releaseDraft = (clear) => {
    const draft = pendingDraft;
    if (!draft) return;
    pendingDraft = null;
    clearTimeout(draft.timer);
    draft.editor.removeEventListener("input", draft.onInput);
    if (clear && !draft.edited && draft.editor.isConnected) clearEditor(draft.editor, draft.message);
  };

  const onStorageChanged = (changes, area) => {
    if (area !== "local" || !changes.autoMessage) return;
    const value = changes.autoMessage.newValue;
    const message = (typeof value === "string" && value.trim()) || DEFAULT_MESSAGE;
    if (message === autoMessage) return;
    autoMessage = message;
    idleSince = null;
    if (pendingDraft?.timer != null) releaseDraft(true);
  };
  chrome.storage.onChanged.addListener(onStorageChanged);

  const onVisibilityChange = () => {
    idleSince = null;
    if (document.hidden && pendingDraft?.timer != null) releaseDraft(true);
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  const sendAutomaticMessage = (editor) => {
    idleSince = null;
    if (readEditorText(editor)) return;
    const message = autoMessage;
    const draft = { editor, message, edited: false, timer: null, onInput: null };
    draft.onInput = (event) => {
      if (event.isTrusted) draft.edited = true;
    };
    pendingDraft = draft;
    try {
      fillText(editor, message);
    } catch {
      failSend("输入失败");
      return;
    }
    editor.addEventListener("input", draft.onInput);

    draft.timer = setTimeout(() => {
      if (pendingDraft !== draft) return;
      draft.timer = null;
      if (
        !enabled || !panel.isConnected || document.hidden || location.href !== lastHref ||
        editor !== getEditor() || reachedLimit() || draft.edited
      ) {
        releaseDraft(true);
        return;
      }
      try {
        tickText = null;

        // 发送前的复查只看明确的运行信号（状态提示、等待条、停止按钮、正在输入提示）；
        // 页面变动和文字变化可能是脚本刚才聚焦输入框引起的，这里不作为依据
        const reason = getRunningReason(editor, true, true);
        if (reason) {
          releaseDraft(true);
          render(`运行[${reason}]`);
          return;
        }

        if (readEditorText(editor) !== message) {
          failSend("输入失败");
          return;
        }

        const sendBtn = getActionButton(editor);
        if (sendBtn && (sendBtn.disabled || sendBtn.getAttribute("aria-disabled") === "true")) {
          failSend("发送按钮不可用");
          return;
        }

        sentMessage = message;
        const dotTurns = getDotTurns();
        if (dotTurns.length > 0 || location.pathname.startsWith("/dots/")) {
          dotSend = { after: getDotTurnId(dotTurns.at(-1)), id: null };
        } else {
          dotSend = null;
          sentMessageCount = countMessageBubbles(editor, message);
          sentTailSnapshot = getReplyTail(editor, message).text;
          sentBaseText = getMainText(editor);
        }
        sendAttemptAt = Date.now();
        sendCounted = false;
        waitingForReply = true;
        idleSince = null;

        ignoreActivityUntil = Date.now() + 1500;
        if (sendBtn) {
          sendBtn.click();
        } else {
          // 只触发一次回车。以前回车之后又提交表单，同一条“继续”可能被发两次
          pressEnter(editor);
        }

        lastSentAt = Date.now();
        lastTextChangeAt = Date.now();
        render("确认发送");
      } catch {
        failSend("发送失败");
      }
    }, 250);
  };

  // ---------- 页面变动监听 ----------
  // 输入框里的输入和本面板自己的刷新不算页面活动
  const isIgnoredMutationTarget = (node) => {
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || !el.isConnected) return true;
    return panel.contains(el) || Boolean(composerRef && composerRef.contains(el));
  };

  const activityObserver = new MutationObserver((records) => {
    if (!enabled) return;
    const root = getMainRoot();
    let hit = false;
    let structural = false;
    for (const r of records) {
      // 聚焦输入框、点击发送会让页面产生一些属性变化，这些是脚本自己引起的，不算 Dot 在运行
      if (!root.contains(r.target) || isIgnoredMutationTarget(r.target) || Date.now() < ignoreActivityUntil) continue;
      hit = true;
      // 样式以外的变动（新增节点、文字变化、属性变化）才算内容或结构变动
      if (r.type !== "attributes" || r.attributeName !== "style") structural = true;
    }
    if (hit) {
      const now = Date.now();
      if (structural) lastStructuralAt = now;
      pruneActivityBatches(now);
      activityBatches.push(now);
    }
  });
  activityObserver.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });

  const timer = setInterval(() => {
    // 面板已被移除（例如脚本被重新注入）时，停掉这个旧实例的定时器
    if (!panel.isConnected) {
      clearInterval(timer);
      sizeObserver.disconnect();
      window.removeEventListener("resize", placePanel);
      activityObserver.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      releaseDraft(true);
      chrome.storage.onChanged.removeListener(onStorageChanged);
      return;
    }
    if (!enabled) return;
    tickText = null;

    const editor = getEditor();
    if (editor !== editorRef) {
      editorRef = editor;
      idleSince = null;
    }
    composerRef = getComposerContainer(editor);

    if (location.href !== lastHref) {
      // 页面内切换了会话：清掉与上一段对话相关的等待状态，重新开始检测
      lastHref = location.href;
      releaseDraft(true);
      waitingForReply = false;
      sendCounted = false;
      dotSend = null;
      sentMessage = null;
      sentBaseText = "";
      idleSince = null;
      lastMainText = getMainText(editor);
      lastTextChangeAt = Date.now() - TEXT_BUFFER_MS;
    }

    if (reachedLimit()) {
      enabled = false;
      releaseDraft(true);
      render("已达上限");
      return;
    }

    if (document.hidden) {
      idleSince = null;
      render("后台暂停");
      return;
    }

    if (!editor) {
      idleSince = null;
      render("未找到输入框");
      return;
    }

    if (pendingDraft?.timer != null) return;

    const dotTurns = waitingForReply && dotSend ? getDotTurns() : null;
    if (waitingForReply) {
      const now = Date.now();
      const editorCleared = pendingDraft?.editor === editor && !pendingDraft.edited && !readEditorText(editor);
      let confirmed = sendCounted;
      if (!confirmed && dotSend) {
        const anchor = dotTurns.findIndex((turn) => getDotTurnId(turn) === dotSend.after);
        if (!dotSend.after || anchor !== -1) {
          const nextUserTurn = dotTurns.slice(anchor + 1).find((turn) => !isDotReply(turn));
          if (nextUserTurn && (readDotBody(nextUserTurn) === sentMessage || editorCleared)) {
            dotSend.id = getDotTurnId(nextUserTurn);
            confirmed = true;
          }
        }
      } else if (!confirmed) {
        confirmed = editorCleared || countMessageBubbles(editor, sentMessage) > sentMessageCount;
      }
      idleSince = null;

      if (!confirmed) {
        if (now - sendAttemptAt < SEND_CONFIRM_TIMEOUT_MS) {
          render("确认发送");
        } else {
          failSend("发送未生效");
        }
        return;
      }

      consecutiveSendFailures = 0;
      if (!sendCounted) {
        releaseDraft(false);
        sendCounted = true;
        rounds += 1;
        if (reachedLimit()) {
          enabled = false;
          render("已达上限");
          return;
        }
      }
    }

    // 先判断是否仍在运行：等待条等非回复内容不应被当成新回复
    const reason = getRunningReason(editor);
    if (reason) {
      idleSince = null;
      render(waitingForReply ? `运行[${reason}]·等回复` : `运行[${reason}]`);
      return;
    }

    if (waitingForReply) {
      const now = Date.now();
      let hasNewTail;
      if (dotSend) {
        const sentAt = dotTurns.findIndex((turn) => getDotTurnId(turn) === dotSend.id);
        hasNewTail = sentAt !== -1 && dotTurns.slice(sentAt + 1).some((turn) => isDotReply(turn) && readDotBody(turn));
      } else {
        const { text: tailNow, positional } = getReplyTail(editor, sentMessage);
        hasNewTail = compact(tailNow).length >= MIN_REPLY_CHARS && (positional || tailNow !== sentTailSnapshot);
      }
      if (hasNewTail) {
        waitingForReply = false;
        dotSend = null;
        sentBaseText = "";
        lastMainText = getMainText(editor);
        lastTextChangeAt = Date.now();
      } else if (now - sendAttemptAt < REPLY_WAIT_TIMEOUT_MS) {
        render("等新回复");
        return;
      } else {
        // 一直等不到新回复：关闭开关，而不是再发一条（再发一条正是重复发送的来源）
        enabled = false;
        waitingForReply = false;
        dotSend = null;
        sentBaseText = "";
        render("未等到回复，已关闭");
        return;
      }
    }

    if (Date.now() - lastSentAt < MIN_SEND_INTERVAL_MS) {
      idleSince = null;
      const cd = Math.ceil((MIN_SEND_INTERVAL_MS - (Date.now() - lastSentAt)) / 1000);
      render(`冷却${cd}s`);
      return;
    }

    if (hasUnansweredMessage(editor)) {
      idleSince = null;
      render("上一条自动消息未回复");
      return;
    }

    if (readEditorText(editor)) {
      idleSince = null;
      render("输入框有字");
      return;
    }

    if (idleSince === null) idleSince = Date.now();
    const elapsed = Date.now() - idleSince;
    const remain = Math.max(0, Math.ceil((IDLE_REQUIRED_MS - elapsed) / 1000));
    if (elapsed >= IDLE_REQUIRED_MS) {
      sendAutomaticMessage(editor);
    } else {
      render(`空闲${remain}s`);
    }
  }, 500);

  render("已关");
})();
