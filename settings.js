(() => {
  const DEFAULT_MESSAGE = "继续";
  const form = document.querySelector("form");
  const message = document.querySelector("#message");
  const save = form.querySelector("button");
  const status = form.querySelector("output");

  const read = async () => {
    try {
      const { autoMessage } = await chrome.storage.local.get("autoMessage");
      message.value = (typeof autoMessage === "string" && autoMessage.trim()) || DEFAULT_MESSAGE;
      message.disabled = false;
      save.disabled = false;
    } catch {
      status.textContent = "读取失败，请重新打开设置。";
    }
  };

  message.addEventListener("input", () => { status.textContent = ""; });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = message.value.trim() || DEFAULT_MESSAGE;
    message.disabled = true;
    save.disabled = true;
    try {
      await chrome.storage.local.set({ autoMessage: value });
      message.value = value;
      status.textContent = "已保存";
    } catch {
      status.textContent = "保存失败，请重试。";
    } finally {
      message.disabled = false;
      save.disabled = false;
    }
  });

  read();
})();
