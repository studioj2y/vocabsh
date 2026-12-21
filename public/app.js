(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  // 注册 Service Worker 缓存 R2 MP3 音频
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  const AUTOPLAY_DURATION_MS = 3000;

  // 全局应用状态
  const app = {
    pin: localStorage.getItem("hukao_pin") || "",
    audioBaseUrl: "",
    accent: "uk",
    track: "quick", // quick | deep
    taskType: "new", // new | review
    reviewSource: "due", // due | wrong | vocab_book | range
    batchSize: 40,
    startSeq: 1,
    endSeq: 40,
    quizMode: "meaning", // meaning | spell | mixed
    bootstrap: null,

    // 导航历史栈
    currentView: "home",
    navStack: [],

    // 本轮词表与状态
    scopeLabel: "",
    batchWords: [],
    browseIdx: 0,

    // 考察状态
    sessionId: null,
    quizQueue: [],
    quizIdx: 0,
    firstPassTotal: 0,
    firstPassCorrect: 0,
    roundWrongWords: new Map(),
    usedAudioThisQ: false,
    answeredThisQ: false,
    revealedThisQ: false,

    // 生词本与 3 秒连读状态
    vocabWords: [],
    vocabStartIdx: 0,
    vocabBatchSize: 20,
    modalFromVocabIdx: -1,
    autoplayActive: false,
    autoplayPaused: false,
    autoplayIdx: 0,
    autoplayToken: 0,
    autoplayCountdownStarted: false,
    autoplayRemainingMs: AUTOPLAY_DURATION_MS,
    autoplayStartedAt: 0,
    autoplayTimer: null,
    autoplayTick: null,
    autoplayLoadGuard: null,

    // 词库分页
    dictFilter: "all",
    dictQuery: "",
    dictPage: 1,
    dictWords: [],
    modalWord: null,
  };

  let currentAudio = null;
  const autoplayAudioEl = new Audio();
  autoplayAudioEl.preload = "auto";

  // ---------- API 封装 ----------
  async function api(path, options = {}) {
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (app.pin) headers["X-Access-Pin"] = app.pin;
    const resp = await fetch(`/api${path}`, { ...options, headers });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 && data.auth_required) {
      showPinGate();
      throw new Error("AUTH_REQUIRED");
    }
    if (!resp.ok) throw new Error(data.error || `请求失败 (${resp.status})`);
    return data;
  }

  // ---------- PIN 门禁 ----------
  function showPinGate() {
    $("pin-gate").classList.remove("hidden");
    $("pin-input").focus();
  }

  $("pin-submit").addEventListener("click", async () => {
    const pin = $("pin-input").value.trim();
    $("pin-error").classList.add("hidden");
    try {
      const resp = await fetch("/api/auth/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin }),
      });
      if (!resp.ok) {
        $("pin-error").textContent = "口令错误";
        $("pin-error").classList.remove("hidden");
        return;
      }
      app.pin = pin;
      localStorage.setItem("hukao_pin", pin);
      $("pin-gate").classList.add("hidden");
      await loadBootstrap();
    } catch {
      $("pin-error").textContent = "网络异常";
      $("pin-error").classList.remove("hidden");
    }
  });

  // ---------- 发音系统（R2 MP3 优先 + Web Speech 兜底） ----------
  function wordToSlug(word) {
    return (
      String(word || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || "word"
    );
  }

  function stopAudio() {
    if (currentAudio) {
      currentAudio.pause();
      currentAudio = null;
    }
    autoplayAudioEl.onplaying = null;
    autoplayAudioEl.onended = null;
    autoplayAudioEl.onerror = null;
    try {
      autoplayAudioEl.pause();
    } catch {}
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }

  function speakFallback(word) {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(word);
    u.lang = app.accent === "uk" ? "en-GB" : "en-US";
    u.rate = 0.92;
    window.speechSynthesis.speak(u);
  }

  function playWordAudio(word) {
    if (!word) return;
    stopAudio();
    if (app.audioBaseUrl) {
      const slug = wordToSlug(word);
      const url = `${app.audioBaseUrl}/${app.accent}/${slug}.mp3`;
      const audio = new Audio(url);
      currentAudio = audio;
      audio.play().catch(() => speakFallback(word));
    } else {
      speakFallback(word);
    }
  }

  function updateAccentBtn() {
    $("btn-accent").textContent = app.accent === "uk" ? "UK" : "US";
  }

  $("btn-accent").addEventListener("click", () => {
    app.accent = app.accent === "uk" ? "us" : "uk";
    updateAccentBtn();
    api("/state", {
      method: "POST",
      body: JSON.stringify({ preferred_accent: app.accent }),
    }).catch(() => {});
  });

  // ---------- 视图与分步导航 ----------
  const VIEW_IDS = ["home", "scope", "entry", "browse", "quiz", "summary", "vocab", "vocab-scope", "autoplay", "dict", "history"];
  const ROOT_TABS = new Set(["home", "vocab", "dict", "history"]);

  function showView(name, { pushHistory = true, title = "" } = {}) {
    if (app.currentView === "autoplay" && name !== "autoplay") {
      app.autoplayToken += 1;
      clearAutoplayTimers();
      app.autoplayActive = false;
      app.autoplayPaused = false;
      stopAudio();
    }

    if (pushHistory && app.currentView !== name && !ROOT_TABS.has(name)) {
      app.navStack.push(app.currentView);
    }
    if (ROOT_TABS.has(name)) {
      app.navStack = [];
    }
    app.currentView = name;

    for (const v of VIEW_IDS) {
      $(`view-${v}`).classList.toggle("hidden", v !== name);
    }

    const isRoot = ROOT_TABS.has(name);
    $("bottom-tabs").classList.toggle("hidden", !isRoot);
    $("app-main").classList.toggle("no-tabs", !isRoot);
    $("btn-back").classList.toggle("hidden", isRoot || app.navStack.length === 0);

    const defaultTitles = {
      home: "沪考词汇",
      scope: app.taskType === "new" ? "新背" : "复习",
      entry: "学习方式",
      browse: "浏览",
      quiz: app.track === "deep" ? "深度自评" : "快速刷词",
      summary: "完成",
      vocab: "生词本",
      "vocab-scope": "刷生词",
      autoplay: "单词连读",
      dict: "词库",
      history: "记录",
    };
    $("topbar-title").textContent = title || defaultTitles[name] || "沪考词汇";

    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === name);
    });
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  $("btn-back").addEventListener("click", () => {
    if (app.currentView === "autoplay") {
      stopAutoplay(true);
      return;
    }
    if (app.currentView === "quiz" && app.quizIdx < app.quizQueue.length) {
      if (!confirm("退出本轮考察？已答进度已保存。")) return;
    }
    const prev = app.navStack.pop() || "home";
    showView(prev, { pushHistory: false });
    if (prev === "home") loadBootstrap();
    else if (prev === "vocab") loadVocabBook();
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      showView(tab, { pushHistory: false });
      if (tab === "home") loadBootstrap();
      else if (tab === "vocab") loadVocabBook();
      else if (tab === "dict") loadDict(true);
      else if (tab === "history") loadHistory();
    });
  });

  // ---------- 渲染辅助 ----------
  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function syncVocabToggleBtn(btn, isSaved, modalStyle = false) {
    if (!btn) return;
    if (modalStyle) {
      btn.textContent = isSaved ? "移出生词" : "+ 生词";
    } else {
      btn.textContent = isSaved ? "✓ 生词" : "+ 生词";
    }
    btn.classList.toggle("in-book", Boolean(isSaved));
  }

  function renderMeaningsHtml(wordObj) {
    const list = Array.isArray(wordObj.meanings) && wordObj.meanings.length
      ? wordObj.meanings
      : [{ pos: "", defs: [wordObj.raw_translation || ""] }];
    return list
      .map((m) => {
        const pos = m.pos ? `<span class="pos-tag">${escapeHtml(m.pos)}</span>` : "";
        const defs = Array.isArray(m.defs) ? m.defs.join("；") : String(m.defs || "");
        return `<div class="meaning-row">${pos}<span>${escapeHtml(defs)}</span></div>`;
      })
      .join("");
  }

  function renderAuxHtml(wordObj) {
    const parts = [];
    if (Array.isArray(wordObj.examples) && wordObj.examples.length) {
      for (const ex of wordObj.examples.slice(0, 4)) {
        if (ex.en || ex.zh) {
          parts.push(
            `<div><div class="aux-ex-en">${escapeHtml(ex.en || "")}</div><div class="aux-ex-zh">${escapeHtml(ex.zh || "")}</div></div>`
          );
        } else if (ex.text) {
          parts.push(`<div class="aux-note">${escapeHtml(ex.text)}</div>`);
        }
      }
    }
    if (Array.isArray(wordObj.notes) && wordObj.notes.length) {
      for (const nt of wordObj.notes.slice(0, 5)) {
        const label = nt.label ? `<strong>[${escapeHtml(nt.label)}]</strong> ` : "";
        if (nt.text) parts.push(`<div class="aux-note">${label}${escapeHtml(nt.text)}</div>`);
      }
    }
    if (wordObj.exchange && Object.keys(wordObj.exchange).length) {
      const map = {
        past: "过去式",
        past_participle: "过去分词",
        present_participle: "现在分词",
        third_person: "三单",
        plural: "复数",
        comparative: "比较级",
        superlative: "最高级",
      };
      const forms = Object.entries(wordObj.exchange)
        .filter(([k]) => map[k])
        .map(([k, v]) => `${map[k]}: ${v}`)
        .join(" · ");
      if (forms) parts.push(`<div class="aux-note"><strong>[词形]</strong> ${escapeHtml(forms)}</div>`);
    }
    return parts.length ? parts.join("") : `<div class="muted">暂无例句或笔记</div>`;
  }

  // ---------- 英美拼写变体校验 ----------
  const UK_US_PAIRS = [
    ["neighbour", "neighbor"], ["neighbourhood", "neighborhood"],
    ["colour", "color"], ["favour", "favor"], ["favourite", "favorite"],
    ["flavour", "flavor"], ["honour", "honor"], ["humour", "humor"],
    ["labour", "labor"], ["rumour", "rumor"], ["behaviour", "behavior"],
    ["centre", "center"], ["theatre", "theater"], ["metre", "meter"],
    ["kilometre", "kilometer"], ["centimetre", "centimeter"], ["litre", "liter"],
    ["fibre", "fiber"], ["defence", "defense"], ["offence", "offense"],
    ["licence", "license"], ["practise", "practice"], ["programme", "program"],
    ["grey", "gray"], ["cheque", "check"], ["tyre", "tire"],
    ["aeroplane", "airplane"], ["aluminium", "aluminum"], ["plough", "plow"],
    ["pyjamas", "pajamas"], ["jewellery", "jewelry"], ["catalogue", "catalog"],
    ["dialogue", "dialog"], ["skilful", "skillful"], ["fulfil", "fulfill"],
    ["travelling", "traveling"], ["travelled", "traveled"], ["traveller", "traveler"],
    ["cancelling", "canceling"], ["cancelled", "canceled"], ["modelling", "modeling"],
    ["judgement", "judgment"], ["acknowledgement", "acknowledgment"],
    ["afterward", "afterwards"], ["backward", "backwards"], ["forward", "forwards"],
    ["toward", "towards"], ["upward", "upwards"], ["downward", "downwards"],
    ["gramme", "gram"], ["marvellous", "marvelous"], ["sceptical", "skeptical"],
    ["mould", "mold"], ["storey", "story"], ["enrol", "enroll"],
  ];

  const VARIANT_MAP = new Map();
  for (const [a, b] of UK_US_PAIRS) {
    VARIANT_MAP.set(a, b);
    VARIANT_MAP.set(b, a);
  }

  function normalizeSpell(s) {
    return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  }

  function checkSpelling(userInput, targetWord) {
    const u = normalizeSpell(userInput);
    const t = normalizeSpell(targetWord);
    if (!u) return "wrong";
    if (u === t) return "exact";
    if (VARIANT_MAP.get(t) === u) return "variant";
    const swapIse = (w) => w.replace(/is(e|ed|es|ing|ation)$/, "iz$1");
    if (swapIse(u) === swapIse(t)) return "variant";
    const swapOur = (w) => w.replace(/our(s|ed|ing|able|ite)?$/, "or$1");
    if (swapOur(u) === swapOur(t)) return "variant";
    return "wrong";
  }

  // ---------- STEP 0：首页 ----------
  async function loadBootstrap() {
    try {
      const data = await api("/bootstrap");
      app.bootstrap = data;
      app.audioBaseUrl = data.audio_base_url || "";
      app.accent = data.state.preferred_accent || "uk";
      app.batchSize = data.state.default_batch_size || 40;
      updateAccentBtn();
      renderHomeStatus();
    } catch (e) {
      if (e.message !== "AUTH_REQUIRED") {
        $("home-breakpoint-text").textContent = `加载失败：${e.message}`;
      }
    }
  }

  function renderHomeStatus() {
    if (!app.bootstrap) return;
    const { state, stats } = app.bootstrap;
    const isDeep = app.track === "deep";
    const lastSeq = isDeep ? state.last_new_seq_deep : state.last_new_seq_quick;
    const lastWord = isDeep ? state.last_deep_word : state.last_quick_word;
    const mastered = isDeep ? stats.deep_mastered || 0 : stats.quick_mastered || 0;
    const due = isDeep ? stats.deep_due || 0 : stats.quick_due || 0;
    const vocabCount = stats.vocab_book_count || 0;
    const wrongCount = stats.wrong_count || 0;
    const total = stats.total_words || 4300;
    const trackLabel = isDeep ? "深度自评" : "快速刷词";

    if (lastSeq > 0) {
      $("home-breakpoint-text").textContent = `${trackLabel} · 上次 #${lastSeq} ${lastWord}`;
      $("desc-new-start").textContent = `#${Math.min(total, lastSeq + 1)} 起`;
    } else {
      $("home-breakpoint-text").textContent = `${trackLabel} · 尚未开始`;
      $("desc-new-start").textContent = "#1 起";
    }
    $("home-substats-text").textContent =
      `已掌 ${mastered}/${total} · 到期 ${due} · 错题 ${wrongCount} · 生词 ${vocabCount}`;
    $("desc-review-count").textContent = `到期 ${due} · 错题 ${wrongCount} · 生词 ${vocabCount}`;
  }

  $("chk-deep-mode").addEventListener("change", (e) => {
    app.track = e.target.checked ? "deep" : "quick";
    renderHomeStatus();
  });

  $("btn-choose-new").addEventListener("click", () => {
    app.taskType = "new";
    openScopeStep();
  });

  $("btn-choose-review").addEventListener("click", () => {
    app.taskType = "review";
    openScopeStep();
  });

  // ---------- STEP 1：范围与词数 ----------
  function openScopeStep() {
    const isNew = app.taskType === "new";
    const state = app.bootstrap?.state || {};
    const stats = app.bootstrap?.stats || {};
    const isDeep = app.track === "deep";
    const lastSeq = isDeep ? state.last_new_seq_deep || 0 : state.last_new_seq_quick || 0;
    const total = stats.total_words || 4300;

    $("scope-heading").textContent = isNew ? "新背词数" : "复习范围";
    $("review-source-box").classList.toggle("hidden", isNew);
    $("cnt-due").textContent = isDeep ? stats.deep_due || 0 : stats.quick_due || 0;
    $("cnt-wrong").textContent = stats.wrong_count || 0;
    $("cnt-vocab").textContent = stats.vocab_book_count || 0;

    app.startSeq = isNew ? Math.min(total, lastSeq + 1) : 1;
    app.endSeq = Math.min(total, app.startSeq + app.batchSize - 1);
    $("input-start-seq").value = app.startSeq;
    $("input-end-seq").value = app.endSeq;

    updateScopeSeqVisibility();
    syncBatchSizeUI();
    showView("scope");
  }

  function updateScopeSeqVisibility() {
    const isNew = app.taskType === "new";
    const isRange = !isNew && app.reviewSource === "range";
    $("seq-adjust-box").classList.toggle("hidden", !isNew && !isRange);
    $("seq-end-wrap").classList.toggle("hidden", !isRange);
    $("seq-adjust-label").textContent = isNew ? "起始序号" : "序号区间";
  }

  function syncBatchSizeUI() {
    $("batch-size-display").textContent = app.batchSize;
    document.querySelectorAll("#quick-size-row .chip-btn").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.size) === app.batchSize);
    });
  }

  $("review-source-grid").addEventListener("click", (e) => {
    const btn = e.target.closest(".pill-btn");
    if (!btn) return;
    app.reviewSource = btn.dataset.source;
    document.querySelectorAll("#review-source-grid .pill-btn").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
    updateScopeSeqVisibility();
  });

  $("btn-size-minus").addEventListener("click", () => {
    app.batchSize = Math.max(10, app.batchSize - 10);
    syncBatchSizeUI();
  });

  $("btn-size-plus").addEventListener("click", () => {
    app.batchSize = Math.min(200, app.batchSize + 10);
    syncBatchSizeUI();
  });

  $("quick-size-row").addEventListener("click", (e) => {
    const btn = e.target.closest(".chip-btn");
    if (!btn) return;
    app.batchSize = Number(btn.dataset.size) || 40;
    syncBatchSizeUI();
  });

  $("btn-scope-next").addEventListener("click", async () => {
    const btn = $("btn-scope-next");
    btn.disabled = true;
    btn.textContent = "加载中…";
    try {
      app.startSeq = Math.max(1, Number($("input-start-seq").value) || 1);
      app.endSeq = Math.max(app.startSeq, Number($("input-end-seq").value) || app.startSeq + app.batchSize - 1);
      const data = await api("/session/prepare", {
        method: "POST",
        body: JSON.stringify({
          track: app.track,
          task_type: app.taskType,
          review_source: app.reviewSource,
          batch_size: app.batchSize,
          start_seq: app.startSeq,
          end_seq: app.endSeq,
        }),
      });
      if (!data.words || !data.words.length) {
        alert("暂无词条");
        return;
      }
      app.batchWords = data.words;
      app.scopeLabel = data.scope_label;
      openEntryStep();
    } catch (e) {
      if (e.message !== "AUTH_REQUIRED") alert(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "下一步";
    }
  });

  // ---------- STEP 2：选择进入方式 ----------
  function openEntryStep() {
    const modeName = app.track === "deep" ? "深度自评" : "快速刷词";
    $("entry-summary-pill").textContent = `${app.scopeLabel} · ${app.batchWords.length} 词 · ${modeName}`;
    showView("entry");
  }

  $("quiz-mode-group").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    app.quizMode = btn.dataset.qmode;
    document.querySelectorAll("#quiz-mode-group .seg-btn").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
  });

  $("btn-enter-browse").addEventListener("click", () => {
    app.browseIdx = 0;
    showView("browse", { title: `浏览 1 / ${app.batchWords.length}` });
    renderBrowseCard();
  });

  $("btn-enter-quiz").addEventListener("click", () => {
    startQuizRound();
  });

  // ---------- STEP 3A：词卡浏览 ----------
  function renderBrowseCard() {
    const w = app.batchWords[app.browseIdx];
    const total = app.batchWords.length;
    $("topbar-title").textContent = `浏览 ${app.browseIdx + 1} / ${total}`;
    $("browse-progress-fill").style.width = `${((app.browseIdx + 1) / total) * 100}%`;
    $("browse-seq-badge").textContent = `#${w.seq_id}`;
    $("browse-wrong-badge").classList.toggle("hidden", !w.progress.in_wrong_book);
    syncVocabToggleBtn($("browse-vocab-btn"), w.progress.is_starred);
    $("browse-word").textContent = w.word;
    $("browse-phonetic").textContent = w.phonetic ? `/${w.phonetic}/` : "读音";
    $("browse-meanings").innerHTML = renderMeaningsHtml(w);
    $("browse-aux-details").open = false;
    $("browse-aux-body").innerHTML = renderAuxHtml(w);

    $("btn-browse-prev").disabled = app.browseIdx === 0;
    $("btn-browse-next").textContent = app.browseIdx === total - 1 ? "开始检验" : "下一词";
  }

  $("browse-audio-btn").addEventListener("click", () => {
    const w = app.batchWords[app.browseIdx];
    if (w) playWordAudio(w.word);
  });

  $("browse-vocab-btn").addEventListener("click", async () => {
    const w = app.batchWords[app.browseIdx];
    if (!w) return;
    const res = await api(`/word/${w.id}/toggle`, {
      method: "POST",
      body: JSON.stringify({ field: "vocab_book" }),
    });
    w.progress.is_starred = res.is_starred;
    syncVocabToggleBtn($("browse-vocab-btn"), res.is_starred);
  });

  $("btn-browse-prev").addEventListener("click", () => {
    if (app.browseIdx > 0) {
      app.browseIdx -= 1;
      renderBrowseCard();
    }
  });

  $("btn-browse-next").addEventListener("click", () => {
    if (app.browseIdx < app.batchWords.length - 1) {
      app.browseIdx += 1;
      renderBrowseCard();
    } else {
      startQuizRound();
    }
  });

  // ---------- STEP 3B：考察模式（快速刷词 / 深度自评 / 拼写） ----------
  async function startQuizRound({ preserveOrder = false } = {}) {
    const shuffled = [...app.batchWords];
    if (!preserveOrder) {
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
    }

    app.quizQueue = shuffled.map((w, idx) => ({
      wordObj: w,
      quizType:
        app.quizMode === "mixed"
          ? idx % 2 === 0
            ? "meaning"
            : "spell"
          : app.quizMode,
      isRetry: false,
    }));
    app.quizIdx = 0;
    app.firstPassTotal = shuffled.length;
    app.firstPassCorrect = 0;
    app.roundWrongWords = new Map();

    try {
      const res = await api("/session/create", {
        method: "POST",
        body: JSON.stringify({
          track: app.track,
          task_type: app.taskType,
          quiz_mode: app.quizMode,
          scope_label: app.scopeLabel,
          total_count: app.firstPassTotal,
        }),
      });
      app.sessionId = res.session_id;
    } catch {
      app.sessionId = null;
    }

    showView("quiz");
    renderQuizCard();
  }

  function renderQuizCard() {
    if (app.quizIdx >= app.quizQueue.length) {
      finishQuizRound();
      return;
    }
    const item = app.quizQueue[app.quizIdx];
    const w = item.wordObj;
    app.usedAudioThisQ = false;
    app.answeredThisQ = false;
    app.revealedThisQ = false;

    const totalNow = app.quizQueue.length;
    $("topbar-title").textContent = `${app.track === "deep" ? "深度自评" : "快速刷词"} ${app.quizIdx + 1} / ${totalNow}`;
    $("quiz-progress-fill").style.width = `${(app.quizIdx / totalNow) * 100}%`;
    $("quiz-seq-badge").textContent = `#${w.seq_id}`;
    $("quiz-retry-badge").classList.toggle("hidden", !item.isRetry);
    syncVocabToggleBtn($("quiz-vocab-btn"), w.progress.is_starred);

    $("quiz-feedback").classList.add("hidden");
    $("quiz-feedback-banner").classList.add("hidden");
    $("quiz-feedback-word").classList.add("hidden");
    $("quiz-aux-details").open = false;
    $("btn-reveal-meaning").classList.add("hidden");
    $("quick-action-box").classList.add("hidden");
    $("deep-rate-box").classList.add("hidden");
    $("btn-quiz-next").classList.add("hidden");

    if (item.quizType === "spell") {
      $("quiz-meaning-prompt").classList.add("hidden");
      $("quiz-spell-prompt").classList.remove("hidden");
      $("quiz-spell-meanings").innerHTML = renderMeaningsHtml(w);
      $("spell-input").value = "";
      $("spell-input").disabled = false;
      $("btn-spell-submit").classList.remove("hidden");
      setTimeout(() => $("spell-input").focus(), 120);
    } else {
      $("quiz-spell-prompt").classList.add("hidden");
      $("quiz-meaning-prompt").classList.remove("hidden");
      $("quiz-word-hero").textContent = w.word;
      $("quiz-phonetic-label").textContent = w.phonetic ? `/${w.phonetic}/` : "读音";
      $("btn-reveal-meaning").classList.remove("hidden");
    }
  }

  function revealMeaningForQuiz() {
    const item = app.quizQueue[app.quizIdx];
    if (!item || item.quizType === "spell" || app.revealedThisQ) return;
    app.revealedThisQ = true;
    const w = item.wordObj;

    $("btn-reveal-meaning").classList.add("hidden");
    $("quiz-feedback").classList.remove("hidden");
    $("quiz-feedback-banner").classList.add("hidden");
    $("quiz-feedback-word").classList.add("hidden");
    $("quiz-feedback-meanings").innerHTML = renderMeaningsHtml(w);
    $("quiz-aux-body").innerHTML = renderAuxHtml(w);

    if (app.track === "deep") {
      $("deep-rate-box").classList.remove("hidden");
    } else {
      $("quick-action-box").classList.remove("hidden");
    }
  }

  $("quiz-word-hero").addEventListener("click", revealMeaningForQuiz);
  $("btn-reveal-meaning").addEventListener("click", revealMeaningForQuiz);

  $("quiz-audio-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const item = app.quizQueue[app.quizIdx];
    if (item) {
      app.usedAudioThisQ = true;
      playWordAudio(item.wordObj.word);
    }
  });

  $("quiz-spell-audio-btn").addEventListener("click", () => {
    const item = app.quizQueue[app.quizIdx];
    if (item) {
      app.usedAudioThisQ = true;
      playWordAudio(item.wordObj.word);
    }
  });

  $("quiz-vocab-btn").addEventListener("click", async () => {
    const item = app.quizQueue[app.quizIdx];
    if (!item) return;
    const w = item.wordObj;
    const res = await api(`/word/${w.id}/toggle`, {
      method: "POST",
      body: JSON.stringify({ field: "vocab_book" }),
    });
    w.progress.is_starred = res.is_starred;
    syncVocabToggleBtn($("quiz-vocab-btn"), res.is_starred);
  });

  function showPostAnswerFeedback(w, bannerText, bannerClass, showWordHead = false) {
    $("quiz-feedback").classList.remove("hidden");
    const banner = $("quiz-feedback-banner");
    banner.textContent = bannerText;
    banner.className = `feedback-banner ${bannerClass}`;
    banner.classList.remove("hidden");

    const head = $("quiz-feedback-word");
    if (showWordHead) {
      head.textContent = w.word + (w.phonetic ? `  /${w.phonetic}/` : "");
      head.classList.remove("hidden");
    } else {
      head.classList.add("hidden");
    }
    $("quiz-feedback-meanings").innerHTML = renderMeaningsHtml(w);
    $("quiz-aux-body").innerHTML = renderAuxHtml(w);
    $("btn-quiz-next").classList.remove("hidden");
  }

  async function recordAnswer({
    item,
    isCorrect,
    quality,
    userAnswer,
    loopOnFail = true,
    addToVocabBook = false,
  }) {
    const w = item.wordObj;
    if (!item.isRetry) {
      if (isCorrect) app.firstPassCorrect += 1;
      else app.roundWrongWords.set(w.id, w);
    }
    if (addToVocabBook) {
      w.progress.is_starred = true;
    }
    if (!isCorrect && loopOnFail) {
      app.quizQueue.push({
        wordObj: w,
        quizType: item.quizType,
        isRetry: true,
      });
    }
    api("/session/answer", {
      method: "POST",
      body: JSON.stringify({
        session_id: app.sessionId,
        word_id: w.id,
        seq_id: w.seq_id,
        track: app.track,
        task_type: app.taskType,
        quiz_type: item.quizType,
        is_correct: isCorrect,
        is_retry: item.isRetry,
        add_to_vocab_book: addToVocabBook,
        quality,
        user_answer: userAnswer,
        used_audio_hint: app.usedAudioThisQ,
      }),
    }).catch(() => {});
  }

  // 快速刷词：熟悉
  $("btn-quick-familiar").addEventListener("click", () => {
    if (app.answeredThisQ) return;
    app.answeredThisQ = true;
    const item = app.quizQueue[app.quizIdx];
    recordAnswer({
      item,
      isCorrect: true,
      quality: 5,
      userAnswer: "熟悉",
      loopOnFail: false,
    });
    app.quizIdx += 1;
    renderQuizCard();
  });

  // 快速刷词：不熟悉
  $("btn-quick-unfamiliar").addEventListener("click", () => {
    if (app.answeredThisQ) return;
    app.answeredThisQ = true;
    const item = app.quizQueue[app.quizIdx];
    recordAnswer({
      item,
      isCorrect: false,
      quality: 0,
      userAnswer: "不熟悉",
      loopOnFail: true,
    });
    app.quizIdx += 1;
    renderQuizCard();
  });

  // 快速刷词：加入生词本
  $("btn-quick-add-vocab").addEventListener("click", () => {
    if (app.answeredThisQ) return;
    app.answeredThisQ = true;
    const item = app.quizQueue[app.quizIdx];
    recordAnswer({
      item,
      isCorrect: false,
      quality: 0,
      userAnswer: "加入生词本",
      loopOnFail: false,
      addToVocabBook: true,
    });
    app.quizIdx += 1;
    renderQuizCard();
  });

  // 深度自评：三档
  $("deep-rate-box").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-rate]");
    if (!btn || app.answeredThisQ) return;
    app.answeredThisQ = true;
    const quality = Number(btn.dataset.rate);
    const isCorrect = quality >= 5;
    const item = app.quizQueue[app.quizIdx];
    recordAnswer({
      item,
      isCorrect,
      quality,
      userAnswer: quality === 5 ? "记住了" : quality === 3 ? "模糊" : "不认识",
      loopOnFail: !isCorrect,
    });
    app.quizIdx += 1;
    renderQuizCard();
  });

  // 拼写题提交
  $("spell-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (app.answeredThisQ) return;
    const item = app.quizQueue[app.quizIdx];
    const w = item.wordObj;
    const val = $("spell-input").value.trim();
    if (!val) return;
    app.answeredThisQ = true;
    $("spell-input").disabled = true;
    $("btn-spell-submit").classList.add("hidden");

    const verdict = checkSpelling(val, w.word);
    const isCorrect = verdict === "exact" || verdict === "variant";

    recordAnswer({
      item,
      isCorrect,
      quality: isCorrect ? 5 : 0,
      userAnswer: val,
      loopOnFail: !isCorrect,
    });

    if (verdict === "exact") {
      showPostAnswerFeedback(w, "✓ 正确", "ok", true);
    } else if (verdict === "variant") {
      showPostAnswerFeedback(w, `✓ 正确（考纲：${w.word}）`, "variant", true);
    } else {
      showPostAnswerFeedback(w, `✕ 错误（输入：${val}）`, "err", true);
    }
    playWordAudio(w.word);
  });

  $("btn-quiz-next").addEventListener("click", () => {
    app.quizIdx += 1;
    renderQuizCard();
  });

  // ---------- STEP 4：本轮结算 ----------
  async function finishQuizRound() {
    if (app.sessionId) {
      api("/session/finish", {
        method: "POST",
        body: JSON.stringify({
          session_id: app.sessionId,
          correct_count: app.firstPassCorrect,
        }),
      }).catch(() => {});
    }
    const pct = app.firstPassTotal
      ? Math.round((app.firstPassCorrect / app.firstPassTotal) * 100)
      : 100;
    $("summary-accuracy").textContent = `${pct}%`;
    $("summary-detail-text").textContent = `首轮通过 ${app.firstPassCorrect} / ${app.firstPassTotal}`;

    const wrongArr = Array.from(app.roundWrongWords.values());
    $("summary-wrong-section").classList.toggle("hidden", wrongArr.length === 0);
    $("summary-wrong-list").innerHTML = wrongArr
      .map(
        (w) => `
      <div class="word-item" data-wid="${w.id}">
        <div class="word-item-top">
          <span class="word-item-head">${escapeHtml(w.word)}</span>
          <span class="badge-muted">#${w.seq_id}${w.progress.is_starred ? " · 生词" : ""}</span>
        </div>
        <div class="word-item-def">${escapeHtml(w.raw_translation.replace(/\n/g, " "))}</div>
      </div>`
      )
      .join("");

    showView("summary", { pushHistory: false, title: "完成" });
  }

  $("summary-wrong-list").addEventListener("click", (e) => {
    const item = e.target.closest(".word-item");
    if (!item) return;
    const w = app.roundWrongWords.get(Number(item.dataset.wid));
    if (w) openWordModal(w);
  });

  $("btn-summary-home").addEventListener("click", () => {
    showView("home", { pushHistory: false });
    loadBootstrap();
  });

  $("btn-summary-vocab").addEventListener("click", () => {
    showView("vocab", { pushHistory: false });
    loadVocabBook();
  });

  $("btn-summary-next-batch").addEventListener("click", async () => {
    await loadBootstrap();
    openScopeStep();
  });

  // ---------- TAB 2：生词本 & 3 秒单词连读 ----------
  async function loadVocabBook() {
    $("vocab-list").innerHTML = `<div class="muted">加载中…</div>`;
    try {
      const data = await api("/words?filter=vocab_book&page=1&limit=500");
      app.vocabWords = data.words || [];
      $("vocab-total-count").textContent = app.vocabWords.length;
      $("btn-start-autoplay").disabled = app.vocabWords.length === 0;
      $("btn-quiz-vocab").disabled = app.vocabWords.length === 0;

      if (!app.vocabWords.length) {
        $("vocab-list").innerHTML = `<div class="muted">生词本为空</div>`;
        return;
      }

      $("vocab-list").innerHTML = app.vocabWords
        .map(
          (w, i) => `
          <div class="word-item" data-idx="${i}">
            <div class="word-item-top">
              <span class="word-item-head">${escapeHtml(w.word)}</span>
              <span class="badge-muted">#${w.seq_id}${w.phonetic ? ` /${escapeHtml(w.phonetic)}/` : ""}</span>
            </div>
            <div class="word-item-def">${escapeHtml(w.raw_translation.replace(/\n/g, " "))}</div>
          </div>`
        )
        .join("");
    } catch (e) {
      if (e.message !== "AUTH_REQUIRED") {
        $("vocab-list").innerHTML = `<div class="error-text">${e.message}</div>`;
      }
    }
  }

  $("vocab-list").addEventListener("click", (e) => {
    const el = e.target.closest(".word-item");
    if (!el) return;
    const idx = Number(el.dataset.idx);
    const w = app.vocabWords[idx];
    if (w) openWordModal(w, idx);
  });

  $("btn-quiz-vocab").addEventListener("click", () => {
    if (!app.vocabWords.length) return;
    openVocabScopeStep(0);
  });

  function openVocabScopeStep(startIdx) {
    if (!app.vocabWords.length) return;
    const safeIdx = Math.max(0, Math.min(startIdx, app.vocabWords.length - 1));
    const maxCount = app.vocabWords.length - safeIdx;
    const startWord = app.vocabWords[safeIdx];

    app.vocabStartIdx = safeIdx;
    app.vocabBatchSize = Math.min(app.batchSize || 40, maxCount);

    $("vocab-scope-pill").textContent = `#${startWord.seq_id} ${startWord.word} 起 · 余 ${maxCount} 词`;
    syncVocabSizeUI(maxCount);
    showView("vocab-scope");
  }

  function syncVocabSizeUI(maxCount) {
    const max = maxCount || Math.max(1, app.vocabWords.length - app.vocabStartIdx);
    app.vocabBatchSize = Math.max(1, Math.min(max, app.vocabBatchSize));
    $("vocab-size-display").textContent = app.vocabBatchSize;
    document.querySelectorAll("#vocab-quick-size-row .chip-btn").forEach((b) => {
      const sz = b.dataset.size;
      if (sz === "all") {
        b.classList.remove("hidden");
        b.classList.toggle("active", app.vocabBatchSize === max);
      } else {
        const n = Number(sz);
        b.classList.toggle("hidden", n > max);
        b.classList.toggle("active", app.vocabBatchSize === n && n !== max);
      }
    });
  }

  $("btn-vsize-minus").addEventListener("click", () => {
    const max = Math.max(1, app.vocabWords.length - app.vocabStartIdx);
    app.vocabBatchSize = Math.max(1, app.vocabBatchSize - 10);
    syncVocabSizeUI(max);
  });

  $("btn-vsize-plus").addEventListener("click", () => {
    const max = Math.max(1, app.vocabWords.length - app.vocabStartIdx);
    app.vocabBatchSize = Math.min(max, app.vocabBatchSize + 10);
    syncVocabSizeUI(max);
  });

  $("vocab-quick-size-row").addEventListener("click", (e) => {
    const btn = e.target.closest(".chip-btn");
    if (!btn) return;
    const max = Math.max(1, app.vocabWords.length - app.vocabStartIdx);
    app.vocabBatchSize = btn.dataset.size === "all" ? max : Math.min(max, Number(btn.dataset.size) || max);
    syncVocabSizeUI(max);
  });

  $("btn-vocab-scope-start").addEventListener("click", () => {
    const slice = app.vocabWords.slice(app.vocabStartIdx, app.vocabStartIdx + app.vocabBatchSize);
    if (!slice.length) return;
    app.taskType = "review";
    app.reviewSource = "vocab_book";
    app.quizMode = "meaning";
    app.batchWords = slice;
    app.scopeLabel = `生词本 #${slice[0].seq_id} 起 (${slice.length}词)`;
    startQuizRound({ preserveOrder: true });
  });

  // --- 3 秒单词连读轮播（预加载 + 等音频就绪并播完后再切词） ---
  function clearAutoplayTimers() {
    if (app.autoplayTimer) {
      clearTimeout(app.autoplayTimer);
      app.autoplayTimer = null;
    }
    if (app.autoplayTick) {
      clearInterval(app.autoplayTick);
      app.autoplayTick = null;
    }
    if (app.autoplayLoadGuard) {
      clearTimeout(app.autoplayLoadGuard);
      app.autoplayLoadGuard = null;
    }
  }

  function prefetchAutoplayAudio(fromIdx) {
    if (!app.audioBaseUrl) return;
    for (let offset = 1; offset <= 2; offset++) {
      const nextWord = app.vocabWords[fromIdx + offset];
      if (!nextWord) break;
      const url = `${app.audioBaseUrl}/${app.accent}/${wordToSlug(nextWord.word)}.mp3`;
      fetch(url).catch(() => {});
    }
  }

  function startAutoplay() {
    if (!app.vocabWords.length) return;
    app.autoplayActive = true;
    app.autoplayPaused = false;
    app.autoplayIdx = 0;
    $("btn-autoplay-pause").textContent = "暂停";
    showView("autoplay", { pushHistory: true, title: `连读 1 / ${app.vocabWords.length}` });
    renderAutoplayWord();
  }

  function renderAutoplayWord() {
    app.autoplayToken += 1;
    const token = app.autoplayToken;
    clearAutoplayTimers();
    stopAudio();
    if (!app.autoplayActive) return;

    if (app.autoplayIdx >= app.vocabWords.length) {
      stopAutoplay(true, "连读完成");
      return;
    }

    const w = app.vocabWords[app.autoplayIdx];
    const total = app.vocabWords.length;
    app.autoplayCountdownStarted = false;
    app.autoplayRemainingMs = AUTOPLAY_DURATION_MS;

    $("topbar-title").textContent = `连读 ${app.autoplayIdx + 1} / ${total}`;
    $("autoplay-progress-fill").style.width = `${((app.autoplayIdx + 1) / total) * 100}%`;
    $("autoplay-seq-badge").textContent = `#${w.seq_id}`;
    $("autoplay-word").textContent = w.word;
    $("autoplay-phonetic").textContent = w.phonetic ? `/${w.phonetic}/` : "读音";
    $("autoplay-meanings").innerHTML = renderMeaningsHtml(w);
    $("autoplay-countdown-fill").style.width = "100%";
    $("autoplay-timer-badge").textContent = app.audioBaseUrl ? "加载中" : "3s";

    prefetchAutoplayAudio(app.autoplayIdx);
    playAutoplayWordSynced(w.word, token);
  }

  function playAutoplayWordSynced(word, token) {
    let countdownDone = false;
    let audioDone = false;

    const isStale = () => token !== app.autoplayToken || !app.autoplayActive || app.autoplayPaused;

    const maybeAdvance = () => {
      if (isStale()) return;
      if (countdownDone && audioDone) {
        app.autoplayIdx += 1;
        renderAutoplayWord();
      }
    };

    const beginCountdownOnce = () => {
      if (isStale() || app.autoplayCountdownStarted) return;
      app.autoplayCountdownStarted = true;
      if (app.autoplayLoadGuard) {
        clearTimeout(app.autoplayLoadGuard);
        app.autoplayLoadGuard = null;
      }
      scheduleAutoplayStep(AUTOPLAY_DURATION_MS, () => {
        countdownDone = true;
        if (!audioDone && !isStale()) {
          $("autoplay-timer-badge").textContent = "播音中";
        }
        maybeAdvance();
      });
    };

    const markAudioDone = () => {
      if (isStale() || audioDone) return;
      audioDone = true;
      if (!app.autoplayCountdownStarted) {
        beginCountdownOnce();
      }
      maybeAdvance();
    };

    const runSpeechFallback = () => {
      if (isStale()) return;
      if (!("speechSynthesis" in window)) {
        beginCountdownOnce();
        markAudioDone();
        return;
      }
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(word);
      u.lang = app.accent === "uk" ? "en-GB" : "en-US";
      u.rate = 0.92;
      const speechGuard = setTimeout(() => markAudioDone(), 4000);
      u.onstart = () => {
        if (!isStale()) beginCountdownOnce();
      };
      u.onend = () => {
        clearTimeout(speechGuard);
        markAudioDone();
      };
      u.onerror = () => {
        clearTimeout(speechGuard);
        markAudioDone();
      };
      beginCountdownOnce();
      window.speechSynthesis.speak(u);
    };

    if (!app.audioBaseUrl) {
      runSpeechFallback();
      return;
    }

    const url = `${app.audioBaseUrl}/${app.accent}/${wordToSlug(word)}.mp3`;
    autoplayAudioEl.onplaying = () => {
      if (isStale()) return;
      beginCountdownOnce();
    };
    autoplayAudioEl.onended = () => {
      if (isStale()) return;
      markAudioDone();
    };
    autoplayAudioEl.onerror = () => {
      if (isStale()) return;
      if (app.autoplayLoadGuard) {
        clearTimeout(app.autoplayLoadGuard);
        app.autoplayLoadGuard = null;
      }
      runSpeechFallback();
    };

    // 弱网兜底：若 5 秒仍未开始播放，降级为浏览器语音并启动倒计时，避免卡死
    app.autoplayLoadGuard = setTimeout(() => {
      if (isStale() || app.autoplayCountdownStarted) return;
      try {
        autoplayAudioEl.pause();
      } catch {}
      runSpeechFallback();
    }, 5000);

    autoplayAudioEl.src = url;
    const playPromise = autoplayAudioEl.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(() => {
        if (isStale()) return;
        if (app.autoplayLoadGuard) {
          clearTimeout(app.autoplayLoadGuard);
          app.autoplayLoadGuard = null;
        }
        runSpeechFallback();
      });
    }
  }

  function scheduleAutoplayStep(durationMs, onComplete) {
    if (app.autoplayTimer) {
      clearTimeout(app.autoplayTimer);
      app.autoplayTimer = null;
    }
    if (app.autoplayTick) {
      clearInterval(app.autoplayTick);
      app.autoplayTick = null;
    }
    app.autoplayRemainingMs = durationMs;
    app.autoplayStartedAt = Date.now();

    const fill = $("autoplay-countdown-fill");
    const badge = $("autoplay-timer-badge");

    const updateCountdown = () => {
      const elapsed = Date.now() - app.autoplayStartedAt;
      const left = Math.max(0, app.autoplayRemainingMs - elapsed);
      const pct = (left / AUTOPLAY_DURATION_MS) * 100;
      fill.style.width = `${pct}%`;
      const sec = Math.max(1, Math.ceil(left / 1000));
      badge.textContent = `${sec}s`;
    };

    updateCountdown();
    app.autoplayTick = setInterval(updateCountdown, 60);
    app.autoplayTimer = setTimeout(() => {
      if (app.autoplayTick) {
        clearInterval(app.autoplayTick);
        app.autoplayTick = null;
      }
      fill.style.width = "0%";
      if (typeof onComplete === "function") {
        onComplete();
      } else {
        app.autoplayIdx += 1;
        renderAutoplayWord();
      }
    }, durationMs);
  }

  function stopAutoplay(goBackToVocab = true, finishNotice = "") {
    app.autoplayToken += 1;
    clearAutoplayTimers();
    app.autoplayActive = false;
    app.autoplayPaused = false;
    stopAudio();
    if (goBackToVocab) {
      showView("vocab", { pushHistory: false });
      loadVocabBook();
    }
    if (finishNotice) {
      setTimeout(() => alert(finishNotice), 60);
    }
  }

  $("btn-start-autoplay").addEventListener("click", startAutoplay);

  $("autoplay-audio-btn").addEventListener("click", () => {
    const w = app.vocabWords[app.autoplayIdx];
    if (w) playWordAudio(w.word);
  });

  $("btn-autoplay-pause").addEventListener("click", () => {
    if (!app.autoplayActive) return;
    if (!app.autoplayPaused) {
      app.autoplayPaused = true;
      app.autoplayToken += 1;
      if (app.autoplayCountdownStarted) {
        const elapsed = Date.now() - app.autoplayStartedAt;
        app.autoplayRemainingMs = Math.max(200, app.autoplayRemainingMs - elapsed);
      }
      clearAutoplayTimers();
      stopAudio();
      $("autoplay-timer-badge").textContent = "暂停";
      $("btn-autoplay-pause").textContent = "继续";
    } else {
      app.autoplayPaused = false;
      $("btn-autoplay-pause").textContent = "暂停";
      if (!app.autoplayCountdownStarted) {
        renderAutoplayWord();
      } else {
        scheduleAutoplayStep(app.autoplayRemainingMs, () => {
          app.autoplayIdx += 1;
          renderAutoplayWord();
        });
      }
    }
  });

  $("btn-autoplay-stop").addEventListener("click", () => {
    stopAutoplay(true);
  });

  // ---------- TAB 3：词库查词 ----------
  let searchTimer = null;
  $("dict-search-input").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      app.dictQuery = e.target.value.trim();
      loadDict(true);
    }, 260);
  });

  $("dict-filter-row").addEventListener("click", (e) => {
    const btn = e.target.closest(".chip-btn");
    if (!btn) return;
    app.dictFilter = btn.dataset.filter;
    document.querySelectorAll("#dict-filter-row .chip-btn").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
    loadDict(true);
  });

  async function loadDict(reset = false) {
    if (reset) {
      app.dictPage = 1;
      app.dictWords = [];
      $("dict-list").innerHTML = `<div class="muted">加载中…</div>`;
    }
    try {
      const qs = new URLSearchParams({
        q: app.dictQuery,
        filter: app.dictFilter,
        page: String(app.dictPage),
        limit: "30",
      });
      const data = await api(`/words?${qs}`);
      if (reset) app.dictWords = data.words || [];
      else app.dictWords.push(...(data.words || []));

      if (!app.dictWords.length) {
        $("dict-list").innerHTML = `<div class="muted">无匹配词条</div>`;
        $("btn-dict-more").classList.add("hidden");
        return;
      }

      $("dict-list").innerHTML = app.dictWords
        .map((w, i) => {
          const tags = [];
          if (w.progress.in_wrong_book) tags.push("错题");
          if (w.progress.is_starred) tags.push("生词");
          return `
          <div class="word-item" data-idx="${i}">
            <div class="word-item-top">
              <span class="word-item-head">${escapeHtml(w.word)}</span>
              <span class="badge-muted">#${w.seq_id}${tags.length ? " · " + tags.join(" / ") : ""}</span>
            </div>
            <div class="word-item-def">${escapeHtml(w.raw_translation.replace(/\n/g, " "))}</div>
          </div>`;
        })
        .join("");

      $("btn-dict-more").classList.toggle("hidden", app.dictWords.length >= (data.total || 0));
    } catch (e) {
      if (e.message !== "AUTH_REQUIRED") $("dict-list").innerHTML = `<div class="error-text">${e.message}</div>`;
    }
  }

  $("btn-dict-more").addEventListener("click", () => {
    app.dictPage += 1;
    loadDict(false);
  });

  $("dict-list").addEventListener("click", (e) => {
    const el = e.target.closest(".word-item");
    if (!el) return;
    const w = app.dictWords[Number(el.dataset.idx)];
    if (w) openWordModal(w);
  });

  // ---------- 词条详情抽屉 ----------
  function openWordModal(w, vocabIdx = -1) {
    app.modalWord = w;
    app.modalFromVocabIdx = vocabIdx;
    $("modal-seq").textContent = `#${w.seq_id} · 单元 ${w.unit}`;
    $("modal-word").textContent = w.word;
    $("modal-phonetic").textContent = w.phonetic ? `/${w.phonetic}/` : "读音";
    syncVocabToggleBtn($("modal-vocab-btn"), w.progress.is_starred, true);
    $("modal-wrong-btn").textContent = w.progress.in_wrong_book ? "移出错题" : "+ 错题";
    $("modal-meanings").innerHTML = renderMeaningsHtml(w);
    $("modal-aux").innerHTML = renderAuxHtml(w);
    $("modal-vocab-action").classList.toggle("hidden", vocabIdx < 0);
    $("word-modal").classList.remove("hidden");
  }

  $("btn-modal-vocab-start").addEventListener("click", () => {
    const idx = app.modalFromVocabIdx;
    $("word-modal").classList.add("hidden");
    if (idx >= 0) openVocabScopeStep(idx);
  });

  $("modal-close").addEventListener("click", () => $("word-modal").classList.add("hidden"));
  $("word-modal").addEventListener("click", (e) => {
    if (e.target === $("word-modal")) $("word-modal").classList.add("hidden");
  });
  $("modal-audio-btn").addEventListener("click", () => {
    if (app.modalWord) playWordAudio(app.modalWord.word);
  });
  $("modal-vocab-btn").addEventListener("click", async () => {
    if (!app.modalWord) return;
    const res = await api(`/word/${app.modalWord.id}/toggle`, {
      method: "POST",
      body: JSON.stringify({ field: "vocab_book" }),
    });
    app.modalWord.progress.is_starred = res.is_starred;
    syncVocabToggleBtn($("modal-vocab-btn"), res.is_starred, true);
    if (app.currentView === "vocab") loadVocabBook();
  });
  $("modal-wrong-btn").addEventListener("click", async () => {
    if (!app.modalWord) return;
    const res = await api(`/word/${app.modalWord.id}/toggle`, {
      method: "POST",
      body: JSON.stringify({ field: "in_wrong_book" }),
    });
    app.modalWord.progress.in_wrong_book = res.in_wrong_book;
    $("modal-wrong-btn").textContent = res.in_wrong_book ? "移出错题" : "+ 错题";
  });

  // ---------- TAB 4：背词历史 ----------
  async function loadHistory() {
    $("history-list").innerHTML = `<div class="muted">加载中…</div>`;
    try {
      const data = await api("/history");
      const list = data.sessions || [];
      if (!list.length) {
        $("history-list").innerHTML = `<div class="muted">暂无记录</div>`;
        return;
      }
      $("history-list").innerHTML = list
        .map((s) => {
          const pct = s.total_count ? Math.round((s.correct_count / s.total_count) * 100) : 0;
          const track = s.track === "deep" ? "深度自评" : "快速刷词";
          const dt = (s.started_at || "").slice(0, 16).replace("T", " ");
          return `
          <div class="history-item">
            <div class="word-item-top">
              <strong>${escapeHtml(s.scope_label)}</strong>
              <span class="badge-muted">${pct}% (${s.correct_count}/${s.total_count})</span>
            </div>
            <div class="word-item-def">${track} · ${dt}</div>
          </div>`;
        })
        .join("");
    } catch (e) {
      if (e.message !== "AUTH_REQUIRED") $("history-list").innerHTML = `<div class="error-text">${e.message}</div>`;
    }
  }

  // 启动
  loadBootstrap();
})();
