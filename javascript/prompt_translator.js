(function () {
  const STORAGE_KEYS = {
    enabled: "prompt_translator_enabled",
    source: "prompt_translator_source",
    target: "prompt_translator_target",
    lastDetectedSource: "prompt_translator_last_detected_source",
    lastTarget: "prompt_translator_last_target",
  };

  const DEFAULT_LANGUAGES = [
    "Russian",
    "English",
    "Chinese",
    "Japanese",
    "Korean",
    "German",
    "French",
    "Spanish",
    "Italian",
    "Portuguese",
  ];
  let BASE_LANGUAGES = [...DEFAULT_LANGUAGES];
  let FROM_LANGUAGES = ["Auto Detect", ...BASE_LANGUAGES];
  let TO_LANGUAGES = [...BASE_LANGUAGES];
  const LIVE_TRANSLATE_DEBOUNCE_MS = 900;
  const VOICE_RESTART_DELAY_MS = 1400;

  const TABS = [
    {
      name: "txt2img",
      promptSelectors: ["#txt2img_prompt textarea", "textarea#txt2img_prompt"],
      negativePromptSelectors: ["#txt2img_neg_prompt textarea", "textarea#txt2img_neg_prompt"],
      generateSelectors: ["#txt2img_generate", "button#txt2img_generate"],
      rootSelectors: ["#txt2img_tab", "#tab_txt2img", "#txt2img"],
    },
    {
      name: "img2img",
      promptSelectors: ["#img2img_prompt textarea", "textarea#img2img_prompt"],
      negativePromptSelectors: ["#img2img_neg_prompt textarea", "textarea#img2img_neg_prompt"],
      generateSelectors: ["#img2img_generate", "button#img2img_generate"],
      rootSelectors: ["#img2img_tab", "#tab_img2img", "#img2img"],
    },
  ];

  const state = {
    rows: new Map(),
    liveTranslateTimers: new Map(),
    translationPendingCounts: new Map(),
    translationPromises: new Map(),
    voiceSessions: new Map(),
    isInitialized: false,
  };

  function appRoot() {
    if (typeof gradioApp === "function") {
      return gradioApp();
    }
    return document;
  }

  function formatByteSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return "0 B";
    }
    const units = ["B", "KB", "MB", "GB"];
    const unitIndex = Math.min(
      Math.floor(Math.log(bytes) / Math.log(1024)),
      units.length - 1,
    );
    return (bytes / Math.pow(1024, unitIndex)).toFixed(unitIndex >= 3 ? 2 : 0) + " " + units[unitIndex];
  }

  async function callNllbApi(path, options = {}) {
    const endpoints = [
      "/prompt-translator/nllb/" + path,
      "/sdapi/v1/prompt-translator/nllb/" + path,
    ];
    let lastError = null;
    for (const endpoint of endpoints) {
      try {
        const response = await fetch(endpoint, options);
        if (!response.ok) {
          lastError = new Error("HTTP " + response.status);
          continue;
        }
        return await response.json();
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("NLLB API is unavailable");
  }

  function nllbSettingsModelPath() {
    const setting = appRoot().querySelector("#setting_prompt_translator_nllb_model_path");
    if (!setting) {
      return "";
    }
    const input = setting.querySelector("textarea, input");
    return input ? input.value.trim() : "";
  }

  function mountNllbSettingsActions() {
    const root = appRoot();
    const modelPathSetting = root.querySelector("#setting_prompt_translator_nllb_model_path");
    if (!modelPathSetting || modelPathSetting.dataset.ptNllbActions === "1") {
      return;
    }

    modelPathSetting.dataset.ptNllbActions = "1";
    const panel = document.createElement("div");
    panel.className = "prompt-translator-nllb-actions";
    panel.style.display = "flex";
    panel.style.alignItems = "center";
    panel.style.flexWrap = "wrap";
    panel.style.gap = "8px";
    panel.style.margin = "6px 0 12px";

    const downloadButton = document.createElement("button");
    downloadButton.type = "button";
    downloadButton.textContent = "Download NLLB INT8 model (0.6 GB)";
    downloadButton.title = "Download the local NLLB INT8 translation model";

    const unloadButton = document.createElement("button");
    unloadButton.type = "button";
    unloadButton.textContent = "Unload NLLB from memory";
    unloadButton.title = "Free RAM and VRAM without deleting the NLLB model files";

    for (const button of [downloadButton, unloadButton]) {
      button.style.cursor = "pointer";
      button.style.display = "inline-flex";
      button.style.alignItems = "center";
      button.style.justifyContent = "center";
      button.style.minHeight = "var(--input-height, 32px)";
      button.style.padding = "0 12px";
      button.style.border = "1px solid var(--button-secondary-border-color, var(--border-color-primary, #4b5563))";
      button.style.borderRadius = "var(--radius-lg, 8px)";
      button.style.background = "var(--button-secondary-background-fill, var(--input-background-fill, #1f2937))";
      button.style.color = "var(--button-secondary-text-color, var(--body-text-color, #ffffff))";
      button.style.fontWeight = "600";
      button.style.textDecoration = "underline";
      button.style.textUnderlineOffset = "3px";
    }

    const status = document.createElement("span");
    status.setAttribute("role", "status");
    status.style.opacity = "0.85";
    status.style.fontSize = "0.9em";

    const hint = document.createElement("span");
    hint.textContent = "Set the provider/path, then click Apply settings to save them.";
    hint.style.opacity = "0.7";
    hint.style.fontSize = "0.85em";
    hint.style.flexBasis = "100%";

    panel.appendChild(downloadButton);
    panel.appendChild(unloadButton);
    panel.appendChild(status);
    panel.appendChild(hint);
    modelPathSetting.insertAdjacentElement("afterend", panel);

    let pollTimer = null;
    const scheduleStatusRefresh = (delay = 0) => {
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
      }
      pollTimer = window.setTimeout(refreshStatus, delay);
    };

    const renderStatus = (data) => {
      const path = data.model_path || nllbSettingsModelPath();
      const downloaded = formatByteSize(Number(data.downloaded_bytes || 0));
      const total = formatByteSize(Number(data.total_bytes || 0));
      if (data.downloading) {
        downloadButton.disabled = true;
        unloadButton.disabled = true;
        status.textContent = "Downloading NLLB: " + data.progress_percent + "% (" + downloaded + " / " + total + "). Keep Forge open.";
        scheduleStatusRefresh(1000);
        return;
      }

      downloadButton.disabled = Boolean(data.ready);
      unloadButton.disabled = !data.loaded_any;
      if (data.ready) {
        downloadButton.textContent = "NLLB INT8 model downloaded";
        status.textContent = data.loaded_any
          ? "NLLB is loaded on " + (data.execution_device === "cuda" ? "GPU" : "CPU") + ": " + (data.loaded_model_path || path)
          : "NLLB is ready to use: " + path;
      } else if (data.error) {
        downloadButton.textContent = "Retry NLLB INT8 download";
        status.textContent = "NLLB download error: " + data.error;
      } else {
        downloadButton.textContent = "Download NLLB INT8 model (0.6 GB)";
        status.textContent = "NLLB is not downloaded. It will be saved to: " + path;
      }
    };

    async function refreshStatus() {
      try {
        const path = nllbSettingsModelPath();
        const suffix = "status" + (path ? "?model_path=" + encodeURIComponent(path) : "");
        renderStatus(await callNllbApi(suffix));
      } catch (error) {
        status.textContent = "Unable to read NLLB status: " + error.message;
      }
    }

    downloadButton.addEventListener("click", async () => {
      downloadButton.disabled = true;
      status.textContent = "Starting NLLB download…";
      try {
        const result = await callNllbApi("download", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model_path: nllbSettingsModelPath() }),
        });
        if (!result.ok) {
          throw new Error(result.error || "Unable to start NLLB download");
        }
        renderStatus(result);
      } catch (error) {
        downloadButton.disabled = false;
        status.textContent = "Unable to start NLLB download: " + error.message;
      }
    });

    unloadButton.addEventListener("click", async () => {
      unloadButton.disabled = true;
      status.textContent = "Unloading NLLB from memory…";
      try {
        renderStatus(await callNllbApi("unload", { method: "POST" }));
      } catch (error) {
        status.textContent = "Unable to unload NLLB: " + error.message;
      }
    });

    refreshStatus();
  }

  function resolveTabName(tabOrName) {
    if (!tabOrName) {
      return "";
    }
    if (typeof tabOrName === "string") {
      return tabOrName;
    }
    if (typeof tabOrName === "object" && typeof tabOrName.name === "string") {
      return tabOrName.name;
    }
    return "";
  }

  function tabStorageKey(baseKey, tabOrName) {
    const tabName = resolveTabName(tabOrName);
    return tabName ? baseKey + "_" + tabName : baseKey;
  }

  function getStorageValueWithLegacy(tabOrName, baseKey, fallback = "") {
    const scopedKey = tabStorageKey(baseKey, tabOrName);
    const scopedValue = localStorage.getItem(scopedKey);
    if (scopedValue !== null) {
      return scopedValue;
    }
    const legacyValue = localStorage.getItem(baseKey);
    if (legacyValue !== null) {
      return legacyValue;
    }
    return fallback;
  }

  function getStoredEnabled(tabOrName) {
    return getStorageValueWithLegacy(tabOrName, STORAGE_KEYS.enabled, "0") === "1";
  }

  function setStoredEnabled(tabOrName, enabled) {
    localStorage.setItem(tabStorageKey(STORAGE_KEYS.enabled, tabOrName), enabled ? "1" : "0");
  }

  function getStoredSource(tabOrName) {
    const value = getStorageValueWithLegacy(tabOrName, STORAGE_KEYS.source, "Auto Detect");
    return FROM_LANGUAGES.includes(value) ? value : "Auto Detect";
  }

  function normalizeEnabledLanguages(value) {
    if (!Array.isArray(value)) {
      return [];
    }
    return [...new Set(value.filter((language) => typeof language === "string" && language))];
  }

  function readTranslatorSettingsFromOptions(options) {
    if (!options || typeof options !== "object") {
      return {};
    }
    const optionData =
      options.data && typeof options.data === "object" ? options.data : options;
    const defaultSourceLanguage = optionData.prompt_translator_default_source_language;
    const enabledLanguages = normalizeEnabledLanguages(
      optionData.prompt_translator_enabled_languages,
    );
    return {
      defaultSourceLanguage:
        typeof defaultSourceLanguage === "string" ? defaultSourceLanguage : "",
      enabledLanguages,
    };
  }

  function getTranslatorSettingsFromPageOptions() {
    const candidates = [];
    if (typeof window !== "undefined" && window.opts && typeof window.opts === "object") {
      candidates.push(window.opts);
    }
    if (typeof opts !== "undefined" && opts && typeof opts === "object") {
      candidates.push(opts);
    }
    for (const candidate of candidates) {
      const settings = readTranslatorSettingsFromOptions(candidate);
      if (settings.defaultSourceLanguage || settings.enabledLanguages.length) {
        return settings;
      }
    }
    return {};
  }

  async function fetchTranslatorSettings() {
    const endpoints = [
      "/prompt-translator/settings",
      "/sdapi/v1/prompt-translator/settings",
    ];
    for (const endpoint of endpoints) {
      try {
        const response = await fetch(endpoint, { method: "GET" });
        if (!response.ok) {
          continue;
        }
        const data = await response.json();
        const defaultSourceLanguage =
          data.default_source_language || data.prompt_translator_default_source_language || "";
        const enabledLanguages = normalizeEnabledLanguages(
          data.enabled_languages || data.prompt_translator_enabled_languages,
        );
        if (defaultSourceLanguage || enabledLanguages.length) {
          return {
            provider: typeof data.provider === "string" ? data.provider : "",
            defaultSourceLanguage,
            enabledLanguages,
          };
        }
      } catch (error) {
        // Try the next endpoint; Forge builds expose extension routes differently.
      }
    }
    return {};
  }

  async function getTranslatorSettings() {
    const pageSettings = getTranslatorSettingsFromPageOptions();
    const fetchedSettings = await fetchTranslatorSettings();
    return {
      defaultSourceLanguage:
        pageSettings.defaultSourceLanguage ||
        fetchedSettings.defaultSourceLanguage ||
        "Auto Detect",
      enabledLanguages:
        fetchedSettings.enabledLanguages && fetchedSettings.enabledLanguages.length
          ? fetchedSettings.enabledLanguages
          : pageSettings.enabledLanguages && pageSettings.enabledLanguages.length
            ? pageSettings.enabledLanguages
            : [...DEFAULT_LANGUAGES],
    };
  }

  function configureInterfaceLanguages(enabledLanguages, defaultSourceLanguage) {
    BASE_LANGUAGES = normalizeEnabledLanguages(enabledLanguages);
    if (!BASE_LANGUAGES.length) {
      BASE_LANGUAGES = [...DEFAULT_LANGUAGES];
    }

    const sourceLanguages = [...BASE_LANGUAGES];
    if (
      defaultSourceLanguage &&
      defaultSourceLanguage !== "Auto Detect" &&
      !sourceLanguages.includes(defaultSourceLanguage)
    ) {
      sourceLanguages.unshift(defaultSourceLanguage);
    }

    FROM_LANGUAGES = ["Auto Detect", ...sourceLanguages];
    TO_LANGUAGES = [...BASE_LANGUAGES];
  }

  function setStoredSource(tabOrName, value) {
    localStorage.setItem(tabStorageKey(STORAGE_KEYS.source, tabOrName), value);
  }

  function getStoredTarget(tabOrName) {
    const fallback = TO_LANGUAGES.includes("English") ? "English" : TO_LANGUAGES[0];
    const value = getStorageValueWithLegacy(tabOrName, STORAGE_KEYS.target, fallback);
    return TO_LANGUAGES.includes(value) ? value : fallback;
  }

  function setStoredTarget(tabOrName, value) {
    localStorage.setItem(tabStorageKey(STORAGE_KEYS.target, tabOrName), value);
  }

  function getLastDetectedSource(tabOrName) {
    const value = getStorageValueWithLegacy(tabOrName, STORAGE_KEYS.lastDetectedSource, "");
    return TO_LANGUAGES.includes(value) ? value : "";
  }

  function setLastDetectedSource(tabOrName, value) {
    if (TO_LANGUAGES.includes(value)) {
      localStorage.setItem(tabStorageKey(STORAGE_KEYS.lastDetectedSource, tabOrName), value);
    }
  }

  function setLastTarget(tabOrName, value) {
    if (TO_LANGUAGES.includes(value)) {
      localStorage.setItem(tabStorageKey(STORAGE_KEYS.lastTarget, tabOrName), value);
    }
  }

  function guessLanguageFromText(text) {
    if (!text || !text.trim()) {
      return "";
    }

    if (/[\u3040-\u30ff]/.test(text)) {
      return "Japanese";
    }
    if (/[\uac00-\ud7af]/.test(text)) {
      return "Korean";
    }
    if (/[\u4e00-\u9fff]/.test(text)) {
      return "Chinese";
    }
    if (/[\u0400-\u04ff]/.test(text)) {
      return "Russian";
    }
    return "";
  }

  function findFirst(selectors) {
    const root = appRoot();
    for (const selector of selectors) {
      const found = root.querySelector(selector);
      if (found) {
        return found;
      }
    }
    return null;
  }

  function isVisible(element) {
    if (!element) {
      return false;
    }
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    return element.offsetParent !== null || style.position === "fixed";
  }

  function createLanguageSelect(value, options) {
    const select = document.createElement("select");
    const templateSelect = appRoot().querySelector("select");
    if (templateSelect) {
      select.className = templateSelect.className;
    }
    select.style.minWidth = "100px";
    select.style.width = "100px";
    select.style.maxWidth = "100px";
    select.style.height = "var(--input-height)";
    select.style.background = "var(--input-background-fill)";
    select.style.color = "var(--body-text-color)";
    select.style.borderColor = "var(--input-border-color)";
    select.style.borderStyle = "solid";
    select.style.borderWidth = "1px";
    select.style.borderRadius = "var(--radius-lg, 10px)";
    select.style.padding = "0 12px";
    select.style.boxSizing = "border-box";
    select.style.fontSize = "0.95em";
    for (const language of options) {
      const option = document.createElement("option");
      option.value = language;
      option.textContent = language;
      option.selected = language === value;
      select.appendChild(option);
    }
    return select;
  }

  function createPromptIconButton(label, title) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.title = title;
    button.style.minWidth = "30px";
    button.style.width = "30px";
    button.style.maxWidth = "30px";
    button.style.height = "var(--input-height)";
    button.style.minHeight = "var(--input-height)";
    button.style.boxSizing = "border-box";
    button.style.display = "inline-flex";
    button.style.alignItems = "center";
    button.style.justifyContent = "center";
    button.style.padding = "0";
    button.style.border = "1px solid var(--button-secondary-border-color, var(--border-color-primary))";
    button.style.borderRadius = "var(--radius-lg, 10px)";
    button.style.background = "var(--button-secondary-background-fill, var(--input-background-fill))";
    button.style.color = "var(--button-secondary-text-color, var(--body-text-color))";
    button.style.cursor = "pointer";
    button.style.textDecoration = "none";
    button.style.lineHeight = "1";
    button.style.fontSize = "1em";
    return button;
  }

  function syncIconButtonHeight(referenceControls, iconButtons) {
    const heights = referenceControls
      .map((control) => (control ? control.getBoundingClientRect().height : 0))
      .filter((height) => height > 0);
    if (!heights.length) {
      return false;
    }

    const height = Math.max(...heights);
    for (const button of iconButtons) {
      button.style.height = height + "px";
      button.style.minHeight = height + "px";
    }
    return true;
  }

  function syncRowIconButtonHeight(rowState) {
    if (!rowState || !rowState.row || !rowState.row.isConnected || !isVisible(rowState.row)) {
      return false;
    }
    return syncIconButtonHeight(
      [rowState.fromSelect, rowState.toSelect, rowState.translateButton],
      rowState.iconButtons || [],
    );
  }

  function syncAllIconButtonHeights() {
    for (const rowState of state.rows.values()) {
      syncRowIconButtonHeight(rowState);
    }
  }

  function scheduleRowIconButtonHeightSync(rowState) {
    const sync = () => syncRowIconButtonHeight(rowState);
    requestAnimationFrame(sync);
    window.setTimeout(sync, 60);
    window.setTimeout(sync, 250);
  }

  function broadcastSettings(preferredTab) {
    for (const [tabName, row] of state.rows.entries()) {
      if (preferredTab && tabName !== resolveTabName(preferredTab)) {
        continue;
      }
      row.checkbox.checked = getStoredEnabled(tabName);
      row.fromSelect.value = getStoredSource(tabName);
      row.toSelect.value = getStoredTarget(tabName);
    }
  }

  async function translateTabIfEnabled(tab) {
    if (!getStoredEnabled(tab)) {
      return;
    }
    const targetTab = tab || detectActiveTab();
    await translateTabPrompt(targetTab, {
      silent: true,
      suppressInputEvent: true,
      useRememberedSource: true,
    });
  }

  async function swapLanguages(preferredTab) {
    const targetTab = preferredTab || detectActiveTab();
    const source = getStoredSource(targetTab);
    const target = getStoredTarget(targetTab);
    if (source === "Auto Detect") {
      const detected = getLastDetectedSource(targetTab) || "Russian";
      setStoredSource(targetTab, target);
      setStoredTarget(targetTab, detected);
    } else {
      setStoredSource(targetTab, target);
      setStoredTarget(targetTab, source);
    }
    broadcastSettings(targetTab);

    await translateTabIfEnabled(targetTab);
  }

  function applyPromptValue(textarea, value, options = {}) {
    if (textarea.value === value) {
      return;
    }
    if (options.suppressInputEvent === true) {
      textarea.dataset.ptSuppressInputOnce = "1";
    }
    textarea.value = value;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function pasteClipboardIntoPrompt(tab, replace = false) {
    const promptArea = findFirst(tab.promptSelectors);
    if (!promptArea) {
      console.warn("[prompt-translator] prompt area not found for", tab.name);
      return false;
    }
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
      console.warn("[prompt-translator] clipboard read is not available in this browser");
      return false;
    }

    const clipboardText = await navigator.clipboard.readText();
    if (replace && !clipboardText) {
      return false;
    }
    const currentText = promptArea.value || "";
    const start =
      typeof promptArea.selectionStart === "number" ? promptArea.selectionStart : currentText.length;
    const end =
      typeof promptArea.selectionEnd === "number" ? promptArea.selectionEnd : currentText.length;
    const nextText = replace
      ? clipboardText
      : currentText.slice(0, start) + clipboardText + currentText.slice(end);
    const nextCursor = replace ? clipboardText.length : start + clipboardText.length;

    applyPromptValue(promptArea, nextText);
    promptArea.focus();
    if (typeof promptArea.setSelectionRange === "function") {
      promptArea.setSelectionRange(nextCursor, nextCursor);
    }
    return true;
  }

  async function copyPromptToClipboard(tab) {
    const promptArea = findFirst(tab.promptSelectors);
    if (!promptArea) {
      console.warn("[prompt-translator] prompt area not found for", tab.name);
      return false;
    }
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      console.warn("[prompt-translator] clipboard write is not available in this browser");
      return false;
    }

    await navigator.clipboard.writeText(promptArea.value || "");
    return true;
  }

  function clearPrompt(tab) {
    const promptArea = findFirst(tab.promptSelectors);
    if (!promptArea) {
      console.warn("[prompt-translator] prompt area not found for", tab.name);
      return false;
    }
    applyPromptValue(promptArea, "");
    promptArea.focus();
    return true;
  }

  function preserveBoundaryWhitespace(originalText, translatedText) {
    const source = typeof originalText === "string" ? originalText : "";
    const translated = typeof translatedText === "string" ? translatedText : "";

    const leading = (source.match(/^\s+/) || [""])[0];
    const trailing = (source.match(/\s+$/) || [""])[0];

    return leading + translated.trim() + trailing;
  }

  async function callTranslateApi(text, source, target) {
    const payload = { text, source, target };
    const endpoints = [
      "/prompt-translator/translate",
      "/sdapi/v1/prompt-translator/translate",
    ];

    let lastError = null;
    for (const endpoint of endpoints) {
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        if (!response.ok) {
          lastError = new Error("HTTP " + response.status);
          continue;
        }

        return await response.json();
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError || new Error("translate API is unavailable");
  }

  function setTranslationButtonState(tab, busy, errorMessage = "") {
    const tabName = resolveTabName(tab);
    const previousCount = state.translationPendingCounts.get(tabName) || 0;
    const pendingCount = busy ? previousCount + 1 : Math.max(0, previousCount - 1);
    if (pendingCount) {
      state.translationPendingCounts.set(tabName, pendingCount);
    } else {
      state.translationPendingCounts.delete(tabName);
    }

    const rowState = state.rows.get(tabName);
    const button = rowState && rowState.translateButton;
    if (!button) {
      return;
    }

    if (!button.dataset.ptDefaultLabel) {
      button.dataset.ptDefaultLabel = button.textContent || "Translate";
    }
    const isBusy = pendingCount > 0;
    button.disabled = isBusy;
    button.setAttribute("aria-busy", isBusy ? "true" : "false");
    button.textContent = isBusy
      ? "Translating…"
      : errorMessage
        ? "Retry"
        : button.dataset.ptDefaultLabel;
    button.title = isBusy ? "" : errorMessage || "Translate prompt (or selected text)";
  }

  function getSelectionRange(textarea) {
    if (!textarea || document.activeElement !== textarea) {
      return null;
    }
    const start = typeof textarea.selectionStart === "number" ? textarea.selectionStart : 0;
    const end = typeof textarea.selectionEnd === "number" ? textarea.selectionEnd : 0;
    if (end <= start) {
      return null;
    }
    const fullText = textarea.value || "";
    const selectedText = fullText.slice(start, end);
    if (!selectedText.trim()) {
      return null;
    }
    return { start, end, text: selectedText };
  }

  function resolveTranslationTarget(tab, options = {}) {
    const promptArea = findFirst(tab.promptSelectors);
    const allowSelection = Boolean(options && options.preferSelection === true);
    if (!allowSelection) {
      return { textarea: promptArea, selection: null };
    }

    const negativeArea = findFirst(tab.negativePromptSelectors || []);
    if (negativeArea && document.activeElement === negativeArea) {
      const negativeSelection = getSelectionRange(negativeArea);
      if (negativeSelection) {
        return { textarea: negativeArea, selection: negativeSelection };
      }
    }

    const promptSelection = getSelectionRange(promptArea);
    if (promptSelection) {
      return { textarea: promptArea, selection: promptSelection };
    }

    return { textarea: promptArea, selection: null };
  }

  async function translateTabPrompt(tab, options = {}) {
    const targetInfo = resolveTranslationTarget(tab, options);
    const targetArea = targetInfo.textarea;
    const selection = targetInfo.selection;
    if (!targetArea) {
      if (!options.silent) {
        console.warn("[prompt-translator] prompt area not found for", tab.name);
      }
      return false;
    }

    const source = getStoredSource(tab);
    const target = getStoredTarget(tab);
    const fullTextBefore = targetArea.value || "";
    const currentText = selection ? selection.text : fullTextBefore;
    const rememberedDetectedSource = getLastDetectedSource(tab);
    const useRememberedSource =
      source === "Auto Detect" &&
      options &&
      options.useRememberedSource === true &&
      rememberedDetectedSource &&
      rememberedDetectedSource !== target;
    const effectiveSource = useRememberedSource ? rememberedDetectedSource : source;

    if (!currentText.trim() || (effectiveSource !== "Auto Detect" && effectiveSource === target)) {
      return true;
    }
    if (effectiveSource === "Auto Detect") {
      const guessedSource = guessLanguageFromText(currentText);
      if (guessedSource && guessedSource === target) {
        return true;
      }
    }
    const requestKey = [
      tab.name,
      selection ? "selection" : "full",
      effectiveSource,
      target,
      currentText,
    ].join("\u0000");
    let requestPromise = state.translationPromises.get(requestKey);
    const ownsRequest = !requestPromise;
    let requestError = "";
    if (!requestPromise) {
      requestPromise = callTranslateApi(currentText, effectiveSource, target);
      state.translationPromises.set(requestKey, requestPromise);
      setTranslationButtonState(tab, true);
    }

    try {
      const result = await requestPromise;
      if (!result || result.ok === false) {
        throw new Error((result && result.error) || "translation backend returned no result");
      }
      setLastTarget(tab, target);
      let detectedSource = "";
      if (result && typeof result.detected_source === "string" && result.detected_source) {
        detectedSource = result.detected_source;
      } else if (source === "Auto Detect") {
        detectedSource = guessLanguageFromText(currentText);
      }
      if (!detectedSource && useRememberedSource) {
        detectedSource = rememberedDetectedSource;
      }
      if (
        source === "Auto Detect" &&
        useRememberedSource &&
        rememberedDetectedSource &&
        rememberedDetectedSource !== target &&
        detectedSource === target
      ) {
        // Do not overwrite remembered source language with target language in live mixed-text flow.
        detectedSource = rememberedDetectedSource;
      }
      if (detectedSource) {
        setLastDetectedSource(tab, detectedSource);
      }
      if ((targetArea.value || "") !== fullTextBefore) {
        // User kept typing while request was in flight; drop stale result.
        return true;
      }
      if (result && typeof result.translated_text === "string") {
        const normalizedTranslatedText = preserveBoundaryWhitespace(
          currentText,
          result.translated_text,
        );
        if (selection) {
          const nextText =
            fullTextBefore.slice(0, selection.start) +
            normalizedTranslatedText +
            fullTextBefore.slice(selection.end);
          applyPromptValue(targetArea, nextText, {
            suppressInputEvent: true,
          });
          targetArea.focus();
          if (typeof targetArea.setSelectionRange === "function") {
            targetArea.setSelectionRange(
              selection.start,
              selection.start + normalizedTranslatedText.length,
            );
          }
        } else {
          applyPromptValue(targetArea, normalizedTranslatedText, {
            suppressInputEvent: options && options.suppressInputEvent === true,
          });
        }
      }

      return true;
    } catch (error) {
      requestError = error instanceof Error ? error.message : String(error);
      console.warn("[prompt-translator] translation failed:", error);
      return false;
    } finally {
      if (ownsRequest && state.translationPromises.get(requestKey) === requestPromise) {
        state.translationPromises.delete(requestKey);
        setTranslationButtonState(tab, false, requestError);
      }
    }
  }

  function detectActiveTab() {
    const focused = document.activeElement;

    for (const tab of TABS) {
      const promptArea = findFirst(tab.promptSelectors);
      const negativeArea = findFirst(tab.negativePromptSelectors || []);
      if ((promptArea && promptArea === focused) || (negativeArea && negativeArea === focused)) {
        return tab;
      }
    }

    for (const tab of TABS) {
      const root = findFirst(tab.rootSelectors);
      if (isVisible(root)) {
        return tab;
      }
    }

    return TABS[0];
  }

  function scheduleLiveTranslate(tab) {
    const promptArea = findFirst(tab.promptSelectors);
    if (!promptArea) {
      return;
    }

    if (promptArea.dataset.ptSuppressInputOnce === "1") {
      promptArea.dataset.ptSuppressInputOnce = "0";
      return;
    }

    if (!getStoredEnabled(tab)) {
      return;
    }

    const previousTimer = state.liveTranslateTimers.get(tab.name);
    if (previousTimer) {
      clearTimeout(previousTimer);
    }

    const timer = window.setTimeout(async () => {
      await translateTabPrompt(tab, {
        silent: true,
        suppressInputEvent: true,
        liveMode: true,
        useRememberedSource: true,
      });
      state.liveTranslateTimers.delete(tab.name);
    }, LIVE_TRANSLATE_DEBOUNCE_MS);

    state.liveTranslateTimers.set(tab.name, timer);
  }

  function hookPromptInput(tab) {
    const promptArea = findFirst(tab.promptSelectors);
    if (!promptArea) {
      return;
    }

    if (promptArea.dataset.ptInputHooked !== "1") {
      promptArea.dataset.ptInputHooked = "1";
      promptArea.addEventListener("input", () => {
        scheduleLiveTranslate(tab);
      });
    }

    for (const area of [promptArea, findFirst(tab.negativePromptSelectors || [])]) {
      if (!area || area.dataset.ptSelectionBlurHooked === "1") {
        continue;
      }
      area.dataset.ptSelectionBlurHooked = "1";
      area.addEventListener("blur", () => {
        if (area.selectionEnd > area.selectionStart) {
          area.setSelectionRange(area.selectionEnd, area.selectionEnd);
        }
      });
    }
  }

  function getSpeechRecognitionCtor() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function stopVoiceInput(tabName) {
    const session = state.voiceSessions.get(tabName);
    if (!session) {
      return;
    }
    session.keepListening = false;
    session.manualStop = true;
    if (session.restartTimer) {
      clearTimeout(session.restartTimer);
      session.restartTimer = null;
    }
    if (!session.recognition) {
      finalizeVoiceSession(tabName, session);
      return;
    }
    try {
      session.recognition.stop();
    } catch (error) {
      // Ignore stop() errors from stale recognizers.
    }
  }

  function speechLocaleForLanguage(languageName) {
    const normalized = (languageName || "").toLowerCase();
    if (normalized === "russian") return "ru-RU";
    if (normalized === "english") return "en-US";
    if (normalized === "chinese") return "zh-CN";
    if (normalized === "japanese") return "ja-JP";
    if (normalized === "korean") return "ko-KR";
    if (normalized === "german") return "de-DE";
    if (normalized === "french") return "fr-FR";
    if (normalized === "spanish") return "es-ES";
    if (normalized === "italian") return "it-IT";
    if (normalized === "portuguese") return "pt-PT";
    return (navigator && navigator.language) || "en-US";
  }

  function updateVoicePreview(session, interimTranscript) {
    const spokenText = (session.finalTranscript + (interimTranscript || "")).trim();
    session.latestPreview = spokenText
      ? session.baseText + session.baseSuffix + spokenText
      : session.baseText;
    session.promptArea.value = session.latestPreview;
  }

  function appendVoiceChunk(currentText, chunk) {
    const normalizedChunk = typeof chunk === "string" ? chunk.trim() : "";
    if (!normalizedChunk) {
      return currentText || "";
    }
    const base = currentText || "";
    if (!base) {
      return normalizedChunk;
    }
    if (/\s$/.test(base)) {
      return base + normalizedChunk;
    }
    return base + " " + normalizedChunk;
  }

  function finalizeVoiceSession(tabName, session) {
    if (session.restartTimer) {
      clearTimeout(session.restartTimer);
      session.restartTimer = null;
    }
    state.voiceSessions.delete(tabName);
    session.micButton.textContent = session.defaultLabel;
    session.micButton.title = "Voice input";
    if (session.latestPreview !== session.baseText) {
      applyPromptValue(session.promptArea, session.latestPreview);
    }
  }

  function attachRecognitionHandlers(tab, session, recognition) {
    recognition.onresult = (event) => {
      let interimTranscript = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const chunk = result && result[0] && result[0].transcript ? result[0].transcript : "";
        if (!chunk) {
          continue;
        }
        if (result.isFinal) {
          session.finalTranscript = appendVoiceChunk(session.finalTranscript, chunk);
        } else {
          interimTranscript = appendVoiceChunk(interimTranscript, chunk);
        }
      }
      updateVoicePreview(session, interimTranscript);
    };

    recognition.onerror = (event) => {
      if (event && event.error && event.error !== "no-speech" && event.error !== "aborted") {
        console.warn("[prompt-translator] voice input error:", event.error);
      }
    };

    recognition.onend = () => {
      session.recognition = null;
      if (!session.keepListening) {
        finalizeVoiceSession(tab.name, session);
        return;
      }
      session.restartTimer = window.setTimeout(() => {
        if (!session.keepListening || state.voiceSessions.get(tab.name) !== session) {
          return;
        }
        const SpeechRecognitionCtor = getSpeechRecognitionCtor();
        if (!SpeechRecognitionCtor) {
          finalizeVoiceSession(tab.name, session);
          return;
        }
        const nextRecognition = new SpeechRecognitionCtor();
        nextRecognition.lang = speechLocaleForLanguage(getStoredSource(tab));
        nextRecognition.interimResults = true;
        nextRecognition.continuous = false;
        nextRecognition.maxAlternatives = 1;
        session.recognition = nextRecognition;
        session.restartTimer = null;
        attachRecognitionHandlers(tab, session, nextRecognition);
        try {
          nextRecognition.start();
        } catch (error) {
          console.warn("[prompt-translator] voice input restart failed:", error);
          finalizeVoiceSession(tab.name, session);
        }
      }, VOICE_RESTART_DELAY_MS);
    };
  }

  function startVoiceInput(tab, micButton) {
    const SpeechRecognitionCtor = getSpeechRecognitionCtor();
    if (!SpeechRecognitionCtor) {
      console.warn("[prompt-translator] SpeechRecognition is not supported in this browser");
      return;
    }

    const existingSession = state.voiceSessions.get(tab.name);
    if (existingSession) {
      stopVoiceInput(tab.name);
      return;
    }

    const promptArea = findFirst(tab.promptSelectors);
    if (!promptArea) {
      console.warn("[prompt-translator] prompt area not found for voice input:", tab.name);
      return;
    }

    const recognition = new SpeechRecognitionCtor();
    recognition.lang = speechLocaleForLanguage(getStoredSource(tab));
    recognition.interimResults = true;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;

    const defaultLabel = micButton.dataset.ptDefaultLabel || "🎤";
    micButton.textContent = "■";
    micButton.title = "Stop voice input";

    const baseText = promptArea.value || "";
    const session = {
      recognition,
      keepListening: true,
      manualStop: false,
      restartTimer: null,
      baseText,
      baseSuffix: baseText && !/\s$/.test(baseText) ? " " : "",
      finalTranscript: "",
      latestPreview: baseText,
      promptArea,
      micButton,
      defaultLabel,
    };

    state.voiceSessions.set(tab.name, session);
    attachRecognitionHandlers(tab, session, recognition);
    recognition.start();
  }

  function mountTranslatorRow(tab) {
    if (state.rows.has(tab.name)) {
      const current = state.rows.get(tab.name);
      if (current && current.row && current.row.isConnected) {
        return;
      }
      state.rows.delete(tab.name);
    }

    const promptArea = findFirst(tab.promptSelectors);
    if (!promptArea) {
      return;
    }

    const promptHost = promptArea.closest(".gradio-textbox") || promptArea.parentElement;
    const negativeArea = findFirst(tab.negativePromptSelectors || []);
    const negativeHost = negativeArea
      ? negativeArea.closest(".gradio-textbox") || negativeArea.parentElement
      : null;

    if (!promptHost && !negativeHost) {
      return;
    }

    const row = document.createElement("div");
    row.className = "prompt-translator-row";
    row.dataset.tab = tab.name;
    row.style.display = "flex";
    row.style.alignItems = "center";
    row.style.gap = "8px";
    row.style.flexWrap = "wrap";
    row.style.width = "100%";
    row.style.flex = "0 0 100%";
    row.style.boxSizing = "border-box";
    row.style.margin = "2px 0 8px";

    const label = document.createElement("label");
    label.className = "pt-checkbox-wrap";
    label.style.display = "inline-flex";
    label.style.alignItems = "center";
    label.style.gap = "6px";
    label.style.userSelect = "none";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = getStoredEnabled(tab);

    const checkboxText = document.createElement("span");
    checkboxText.textContent = "Auto";

    label.appendChild(checkbox);
    label.appendChild(checkboxText);

    const copyButton = createPromptIconButton("⧉", "Copy");
    const pasteButton = createPromptIconButton("↓", "Paste");
    const replaceButton = createPromptIconButton("↑↓", "Replace prompt from clipboard");
    const clearButton = createPromptIconButton("×", "Clear");

    const fromLabel = document.createElement("span");
    fromLabel.textContent = "From";

    const fromSelect = createLanguageSelect(getStoredSource(tab), FROM_LANGUAGES);

    const swapButton = createPromptIconButton("↔", "Swap");

    const toLabel = document.createElement("span");
    toLabel.textContent = "To";

    const toSelect = createLanguageSelect(getStoredTarget(tab), TO_LANGUAGES);

    const translateButton = document.createElement("button");
    translateButton.type = "button";
    translateButton.textContent = "Translate";
    translateButton.title = "Translate prompt (or selected text)";
    const templatePrimaryButton = findFirst(tab.generateSelectors);
    if (templatePrimaryButton) {
      translateButton.className = templatePrimaryButton.className;
    }
    translateButton.style.height = "var(--input-height)";
    translateButton.style.minHeight = "var(--input-height)";
    translateButton.style.padding = "0 12px";
    translateButton.style.boxSizing = "border-box";
    translateButton.style.display = "inline-flex";
    translateButton.style.alignItems = "center";
    translateButton.style.justifyContent = "center";
    translateButton.style.borderRadius = "var(--radius-lg, 10px)";
    translateButton.style.cursor = "pointer";
    translateButton.style.fontSize = "0.95em";
    translateButton.style.whiteSpace = "nowrap";

    const micButton = document.createElement("button");
    micButton.type = "button";
    micButton.textContent = "🎤";
    micButton.dataset.ptDefaultLabel = "🎤";
    micButton.title = "Voice input";
    const templateSecondaryButton = swapButton;
    if (templateSecondaryButton) {
      micButton.className = templateSecondaryButton.className;
    }
    micButton.style.minWidth = "36px";
    micButton.style.width = "36px";
    micButton.style.height = "var(--input-height)";
    micButton.style.display = "inline-flex";
    micButton.style.alignItems = "center";
    micButton.style.justifyContent = "center";
    micButton.style.padding = "0";
    micButton.style.borderRadius = "var(--radius-lg, 10px)";
    micButton.style.cursor = "pointer";
    micButton.style.lineHeight = "1";
    if (!getSpeechRecognitionCtor()) {
      micButton.disabled = true;
      micButton.title = "Voice input is not supported in this browser";
      micButton.style.opacity = "0.6";
      micButton.style.cursor = "not-allowed";
    }

    const hint = document.createElement("span");
    hint.textContent = "Alt+Q: translate | Alt+W: swap";
    hint.style.opacity = "0.8";
    hint.style.whiteSpace = "nowrap";
    hint.style.fontSize = "0.9em";

    row.appendChild(label);
    row.appendChild(copyButton);
    row.appendChild(pasteButton);
    row.appendChild(replaceButton);
    row.appendChild(clearButton);
    row.appendChild(fromLabel);
    row.appendChild(fromSelect);
    row.appendChild(swapButton);
    row.appendChild(toLabel);
    row.appendChild(toSelect);
    row.appendChild(translateButton);
    row.appendChild(micButton);
    row.appendChild(hint);

    if (promptHost && promptHost.parentElement) {
      promptHost.insertAdjacentElement("beforebegin", row);
    } else if (negativeHost && negativeHost.parentElement) {
      negativeHost.insertAdjacentElement("beforebegin", row);
    }

    checkbox.addEventListener("change", async () => {
      setStoredEnabled(tab, checkbox.checked);
      broadcastSettings(tab);

      if (checkbox.checked) {
        await translateTabPrompt(tab, {
          silent: true,
          suppressInputEvent: true,
          useRememberedSource: true,
        });
      }
    });

    fromSelect.addEventListener("change", async () => {
      setStoredSource(tab, fromSelect.value);
      broadcastSettings(tab);
      await translateTabIfEnabled(tab);
    });

    toSelect.addEventListener("change", async () => {
      setStoredTarget(tab, toSelect.value);
      broadcastSettings(tab);
      await translateTabIfEnabled(tab);
    });

    swapButton.addEventListener("click", () => swapLanguages(tab));
    copyButton.addEventListener("click", async () => {
      try {
        await copyPromptToClipboard(tab);
      } catch (error) {
        console.warn("[prompt-translator] failed to copy prompt text", error);
      }
    });
    pasteButton.addEventListener("click", async () => {
      try {
        await pasteClipboardIntoPrompt(tab);
      } catch (error) {
        console.warn("[prompt-translator] failed to paste clipboard text", error);
      }
    });
    replaceButton.addEventListener("click", async () => {
      try {
        await pasteClipboardIntoPrompt(tab, true);
      } catch (error) {
        console.warn("[prompt-translator] failed to replace prompt from clipboard", error);
      }
    });
    clearButton.addEventListener("click", () => clearPrompt(tab));
    translateButton.addEventListener("mousedown", (event) => {
      // Keep textarea focus and text selection intact before the click handler runs.
      event.preventDefault();
    });
    translateButton.addEventListener("click", async () => {
      await translateTabPrompt(tab, { silent: false, preferSelection: true });
    });
    micButton.addEventListener("click", () => {
      startVoiceInput(tab, micButton);
    });

    state.rows.set(tab.name, {
      row,
      checkbox,
      fromSelect,
      toSelect,
      translateButton,
      iconButtons: [copyButton, pasteButton, replaceButton, clearButton, swapButton],
    });
    scheduleRowIconButtonHeightSync(state.rows.get(tab.name));
  }

  function hookGenerateButton(tab) {
    const button = findFirst(tab.generateSelectors);
    if (!button || button.dataset.ptHooked === "1") {
      return;
    }

    button.dataset.ptHooked = "1";

    button.addEventListener(
      "click",
      async (event) => {
        if (button.dataset.ptBypass === "1") {
          button.dataset.ptBypass = "0";
          return;
        }

        if (!getStoredEnabled(tab)) {
          return;
        }

        event.preventDefault();
        event.stopImmediatePropagation();

        await translateTabPrompt(tab, { silent: false });

        button.dataset.ptBypass = "1";
        button.click();
      },
      true,
    );
  }

  function initializeUi() {
    mountNllbSettingsActions();
    for (const tab of TABS) {
      mountTranslatorRow(tab);
      hookGenerateButton(tab);
      hookPromptInput(tab);
    }

    broadcastSettings();
    requestAnimationFrame(syncAllIconButtonHeights);
  }

  function hookHotkey() {
    if (window.__promptTranslatorHotkeyHooked) {
      return;
    }

    window.__promptTranslatorHotkeyHooked = true;

    document.addEventListener("keydown", async (event) => {
      if (!event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) {
        return;
      }

      const key = (event.key || "").toLowerCase();
      const isTranslateHotkey = event.code === "KeyQ" || key === "q";
      const isSwapHotkey = event.code === "KeyW" || key === "w";

      if (!isTranslateHotkey && !isSwapHotkey) {
        return;
      }

      event.preventDefault();

      if (isSwapHotkey) {
        swapLanguages();
        return;
      }

      const activeTab = detectActiveTab();
      await translateTabPrompt(activeTab, { silent: false, preferSelection: true });
    });
  }

  async function boot() {
    // Keep extension active in UI, and reset controls to defaults on each UI load.
    const translatorSettings = await getTranslatorSettings();
    configureInterfaceLanguages(
      translatorSettings.enabledLanguages,
      translatorSettings.defaultSourceLanguage,
    );
    const defaultSourceLanguage = FROM_LANGUAGES.includes(
      translatorSettings.defaultSourceLanguage,
    )
      ? translatorSettings.defaultSourceLanguage
      : "Auto Detect";
    const defaultTargetLanguage = TO_LANGUAGES.includes("English")
      ? "English"
      : TO_LANGUAGES[0];
    for (const tab of TABS) {
      setStoredEnabled(tab, false);
      setStoredSource(tab, defaultSourceLanguage);
      setStoredTarget(tab, defaultTargetLanguage);
      localStorage.removeItem(tabStorageKey(STORAGE_KEYS.lastDetectedSource, tab));
      if (!localStorage.getItem(tabStorageKey(STORAGE_KEYS.lastTarget, tab))) {
        setLastTarget(tab, defaultTargetLanguage);
      }
    }

    initializeUi();
    hookHotkey();

    if (state.isInitialized) {
      return;
    }

    state.isInitialized = true;
    document.addEventListener(
      "click",
      () => {
        requestAnimationFrame(syncAllIconButtonHeights);
      },
      true,
    );

    const observer = new MutationObserver(() => {
      initializeUi();
    });

    observer.observe(appRoot(), { childList: true, subtree: true });
  }

  if (typeof onUiLoaded === "function") {
    onUiLoaded(boot);
  } else {
    window.addEventListener("DOMContentLoaded", boot);
  }
})();

