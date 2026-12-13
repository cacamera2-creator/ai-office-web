/**
 * AI 비서실 — 웹 대시보드
 *
 * 탭 1 비서실 지시: 대상 선택 → 1회 질문 → 25초마다 signal 폴링 → 화면에 뜨면 즉시 ack
 * 탭 2 에이전트 채팅방: 28초마다 피드 동기화, 3인(나·피클 AI·메타 뮤즈) 말풍선,
 *                      '정리·되돌리기'는 화면에서만 동작
 *
 * 세션 토큰은 sessionStorage에만 둡니다 (localStorage 사용 안 함).
 */
(function () {
  "use strict";

  var cfg = window.AI_OFFICE_CONFIG || {};
  var RELAY_BASE_URL = String(cfg.RELAY_BASE_URL || "").trim().replace(/\/+$/, "");
  var GOOGLE_CLIENT_ID = String(cfg.GOOGLE_CLIENT_ID || "").trim();

  var STORAGE = {
    token: "ai_office_session_token",
    email: "ai_office_email",
    tab: "ai_office_tab",
    mode: "ai_office_meeting_mode",
    turns: "ai_office_meeting_turns"
  };

  var POLL_DESK_MS = 25000; // 비서실 지시: 25초
  var POLL_ROOM_MS = 28000; // 에이전트 채팅방: 28초
  var MEETING_TURNS = [4, 6, 8];
  var HEADER_RE = /^\[자동 회의\s*\d+\s*\/\s*\d+\]\s*(주제\s*[:：]\s*)?/;

  var SPEAKERS = {
    me: { label: "나", avatar: "나" },
    pickle: { label: "피클 AI", avatar: "피" },
    muse: { label: "메타 뮤즈", avatar: "뮤" }
  };
  var TARGET_LABEL = { muse: "메타 뮤즈", pickle: "피클 AI" };
  var TARGET_EMOJI = { muse: "🎧", pickle: "🥒" };

  var state = {
    items: [],
    email: "",
    tab: "desk",
    mode: "single",
    turns: 4,
    target: "muse",
    busy: false,
    clearedAt: null, // 화면에서만 정리한 시각(ms)
    timers: [],
    lastSignalKey: "",
    needsScroll: false
  };

  var dom = {};

  /* ------------------------------------------------------------ 유틸 */

  function AppError(message, kind, status) {
    var error = new Error(message);
    error.kind = kind || "unknown";
    error.status = status || 0;
    return error;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function formatTime(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    try {
      return date.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
    } catch (err) {
      return "";
    }
  }

  function stripMeetingHeader(text) {
    return String(text || "").replace(HEADER_RE, "").trim();
  }

  function isMeeting(item) {
    return !!(item.meeting_id && item.max_turns && item.max_turns > 1);
  }

  function isKickoff(item) {
    return isMeeting(item) && item.turn_index === 1;
  }

  function messageSpeaker(item) {
    if (item.source === "web") return "me";
    if (isKickoff(item)) return "me";
    return item.source === "pickle" ? "pickle" : "muse";
  }

  function replySpeaker(item) {
    return item.target === "pickle" ? "pickle" : "muse";
  }

  function meetingChip(item) {
    if (!isMeeting(item)) return null;
    return el("span", "meeting-chip", "회의 " + item.turn_index + "/" + item.max_turns);
  }

  function toast(message) {
    if (!dom.toast) return;
    dom.toast.textContent = message;
    dom.toast.hidden = false;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () {
      dom.toast.hidden = true;
    }, 2600);
  }

  /* ------------------------------------------------------------ 네트워크 */

  function api(path, options) {
    options = options || {};
    var method = options.method || "GET";
    var body = options.body;
    var useAuth = options.auth !== false;
    var handleAuth = options.handleAuth !== false;

    if (!RELAY_BASE_URL) {
      return Promise.reject(AppError("릴레이 서버 주소가 설정되지 않았어요.", "config"));
    }

    var headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    var token = sessionStorage.getItem(STORAGE.token);
    if (useAuth && token) headers.Authorization = "Bearer " + token;

    return fetch(RELAY_BASE_URL + path, {
      method: method,
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    })
      .catch(function () {
        throw AppError("릴레이 서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.", "network");
      })
      .then(function (response) {
        if (response.status === 401 && handleAuth) {
          signOut({ message: "로그인 시간이 끝났어요. 다시 로그인해 주세요." });
          throw AppError("로그인 시간이 끝났어요.", "unauthorized", 401);
        }
        return response.text().then(function (text) {
          var data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (err) {
              data = null;
            }
          }
          if (!response.ok) {
            var detail = data && data.detail;
            var message = typeof detail === "string" ? detail : "";
            if (!message) {
              message =
                response.status === 429
                  ? "요청이 너무 잦아요. 잠시 뒤 다시 시도해 주세요."
                  : "요청이 실패했어요 (" + response.status + ")";
            }
            throw AppError(message, "http", response.status);
          }
          return data;
        });
      });
  }

  /* ------------------------------------------------------------ 화면 전환 */

  function showLogin() {
    dom.loginView.hidden = false;
    dom.officeView.hidden = true;
    initGoogle();
  }

  function enterOffice(email) {
    state.email = email || "";
    dom.email.textContent = state.email;
    dom.loginView.hidden = true;
    dom.officeView.hidden = false;
    restorePreferences();
    switchTab(state.tab, { immediate: false });
    updateComposer();
    syncFeed({ force: true }).catch(function () {});
    startTimers();
  }

  function signOut(options) {
    options = options || {};
    stopTimers();
    sessionStorage.removeItem(STORAGE.token);
    sessionStorage.removeItem(STORAGE.email);
    state.items = [];
    state.lastSignalKey = "";
    state.clearedAt = null;
    dom.roomFeed.textContent = "";
    dom.deskList.textContent = "";
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try {
        window.google.accounts.id.disableAutoSelect();
      } catch (err) {
        /* 무시 */
      }
    }
    showLogin();
    if (options.message) setLoginStatus(options.message, "info");
  }

  function setLoginStatus(message, kind) {
    dom.loginStatus.textContent = message || "";
    dom.loginStatus.className = "login-status" + (kind === "info" ? " info" : "");
  }

  function showSetupNotice() {
    if (!dom.setupNotice) return;
    var problems = [];
    if (!RELAY_BASE_URL) problems.push("<code>RELAY_BASE_URL</code>");
    if (!GOOGLE_CLIENT_ID) problems.push("<code>GOOGLE_CLIENT_ID</code>");
    if (!problems.length) {
      dom.setupNotice.hidden = true;
      return;
    }
    dom.setupNotice.hidden = false;
    dom.setupNotice.innerHTML =
      "먼저 <code>config.js</code>에 " +
      problems.join(", ") +
      " 값을 채워 주세요. 릴레이 서버를 Render에 올린 뒤 그 주소와 Google 클라이언트 ID를 넣으면 로그인이 열립니다.";
  }

  /* ------------------------------------------------------------ Google 로그인 */

  var gsiAttempts = 0;

  function initGoogle() {
    showSetupNotice();
    if (!RELAY_BASE_URL || !GOOGLE_CLIENT_ID) {
      setLoginStatus("설정이 아직 비어 있어요.", "info");
      return;
    }
    if (!(window.google && window.google.accounts && window.google.accounts.id)) {
      gsiAttempts += 1;
      if (gsiAttempts > 40) {
        setLoginStatus("Google 로그인 스크립트를 불러오지 못했어요. 새로고침해 주세요.", "");
        return;
      }
      setTimeout(initGoogle, 250);
      return;
    }
    gsiAttempts = 0;
    window.google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      callback: onGoogleCredential,
      ux_mode: "popup",
      auto_select: false
    });
    dom.gsiButton.textContent = "";
    window.google.accounts.id.renderButton(dom.gsiButton, {
      type: "standard",
      theme: "outline",
      size: "large",
      shape: "pill",
      text: "signin_with",
      logo_alignment: "left",
      locale: "ko"
    });
  }

  function onGoogleCredential(response) {
    if (!response || !response.credential) {
      setLoginStatus("로그인 정보를 받지 못했어요. 다시 시도해 주세요.");
      return;
    }
    setLoginStatus("로그인 확인 중…", "info");
    api("/api/auth/google", {
      method: "POST",
      body: { credential: response.credential },
      auth: false,
      handleAuth: false
    })
      .then(function (data) {
        sessionStorage.setItem(STORAGE.token, data.token);
        sessionStorage.setItem(STORAGE.email, data.email || "");
        setLoginStatus("");
        enterOffice(data.email || "");
      })
      .catch(function (error) {
        if (error.status === 403) {
          setLoginStatus("이 계정은 허용 목록에 없어요. 관리자에게 계정 추가를 요청해 주세요.");
        } else if (error.status === 401) {
          setLoginStatus("Google 로그인을 확인하지 못했어요. 다시 시도해 주세요.");
        } else {
          setLoginStatus(error.message);
        }
      });
  }

  /* ------------------------------------------------------------ 폴링 */

  function startTimers() {
    stopTimers();
    state.timers.push(
      setInterval(function () {
        if (!document.hidden) tickDesk();
      }, POLL_DESK_MS)
    );
    state.timers.push(
      setInterval(function () {
        if (!document.hidden) syncFeed({}).catch(function () {});
      }, POLL_ROOM_MS)
    );
  }

  function stopTimers() {
    state.timers.forEach(function (timer) {
      clearInterval(timer);
    });
    state.timers = [];
  }

  /** 25초 폴링: signal만 가볍게 확인하고, 새 게 있으면 피드를 가져온다. */
  function tickDesk() {
    if (!sessionStorage.getItem(STORAGE.token)) return Promise.resolve();
    return api("/api/muse-chat/signal")
      .then(function (signal) {
        var key = [signal.pending, signal.unacked, signal.latest_id || ""].join("|");
        if (key === state.lastSignalKey) return null;
        state.lastSignalKey = key;
        return syncFeed({});
      })
      .catch(function () {
        /* 폴링 실패는 조용히 넘기고 다음 주기에 다시 */
      });
  }

  /** 28초(그리고 필요할 때) 피드 전체 동기화. */
  function syncFeed(options) {
    options = options || {};
    if (!sessionStorage.getItem(STORAGE.token)) return Promise.resolve();
    return api("/api/agent-chat/feed?limit=100&status_filter=all").then(function (data) {
      var items = (data && data.items) || [];
      state.items = items;
      renderDesk({ ack: state.tab === "desk" && !document.hidden });
      renderRoom(options.force);
      updateStatusLine();
    });
  }

  /* ------------------------------------------------------------ 비서실 지시 탭 */

  function deskItems() {
    return state.items
      .filter(function (item) {
        return !isMeeting(item);
      })
      .slice()
      .sort(function (a, b) {
        return String(b.created_at).localeCompare(String(a.created_at));
      });
  }

  function renderDesk(options) {
    options = options || {};
    var items = deskItems();
    var list = dom.deskList;
    list.textContent = "";

    if (!items.length) {
      var empty = el("div", "empty-state");
      empty.appendChild(el("span", "empty-emoji", "📮"));
      empty.appendChild(el("p", null, "아직 보낸 지시가 없어요."));
      list.appendChild(empty);
      return;
    }

    items.forEach(function (item) {
      var card = el("article", "desk-card" + (item.status === "pending" ? " is-waiting" : ""));
      var top = el("div", "desk-card-top");
      var target = item.target === "pickle" ? "pickle" : "muse";
      top.appendChild(el("span", "target-chip " + target, TARGET_EMOJI[target] + " " + TARGET_LABEL[target]));
      top.appendChild(el("span", null, formatTime(item.created_at)));
      card.appendChild(top);

      card.appendChild(el("p", "desk-question", item.message));

      if (item.status === "pending") {
        var waiting = el("div", "desk-waiting");
        waiting.appendChild(el("span", "dot-pulse"));
        waiting.appendChild(el("span", null, "답변을 기다리는 중"));
        card.appendChild(waiting);
      } else if (item.reply) {
        card.appendChild(el("p", "desk-answer", item.reply));
      }
      list.appendChild(card);
    });

    if (options.ack) ackDeskItems(items);
  }

  function ackDeskItems(items) {
    var ids = items
      .filter(function (item) {
        return item.status === "done" && !item.acked;
      })
      .map(function (item) {
        return item.id;
      });
    if (!ids.length) return;
    // 화면에 띄운 즉시 확인 처리
    ids.forEach(function (id) {
      var found = state.items.find(function (item) {
        return item.id === id;
      });
      if (found) found.acked = true;
    });
    api("/api/muse-chat/ack", { method: "POST", body: { ids: ids } }).catch(function () {});
  }

  /* ------------------------------------------------------------ 채팅방 탭 */

  function roomItems() {
    var cutoff = state.clearedAt;
    return state.items
      .filter(function (item) {
        if (!cutoff) return true;
        var created = Date.parse(item.created_at);
        return isNaN(created) ? true : created > cutoff;
      })
      .slice()
      .sort(function (a, b) {
        return String(a.created_at).localeCompare(String(b.created_at));
      });
  }

  function shouldStickToBottom() {
    var scroll = dom.roomScroll;
    if (!scroll) return true;
    return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
  }

  function scrollRoomToBottom() {
    if (!dom.roomScroll) return;
    dom.roomScroll.scrollTop = dom.roomScroll.scrollHeight;
  }

  function renderRoom(force) {
    var stick = force !== false && shouldStickToBottom();
    var items = roomItems();
    var feed = dom.roomFeed;
    feed.textContent = "";

    if (!items.length) {
      var empty = el("div", "empty-state");
      empty.appendChild(el("span", "empty-emoji", "💬"));
      empty.appendChild(
        el("p", null, state.clearedAt ? "화면을 정리했어요. '되돌리기'로 다시 볼 수 있어요." : "첫 질문을 보내면 대화가 시작돼요.")
      );
      feed.appendChild(empty);
      return;
    }

    items.forEach(function (item) {
      if (isMeeting(item) && item.turn_index > 1) {
        renderRelayBadge(feed, item);
      } else {
        var speaker = messageSpeaker(item);
        var text = isMeeting(item) ? stripMeetingHeader(item.message) : item.message;
        feed.appendChild(renderBubble(speaker, text, item));
      }

      if (item.reply) {
        feed.appendChild(
          renderBubble(replySpeaker(item), item.reply, item, { isReply: true })
        );
      } else if (item.status === "pending" && !(isMeeting(item) && item.turn_index > 1)) {
        var speakerTarget = replySpeaker(item);
        feed.appendChild(
          renderBubble(speakerTarget, "답변 준비 중…", item, { pending: true })
        );
      }
    });

    if (stick) scrollRoomToBottom();
  }

  function renderBubble(speakerKey, text, item, options) {
    options = options || {};
    var speaker = SPEAKERS[speakerKey] || SPEAKERS.muse;
    var row = el("div", "msg-row" + (speakerKey === "me" ? " right" : ""));

    var avatar = el("div", "avatar " + speakerKey, speaker.avatar);
    avatar.setAttribute("aria-hidden", "true");
    row.appendChild(avatar);

    var bodyWrap = el("div", "msg-body");
    var meta = el("div", "msg-meta");
    meta.appendChild(el("span", "msg-name", speaker.label));
    var stamp = formatTime(options.isReply ? item.replied_at : item.created_at);
    if (stamp) meta.appendChild(el("span", null, stamp));
    if (isMeeting(item) && !options.pending) {
      var chip = meetingChip(item);
      if (chip) meta.appendChild(chip);
    }
    bodyWrap.appendChild(meta);

    var bubble = el("div", "bubble " + speakerKey + (options.pending ? " pending" : ""), text);
    bodyWrap.appendChild(bubble);
    row.appendChild(bodyWrap);
    return row;
  }

  /** 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지로 접는다. */
  function renderRelayBadge(feed, item) {
    var target = item.target === "pickle" ? "pickle" : "muse";
    var label = TARGET_LABEL[target];
    var done = item.status === "done";
    var badge = el("div", "relay-badge" + (done ? " done" : ""));
    badge.appendChild(el("span", null, "🤝 회의 " + item.turn_index + "/" + item.max_turns));
    badge.appendChild(el("span", null, "·"));
    if (done) {
      badge.appendChild(el("span", null, label + " 답변 도착"));
    } else {
      badge.appendChild(el("span", "relay-wait", "⏳"));
      badge.appendChild(el("span", null, label + "에게 전달 중"));
    }
    feed.appendChild(badge);
  }

  function updateStatusLine() {
    var pending = state.items.filter(function (item) {
      return item.status === "pending";
    });
    var line = dom.statusLine;
    if (!line) return;
    if (!pending.length) {
      line.textContent = state.items.length ? "모든 답변이 도착했어요." : "";
      line.className = "status-line";
      return;
    }
    var latest = pending[pending.length - 1];
    line.textContent = isMeeting(latest)
      ? "다음 답변을 기다려요 · 회의 " + latest.turn_index + "/" + latest.max_turns
      : "다음 답변을 기다려요";
    line.className = "status-line waiting";
  }

  /* ------------------------------------------------------------ 입력 */

  function updateComposer() {
    var meeting = state.mode === "meeting";
    dom.pills.hidden = !meeting;
    Array.prototype.forEach.call(dom.modeButtons, function (button) {
      button.classList.toggle("on", button.dataset.mode === state.mode);
    });
    Array.prototype.forEach.call(dom.pills.querySelectorAll(".pill"), function (pill) {
      pill.classList.toggle("on", Number(pill.dataset.turns) === state.turns);
    });

    if (meeting) {
      dom.composerHint.textContent =
        "자동 회의 " + state.turns + "턴 — 메타 뮤즈와 피클 AI가 번갈아 " + state.turns + "번 답해요.";
      dom.roomInput.placeholder = "회의 주제를 적어주세요";
      dom.roomSend.textContent = "회의 시작";
    } else {
      dom.composerHint.textContent = "한 번 묻고 한 번 답해요. 답이 오면 이 방에 바로 붙어요.";
      dom.roomInput.placeholder = "메타 뮤즈에게 물어볼 내용";
      dom.roomSend.textContent = "전달";
    }
  }

  function autoGrow(textarea) {
    textarea.style.height = "auto";
    textarea.style.height = Math.min(textarea.scrollHeight, 200) + "px";
  }

  function setBusy(busy) {
    state.busy = busy;
    dom.roomSend.disabled = busy;
    dom.deskSend.disabled = busy;
  }

  function sendFromDesk(event) {
    event.preventDefault();
    var text = dom.deskInput.value.trim();
    if (!text || state.busy) return;
    setBusy(true);
    api("/api/muse-chat/send", {
      method: "POST",
      body: { message: text, target: state.target, meeting_turns: 1 }
    })
      .then(function () {
        dom.deskInput.value = "";
        autoGrow(dom.deskInput);
        return syncFeed({ force: false });
      })
      .then(function () {
        dom.tabDesk.scrollTop = 0;
      })
      .catch(function (error) {
        toast(error.message);
      })
      .then(function () {
        setBusy(false);
      });
  }

  function sendFromRoom() {
    var text = dom.roomInput.value.trim();
    if (!text || state.busy) return;
    var payload =
      state.mode === "meeting"
        ? { message: text, meeting_turns: state.turns }
        : { message: text, target: "muse", meeting_turns: 1 };

    setBusy(true);
    api("/api/muse-chat/send", { method: "POST", body: payload })
      .then(function () {
        dom.roomInput.value = "";
        autoGrow(dom.roomInput);
        state.needsScroll = true;
        return syncFeed({ force: true });
      })
      .then(function () {
        scrollRoomToBottom();
      })
      .catch(function (error) {
        toast(error.message);
      })
      .then(function () {
        setBusy(false);
      });
  }

  /* ------------------------------------------------------------ 탭 */

  function switchTab(tab, options) {
    options = options || {};
    state.tab = tab === "room" ? "room" : "desk";
    sessionStorage.setItem(STORAGE.tab, state.tab);
    dom.tabButtons.forEach(function (button) {
      var active = button.dataset.tab === state.tab;
      button.setAttribute("aria-selected", active ? "true" : "false");
    });
    dom.tabDesk.hidden = state.tab !== "desk";
    dom.tabRoom.hidden = state.tab !== "room";

    if (state.tab === "desk") {
      renderDesk({ ack: !document.hidden });
    } else {
      renderRoom(true);
      if (options.immediate !== false) {
        syncFeed({ force: true })
          .then(function () {
            scrollRoomToBottom();
          })
          .catch(function (error) {
            toast(error.message);
          });
      }
    }
  }

  function restorePreferences() {
    var savedTab = sessionStorage.getItem(STORAGE.tab);
    var savedMode = sessionStorage.getItem(STORAGE.mode);
    var savedTurns = Number(sessionStorage.getItem(STORAGE.turns));
    state.tab = savedTab === "room" ? "room" : "desk";
    state.mode = savedMode === "meeting" ? "meeting" : "single";
    state.turns = MEETING_TURNS.indexOf(savedTurns) >= 0 ? savedTurns : 4;
  }

  /* ------------------------------------------------------------ 이벤트 */

  function bindEvents() {
    dom.tabButtons.forEach(function (button) {
      button.addEventListener("click", function () {
        switchTab(button.dataset.tab);
      });
    });

    dom.modeButtons.forEach(function (button) {
      button.addEventListener("click", function () {
        state.mode = button.dataset.mode === "meeting" ? "meeting" : "single";
        sessionStorage.setItem(STORAGE.mode, state.mode);
        updateComposer();
      });
    });

    dom.pills.addEventListener("click", function (event) {
      var pill = event.target.closest(".pill");
      if (!pill) return;
      var turns = Number(pill.dataset.turns);
      if (MEETING_TURNS.indexOf(turns) < 0) return;
      state.turns = turns;
      sessionStorage.setItem(STORAGE.turns, String(turns));
      updateComposer();
    });

    dom.targetSegment.addEventListener("click", function (event) {
      var button = event.target.closest(".segment-button");
      if (!button) return;
      state.target = button.dataset.target === "pickle" ? "pickle" : "muse";
      Array.prototype.forEach.call(dom.targetSegment.querySelectorAll(".segment-button"), function (item) {
        item.classList.toggle("on", item.dataset.target === state.target);
      });
    });

    dom.deskForm.addEventListener("submit", sendFromDesk);
    dom.deskInput.addEventListener("input", function () {
      autoGrow(dom.deskInput);
    });

    dom.roomSend.addEventListener("click", sendFromRoom);
    dom.roomInput.addEventListener("input", function () {
      autoGrow(dom.roomInput);
    });
    [dom.roomInput, dom.deskInput].forEach(function (field) {
      field.addEventListener("keydown", function (event) {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        if (field === dom.roomInput) sendFromRoom();
        else dom.deskForm.requestSubmit ? dom.deskForm.requestSubmit() : sendFromDesk(event);
      });
    });

    dom.logoutButton.addEventListener("click", function () {
      signOut({ message: "로그아웃했어요." });
    });

    dom.tidyButton.addEventListener("click", function () {
      state.clearedAt = Date.now();
      dom.restoreButton.disabled = false;
      renderRoom(true);
      toast("화면에서만 정리했어요. 기록은 서버에 그대로 있어요.");
    });

    dom.restoreButton.addEventListener("click", function () {
      state.clearedAt = null;
      dom.restoreButton.disabled = true;
      renderRoom(true);
      scrollRoomToBottom();
    });

    document.addEventListener("visibilitychange", function () {
      if (document.hidden) return;
      if (!sessionStorage.getItem(STORAGE.token)) return;
      syncFeed({ force: false }).catch(function () {});
    });
  }

  /* ------------------------------------------------------------ 시작 */

  function cacheDom() {
    dom.loginView = document.getElementById("login-view");
    dom.officeView = document.getElementById("office-view");
    dom.gsiButton = document.getElementById("gsi-button");
    dom.loginStatus = document.getElementById("login-status");
    dom.setupNotice = document.getElementById("setup-notice");
    dom.email = document.getElementById("user-email");
    dom.logoutButton = document.getElementById("logout-button");
    dom.tabButtons = Array.prototype.slice.call(document.querySelectorAll(".tab"));
    dom.tabDesk = document.getElementById("tab-desk");
    dom.tabRoom = document.getElementById("tab-room");
    dom.deskForm = document.getElementById("desk-form");
    dom.deskInput = document.getElementById("desk-input");
    dom.deskSend = document.getElementById("desk-send");
    dom.deskList = document.getElementById("desk-list");
    dom.targetSegment = document.getElementById("target-segment");
    dom.roomScroll = document.getElementById("room-scroll");
    dom.roomFeed = document.getElementById("room-feed");
    dom.roomInput = document.getElementById("room-input");
    dom.roomSend = document.getElementById("room-send");
    dom.modeToggle = document.getElementById("mode-toggle");
    dom.modeButtons = Array.prototype.slice.call(document.querySelectorAll(".mode-button"));
    dom.pills = document.getElementById("turn-pills");
    dom.composerHint = document.getElementById("composer-hint");
    dom.statusLine = document.getElementById("status-line");
    dom.tidyButton = document.getElementById("tidy-button");
    dom.restoreButton = document.getElementById("restore-button");
    dom.toast = document.getElementById("toast");
  }

  function boot() {
    cacheDom();
    bindEvents();
    autoGrow(dom.roomInput);
    autoGrow(dom.deskInput);

    var token = sessionStorage.getItem(STORAGE.token);
    if (!token) {
      showLogin();
      return;
    }
    // 저장된 토큰이 아직 살아 있는지 조용히 확인
    enterOffice(sessionStorage.getItem(STORAGE.email) || "");
    api("/api/muse-chat/signal")
      .then(function () {
        /* 살아 있음 */
      })
      .catch(function (error) {
        if (error.kind === "invalid") return;
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
