'use strict';

/* ═══════════════════════════════════════════════════
   MDS인텔리전스 사전인터뷰 · 클라이언트 앱
═══════════════════════════════════════════════════ */

// config.js 에서 주입된 API 서버 주소 (없으면 같은 오리진 사용)
const API = (window.INTERVIEW_CONFIG && window.INTERVIEW_CONFIG.apiBase) || '';

// 미리보기 (사전인터뷰 관리 화면의 '지원자 화면' 탭이 ?preview=1 로 연다)
//   - 지원자 등록 · 시작 기록 · 영상 업로드를 하지 않는다 → 서버에 아무것도 남지 않는다
//   - 질문은 연 쪽(관리 화면 = 부모 창 또는 opener)이 postMessage 로 넘긴다. 못 받으면 예시 질문
//   - 카메라를 쓸 수 없으면(IMS 탭 안 = 보안 문맥 아님) 카메라 없이 화면만 진행한다
const PREVIEW = new URLSearchParams(location.search).get('preview') === '1';
const SAMPLE_QUESTIONS = [
    { id: 'sample-1', type: 'text', durationSec: 60,
      tts: '미리보기용 예시 질문입니다. 간단히 자기소개를 해 주세요.',
      display: '(예시 질문) 간단히 자기소개를 해 주세요.' }
];

const App = {
    /* ── State ──────────────────────────────────── */
    applicant:        null,   // { id, name, birthdate, phone }
    currentAttempt:   null,   // 현재 인터뷰 회차
    stream:           null,   // MediaStream
    recorder:         null,   // MediaRecorder
    chunks:           [],     // 녹화 청크
    ticker:           null,   // 카운트다운 interval
    testBlobUrl:      null,   // 테스트 blob URL

    // 음성 인식
    recognition:      null,   // SpeechRecognition 인스턴스
    currentText:      '',     // 인식 중 누적 텍스트
    transcripts:      {},     // { 1: '...', 2: '...' } 최종 전사

    // 질문 (서버에서 동적 로드)
    config:           null,   // { teamName, questionCount, mainNotices }
    qList:            null,   // 질문 배열 (resolved)
    previewQs:        null,   // 미리보기: 관리 화면이 넘겨 준 질문

    // 코드 문제 부정행위 방지 (2026-12-01): 화면 이탈·전체 화면 나감·복사 시도 등을 기록해 영상과 함께 올린다
    integrity:        {},     // { 질문번호: 요약 }
    guard:            null,   // 진행 중인 기록

    /* ── Init ───────────────────────────────────── */
    init() {
        this._bindAll();
        this._loadVoices();
        this._loadConfig();
        if (PREVIEW) this._initPreview();
    },

    /* ── 미리보기 ───────────────────────────────── */
    _initPreview() {
        document.body.classList.add('is-preview');
        const tag = document.createElement('div');
        tag.id = 'preview-tag';
        tag.className = 'preview-tag';
        tag.textContent = '미리보기 · 저장되지 않음';
        document.body.appendChild(tag);

        const openers = [window.parent !== window ? window.parent : null, window.opener].filter(Boolean);
        window.addEventListener('message', ev => {
            const d = ev.data;
            if (!d || d.type !== 'mds-pi-preview-questions' || !openers.includes(ev.source)) return;
            const qs = this._cleanQuestions(d.questions);
            if (!qs.length) return;
            this.previewQs = qs;
            // 이미 '저장'을 눌렀으면 받은 질문으로 다시 만든다 (인터뷰 진행 중이면 그대로)
            const onMain = document.getElementById('screen-main').classList.contains('active');
            if (this.applicant && onMain) { this.qList = qs; this._buildScreens(); this._previewMsg(); }
        });
        // 관리 화면에 '미리보기 지원 판' 임을 알리고 질문을 달라고 한다 (보내는 내용 없음)
        openers.forEach(w => { try { w.postMessage({ type: 'mds-pi-preview-ready' }, '*'); } catch {} });
    },

    _cleanQuestions(list) {
        if (!Array.isArray(list)) return [];
        const str = (v, n) => String(v == null ? '' : v).slice(0, n);
        return list.slice(0, 20).map((q, i) => {
            q = q || {};
            const dur = Math.max(10, Math.min(3600, parseInt(q.durationSec, 10) || 600));
            return q.type === 'code'
                ? { id: str(q.id || `q${i + 1}`, 50), type: 'code', tts: str(q.tts, 2000), durationSec: dur,
                    questionId: str(q.questionId, 100), title: str(q.title, 500), code: str(q.code, 20000) }
                : { id: str(q.id || `q${i + 1}`, 50), type: 'text', tts: str(q.tts, 2000), display: str(q.display, 2000), durationSec: dur };
        });
    },

    _previewMsg() {
        const msg = document.getElementById('save-msg');
        msg.textContent = this.previewQs
            ? `✓ 미리보기 — 저장하지 않았습니다 (질문 ${this.qList.length}개)`
            : '✓ 미리보기 — 저장하지 않았습니다 (예시 질문: 관리 화면에서 열면 실제 질문이 보입니다)';
        msg.className = 'save-msg ok';
    },

    _previewNoCam() {
        document.body.classList.add('preview-nocam');
        const tag = document.getElementById('preview-tag');
        if (tag) tag.textContent = '미리보기 · 저장되지 않음 · 카메라 없이 진행';
    },

    /* ── 공개 설정 로드 (페이지 초기화 시) ──────────── */
    _loadConfig() {
        fetch(`${API}/api/config`)
            .then(r => r.json())
            .then(data => {
                this.config = data;
                if (data.mainNotices && data.mainNotices.length) {
                    this._applyMainNotices(data.mainNotices);
                }
            })
            .catch(() => {});
    },

    _applyMainNotices(notices) {
        const box = document.getElementById('info-box');
        if (!box) return;
        box.innerHTML = notices.map(n => `<p>${n}</p>`).join('');
    },

    /* ── 질문 로드 (저장 성공 후) ──────────────────── */
    _loadQuestions(applicantId) {
        fetch(`${API}/api/questions?applicantId=${encodeURIComponent(applicantId)}`)
            .then(r => r.json())
            .then(data => {
                if (Array.isArray(data) && data.length) {
                    this.qList = data;
                    this._buildScreens();
                }
            })
            .catch(() => {});
    },

    /* ── 질문 화면 동적 생성 ─────────────────────── */
    _buildScreens() {
        // 이전에 생성된 화면 제거
        document.querySelectorAll('.screen.dyn-q').forEach(el => el.remove());

        const complete = document.getElementById('screen-complete');
        const total    = this.qList.length;
        const frag     = document.createDocumentFragment();

        for (let i = 1; i <= total; i++) {
            const q = this.qList[i - 1];

            // 질문 화면
            const qWrap = document.createElement('div');
            qWrap.innerHTML = q.type === 'code'
                ? this._codeScreenHtml(i, total, q)
                : this._textScreenHtml(i, total);
            const qScreen = qWrap.firstElementChild;
            qScreen.classList.add('dyn-q');
            frag.appendChild(qScreen);

            // 완료 대기 화면 (마지막 질문 제외)
            if (i < total) {
                const wWrap = document.createElement('div');
                wWrap.innerHTML = this._waitScreenHtml(i);
                const wScreen = wWrap.firstElementChild;
                wScreen.classList.add('dyn-q');
                frag.appendChild(wScreen);
            }
        }

        complete.parentNode.insertBefore(frag, complete);

        // 이벤트 바인딩
        for (let i = 1; i <= total; i++) {
            const doneBtn = document.getElementById(`btn-q${i}-done`);
            if (doneBtn) {
                const n = i;
                doneBtn.addEventListener('click', () => this.onQDone(n));
            }
            if (i < total) {
                const nextBtn = document.getElementById(`btn-next-q${i + 1}`);
                if (nextBtn) {
                    const n = i;
                    nextBtn.addEventListener('click', () => this.onQStart(n + 1));
                }
            }
        }
    },

    _escHtml(s) {
        return String(s || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    },

    _textScreenHtml(n, total) {
        return `<div id="screen-q${n}" class="screen">
  <div class="cam-wrap">
    <video id="vid-q${n}" autoplay muted playsinline webkit-playsinline></video>
    <div class="cam-overlay">
      <div class="q-badge">${n} / ${total}</div>
      <div id="q${n}-timer" class="timer">10:00</div>
      <p class="overlay-q" id="overlay-q${n}"></p>
      <div class="badge-row">
        <div class="rec-badge"><span class="rec-dot"></span>REC</div>
        <div id="sr-q${n}" class="sr-badge" style="display:none"><span class="sr-dot"></span>음성 인식 중</div>
      </div>
      <button id="btn-q${n}-done" class="btn btn-done">완료</button>
    </div>
  </div>
</div>`;
    },

    _codeScreenHtml(n, total, q) {
        return `<div id="screen-q${n}" class="screen screen-code-q">
  <div class="code-screen">
    <div class="code-header">
      <span class="code-badge">${n} / ${total}</span>
      <div id="q${n}-timer" class="timer">10:00</div>
    </div>
    <p class="code-title" id="q${n}-title">${this._escHtml(q.title)}</p>
    <div class="code-block" id="q${n}-codebox">
      <canvas id="q${n}-code" class="code-canvas" aria-label="분석할 코드"></canvas>
      <div id="q${n}-cover" class="code-cover" hidden>
        <p id="q${n}-cover-msg">코드를 보려면 전체 화면으로 돌아와 주세요.</p>
        <button type="button" id="q${n}-fs" class="btn btn-primary">전체 화면으로 계속</button>
      </div>
    </div>
    <p class="code-notice">이 문제는 전체 화면으로 진행합니다. 다른 창·탭으로 이동하거나 화면을 나가거나 복사를 시도하면 기록됩니다.</p>
    <div id="q${n}-warn" class="code-warn" hidden></div>
    <div class="code-footer">
      <div class="badge-row">
        <div class="rec-badge"><span class="rec-dot"></span>REC</div>
        <div id="sr-q${n}" class="sr-badge" style="display:none"><span class="sr-dot"></span>음성 인식 중</div>
      </div>
      <button id="btn-q${n}-done" class="btn btn-done">완료</button>
    </div>
  </div>
  <video id="vid-q${n}" autoplay muted playsinline webkit-playsinline class="q3-pip"></video>
</div>`;
    },

    /* ── 코드 문제: 코드를 글자가 아니라 그림(canvas)으로 그린다 — 선택·복사·끌기가 되지 않게 ── */
    _drawCode(n) {
        const q = this.qList && this.qList[n - 1];
        const cv = document.getElementById(`q${n}-code`);
        const box = document.getElementById(`q${n}-codebox`);
        if (!q || !cv || !box) return;
        const lines = String(q.code || '').replace(/\r/g, '').replace(/\t/g, '    ').split('\n');
        const fs = Math.max(12, Math.min(15, window.innerWidth * 0.028));
        const lh = Math.round(fs * 1.75);
        const font = `${fs}px Consolas, "Courier New", Menlo, monospace`;
        const ctx = cv.getContext('2d');
        ctx.font = font;
        const pad = 2;
        const textW = Math.ceil(Math.max(0, ...lines.map(l => ctx.measureText(l).width)));
        const boxW = Math.max(100, box.clientWidth - 32);
        const w = Math.max(boxW, textW + pad * 2);
        const h = lines.length * lh + pad * 2;
        const dpr = window.devicePixelRatio || 1;
        cv.width = Math.ceil(w * dpr);
        cv.height = Math.ceil(h * dpr);
        cv.style.width = w + 'px';
        cv.style.height = h + 'px';
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.font = font;
        ctx.fillStyle = '#80cbc4';
        ctx.textBaseline = 'middle';
        lines.forEach((l, i) => ctx.fillText(l, pad, pad + i * lh + lh / 2));
    },

    /* ── 코드 문제: 부정행위 방지 기록 ───────────────
       전체 화면 요구 · 다른 창/탭 이동(이탈) 시간 · 전체 화면 나감 · 복사/잘라내기/붙여넣기/우클릭/끌기 시도 ·
       캡처·인쇄·개발자 도구 키 · 창 크기 줄임. 이탈 중엔 코드를 가린다. 막을 수 없는 것(휴대폰 촬영)은 영상 분석으로 본다 */
    _guardStart(n) {
        this._guardStop();
        const q = this.qList[n - 1];
        const t0 = performance.now();
        const g = this.guard = {
            n, questionId: q.questionId || '', startedAt: new Date().toISOString(),
            fullscreen: 'unsupported', awayCount: 0, awayMs: 0, longestAwayMs: 0, fsExits: 0,
            copyAttempts: 0, pasteAttempts: 0, contextMenus: 0, dragAttempts: 0, captureKeys: 0, printAttempts: 0, devtoolsKeys: 0, resizes: 0,
            events: [], awayAt: 0, offs: []
        };
        const now = () => Math.round((performance.now() - t0) / 100) / 10;
        const log = (type, extra) => { if (g.events.length < 300) g.events.push(Object.assign({ t: now(), type }, extra || {})); };
        g.log = log;
        const screen = document.getElementById(`screen-q${n}`);
        const cover = document.getElementById(`q${n}-cover`);
        const coverMsg = document.getElementById(`q${n}-cover-msg`);
        const warn = document.getElementById(`q${n}-warn`);
        const fsBtn = document.getElementById(`q${n}-fs`);
        const fsOk = !!(document.fullscreenEnabled && document.documentElement.requestFullscreen);
        const isFs = () => !!document.fullscreenElement;
        const showWarn = (msg) => {
            if (!warn) return;
            warn.textContent = msg;
            warn.hidden = false;
            clearTimeout(g.warnT);
            g.warnT = setTimeout(() => { warn.hidden = true; }, 6000);
        };
        const cover_ = (on, msg) => {
            if (!cover) return;
            cover.hidden = !on;
            if (msg && coverMsg) coverMsg.textContent = msg;
            if (fsBtn) fsBtn.hidden = !(fsOk && !isFs());
            if (screen) screen.classList.toggle('code-hidden', on);
        };
        const awayStart = (why) => {
            if (g.awayAt || !g.armed) return; // 카메라 준비(권한 창) 전에는 세지 않는다
            g.awayAt = performance.now();
            g.awayCount++;
            log('away', { why });
            cover_(true, '다른 창·탭으로 이동한 것이 기록되었습니다. 이 화면으로 돌아오면 다시 보입니다.');
        };
        const awayEnd = () => {
            if (!g.awayAt || document.hidden || !document.hasFocus()) return;
            const ms = performance.now() - g.awayAt;
            g.awayAt = 0;
            g.awayMs += ms;
            g.longestAwayMs = Math.max(g.longestAwayMs, ms);
            log('back', { dur: Math.round(ms / 100) / 10 });
            if (fsOk && !isFs()) cover_(true, '코드를 보려면 전체 화면으로 돌아와 주세요.');
            else cover_(false);
            showWarn(`화면 이탈이 기록되었습니다 (${g.awayCount}회, 이번 ${Math.round(ms / 1000)}초).`);
        };
        const on = (target, ev, fn, opt) => { target.addEventListener(ev, fn, opt); g.offs.push(() => target.removeEventListener(ev, fn, opt)); };
        on(document, 'visibilitychange', () => (document.hidden ? awayStart('tab') : awayEnd()));
        on(window, 'blur', () => awayStart('window'));
        on(window, 'focus', () => awayEnd());
        on(document, 'fullscreenchange', () => {
            if (isFs()) { log('fullscreen-on'); if (!g.awayAt) cover_(false); return; }
            g.fsExits++;
            log('fullscreen-off');
            cover_(true, '전체 화면을 나가면 코드가 가려집니다. 전체 화면 나감이 기록되었습니다.');
        });
        const block = (counter, type) => (e) => { e.preventDefault(); g[counter]++; log(type); showWarn('이 화면에서는 복사·붙여넣기·우클릭을 할 수 없으며 시도가 기록됩니다.'); };
        on(document, 'copy', block('copyAttempts', 'copy'));
        on(document, 'cut', block('copyAttempts', 'cut'));
        on(document, 'paste', block('pasteAttempts', 'paste'));
        on(document, 'contextmenu', block('contextMenus', 'contextmenu'));
        on(document, 'dragstart', block('dragAttempts', 'drag'));
        on(document, 'selectstart', (e) => e.preventDefault());
        on(document, 'keydown', (e) => {
            const k = String(e.key || '').toLowerCase();
            const mod = e.ctrlKey || e.metaKey;
            if (k === 'printscreen' || (e.metaKey && e.shiftKey && (k === 's' || k === '3' || k === '4' || k === '5'))) { g.captureKeys++; log('capture-key', { key: e.key }); showWarn('화면 캡처 시도가 기록되었습니다.'); }
            else if (mod && k === 'p') { e.preventDefault(); g.printAttempts++; log('print'); }
            else if (k === 'f12' || (mod && e.shiftKey && (k === 'i' || k === 'j' || k === 'c')) || (e.metaKey && e.altKey && k === 'i')) { e.preventDefault(); g.devtoolsKeys++; log('devtools-key'); }
            else if (mod && (k === 'c' || k === 'x' || k === 'a')) { e.preventDefault(); g.copyAttempts++; log('copy-key', { key: k }); }
            else if (mod && k === 'v') { g.pasteAttempts++; log('paste-key'); }
        });
        on(document, 'keyup', (e) => { if (String(e.key || '').toLowerCase() === 'printscreen') { g.captureKeys++; log('capture-key', { key: 'PrintScreen' }); showWarn('화면 캡처 시도가 기록되었습니다.'); } });
        on(window, 'beforeprint', () => { g.printAttempts++; log('print'); cover_(true, '인쇄는 할 수 없습니다.'); });
        on(window, 'afterprint', () => cover_(false));
        let base = { w: window.innerWidth, h: window.innerHeight };
        let rt = null;
        on(window, 'resize', () => {
            clearTimeout(rt);
            rt = setTimeout(() => {
                this._drawCode(n);
                const w = window.innerWidth, h = window.innerHeight;
                if (!isFs() && (w < base.w * 0.75 || h < base.h * 0.75)) { g.resizes++; log('resize', { w, h }); }
                base = { w: Math.max(base.w, w), h: Math.max(base.h, h) };
            }, 300);
        });
        if (fsBtn) fsBtn.onclick = () => { document.documentElement.requestFullscreen({ navigationUI: 'hide' }).then(() => cover_(false)).catch(() => {}); };
        // 전체 화면 (이 함수는 '다음' 버튼 누름 안에서 바로 불린다 — 브라우저가 사용자 동작 안에서만 허락함)
        if (fsOk) {
            g.fullscreen = 'asked';
            document.documentElement.requestFullscreen({ navigationUI: 'hide' })
                .then(() => { g.fullscreen = 'yes'; })
                .catch(() => { g.fullscreen = 'denied'; log('fullscreen-denied'); });
        } else log('fullscreen-unsupported');
        if (screen) screen.classList.add('guarded');
    },

    /** 기록 끝 → 요약 (영상과 함께 올림) */
    _guardStop() {
        const g = this.guard;
        if (!g) return null;
        this.guard = null;
        if (g.awayAt) { const ms = performance.now() - g.awayAt; g.awayMs += ms; g.longestAwayMs = Math.max(g.longestAwayMs, ms); g.awayAt = 0; }
        g.offs.forEach(f => f());
        clearTimeout(g.warnT);
        const screen = document.getElementById(`screen-q${g.n}`);
        if (screen) screen.classList.remove('guarded', 'code-hidden');
        const r = (ms) => Math.round(ms / 100) / 10;
        const out = {
            v: 1, question: g.n, questionId: g.questionId, startedAt: g.startedAt, endedAt: new Date().toISOString(),
            fullscreen: g.fullscreen, awayCount: g.awayCount, awaySec: r(g.awayMs), longestAwaySec: r(g.longestAwayMs), fsExits: g.fsExits,
            copyAttempts: g.copyAttempts, pasteAttempts: g.pasteAttempts, contextMenus: g.contextMenus, dragAttempts: g.dragAttempts,
            captureKeys: g.captureKeys, printAttempts: g.printAttempts, devtoolsKeys: g.devtoolsKeys, resizes: g.resizes,
            userAgent: navigator.userAgent.slice(0, 200), events: g.events
        };
        this.integrity[g.n] = out;
        this._fsReturnUpdate();
        return out;
    },

    _waitScreenHtml(n) {
        const ords = ['첫', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉', '열'];
        const ord  = ords[n - 1] || String(n);
        return `<div id="screen-q${n}-done" class="screen dark-center">
  <div class="msg-card">
    <div class="icon-big">✓</div>
    <h2>${ord} 번째 답변 완료</h2>
    <p>준비가 되셨으면 다음 항목을 위하여<br>다음 버튼을 눌러주세요.</p>
    <div id="up-status-${n}" class="up-status">업로드 중...</div>
    <button id="btn-next-q${n + 1}" class="btn btn-primary">다음 →</button>
  </div>
</div>`;
    },

    /* ── Screen switcher ────────────────────────── */
    show(name) {
        document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
        document.getElementById('screen-' + name).classList.add('active');
    },

    /* ── TTS ────────────────────────────────────── */
    _voices: [],
    _loadVoices() {
        if (!('speechSynthesis' in window)) return;
        const load = () => { this._voices = speechSynthesis.getVoices(); };
        load();
        speechSynthesis.addEventListener('voiceschanged', load);
    },

    speak(text) {
        return new Promise(resolve => {
            if (!('speechSynthesis' in window)) return resolve();
            speechSynthesis.cancel();
            const u = new SpeechSynthesisUtterance(text);
            u.lang   = 'ko-KR';
            u.rate   = 0.88;
            u.pitch  = 1;
            u.volume = 1;
            const ko = this._voices.find(v => v.lang.startsWith('ko'));
            if (ko) u.voice = ko;
            u.onend  = resolve;
            u.onerror = resolve;
            speechSynthesis.speak(u);
        });
    },

    /* ── Camera / Mic ───────────────────────────── */
    async getStream() {
        this._releaseStream();
        if (PREVIEW) {
            // 미리보기: 카메라를 못 쓰면(IMS 탭 안 등) 카메라 없이 진행한다
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { this._previewNoCam(); return null; }
            try {
                this.stream = await navigator.mediaDevices.getUserMedia({
                    video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
                    audio: { echoCancellation: true, noiseSuppression: true }
                });
                return this.stream;
            } catch (err) { console.warn('미리보기: 카메라 없이 진행', err && err.name); this._previewNoCam(); return null; }
        }
        const s = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: { echoCancellation: true, noiseSuppression: true }
        });
        this.stream = s;
        return s;
    },

    _releaseStream() {
        if (this.stream) {
            this.stream.getTracks().forEach(t => t.stop());
            this.stream = null;
        }
    },

    /* ── MediaRecorder ──────────────────────────── */
    _mimeType() {
        // Windows 10 호환: MP4(H.264)를 최우선으로 시도
        const list = [
            'video/mp4;codecs=h264,aac',
            'video/mp4;codecs=h264',
            'video/mp4',
            'video/webm;codecs=vp9,opus',
            'video/webm;codecs=vp8,opus',
            'video/webm',
        ];
        if (typeof MediaRecorder === 'undefined') return '';
        return list.find(t => MediaRecorder.isTypeSupported(t)) || '';
    },

    startRec(stream) {
        this.chunks = [];
        if (!stream) { this.recorder = null; return; }   // 미리보기 · 카메라 없음
        const mime = this._mimeType();
        this.recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
        this.recorder.ondataavailable = e => {
            if (e.data && e.data.size > 0) this.chunks.push(e.data);
        };
        this.recorder.start(1000);
    },

    stopRec() {
        return new Promise(resolve => {
            const mime = this._mimeType() || 'video/mp4';
            if (!this.recorder || this.recorder.state === 'inactive') {
                return resolve(new Blob(this.chunks, { type: mime }));
            }
            const finish = () => resolve(new Blob(this.chunks, { type: mime }));
            const guard = setTimeout(finish, 5000);   // onstop 미발생 대비
            this.recorder.onstop = () => { clearTimeout(guard); finish(); };
            this.recorder.stop();
        });
    },

    /* ── 음성 인식 (SpeechRecognition) ─────────── */
    startTranscription(srBadgeId) {
        const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SR) return;

        this.currentText = '';
        const rec = new SR();
        rec.lang             = 'ko-KR';
        rec.continuous       = true;
        rec.interimResults   = false;
        rec.maxAlternatives  = 1;

        rec.onresult = e => {
            for (let i = e.resultIndex; i < e.results.length; i++) {
                if (e.results[i].isFinal) {
                    this.currentText += e.results[i][0].transcript;
                }
            }
        };

        rec.onerror = e => {
            if (e.error !== 'no-speech' && e.error !== 'aborted') {
                console.warn('음성 인식 오류:', e.error);
            }
        };

        // 음성 인식은 침묵 감지 시 자동 종료 → 다시 시작
        rec.onend = () => {
            if (this.recognition === rec &&
                this.recorder && this.recorder.state === 'recording') {
                setTimeout(() => {
                    try { rec.start(); } catch {}
                }, 150);
            }
        };

        this.recognition = rec;
        try {
            rec.start();
            if (srBadgeId) document.getElementById(srBadgeId).style.display = 'flex';
        } catch (err) {
            console.warn('음성 인식 시작 불가:', err);
            this.recognition = null;
        }
    },

    stopTranscription(srBadgeId) {
        const rec = this.recognition;
        this.recognition = null;        // onend 재시작 방지
        if (rec) { try { rec.abort(); } catch {} }
        if (srBadgeId) document.getElementById(srBadgeId).style.display = 'none';
        const text = this.currentText.trim();
        this.currentText = '';
        return text;
    },

    /* ── Countdown ──────────────────────────────── */
    _stopTicker() {
        if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
    },

    countdown(seconds, onTick, onDone) {
        let rem = seconds;
        onTick(rem);
        this.ticker = setInterval(() => {
            rem--;
            onTick(rem);
            if (rem <= 0) { this._stopTicker(); onDone(); }
        }, 1000);
    },

    fmt(s) {
        return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    },

    /* ── Upload ─────────────────────────────────── */
    upload(blob, qNum, transcript, onProgress) {
        if (PREVIEW) {   // 미리보기: 올리지 않는다
            if (onProgress) onProgress(1);
            return Promise.resolve({ success: true, preview: true });
        }
        const { name, birthdate, phone, id } = this.applicant;
        const raw  = `${name}_${birthdate}_${phone}`;
        const safe = raw.replace(/[^\w가-힣]/g, '_');
        const ext  = blob.type.includes('mp4') ? 'mp4' : 'webm';
        const file = `${safe}_Q${qNum}.${ext}`;

        const fd = new FormData();
        fd.append('transcript', transcript || '');
        if (this.integrity[qNum]) fd.append('integrity', JSON.stringify(this.integrity[qNum]));
        fd.append('video',      blob, file);

        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.timeout = 600000;   // 10분 타임아웃

            const qs = new URLSearchParams({
                prefix:      safe,
                question:    qNum,
                applicantId: id,
                name:        name,
                birthdate:   birthdate,
                phone:       phone
            });
            if (this.currentAttempt) {
                qs.set('attempt', this.currentAttempt);
            }
            const qDef = this.qList && this.qList[qNum - 1];
            if (qDef && qDef.type === 'code' && qDef.questionId) {
                qs.set('questionId', qDef.questionId);
            }
            xhr.open('POST', `${API}/api/upload?` + qs);

            if (onProgress) {
                xhr.upload.onprogress = e => {
                    if (e.lengthComputable) onProgress(e.loaded / e.total);
                };
            }
            xhr.onload    = () => {
                try { resolve(JSON.parse(xhr.responseText)); }
                catch { reject(new Error('응답 파싱 실패')); }
            };
            xhr.onerror   = () => reject(new Error('네트워크 오류'));
            xhr.ontimeout = () => reject(new Error('업로드 시간 초과'));
            xhr.send(fd);
        });
    },

    /* ── Camera error ───────────────────────────── */
    _camErr(err) {
        const n = err.name || '';
        if (n === 'NotAllowedError' || n === 'PermissionDeniedError') {
            alert('카메라와 마이크 접근 권한이 필요합니다.\n브라우저 설정에서 이 사이트의 카메라/마이크 권한을 허용해주세요.');
        } else if (n === 'NotFoundError') {
            alert('카메라 또는 마이크를 찾을 수 없습니다.\n장치가 연결되어 있는지 확인해주세요.');
        } else {
            alert('카메라/마이크를 시작할 수 없습니다.\n오류: ' + err.message);
        }
    },

    /* ══════════════════════════════════════════════
       HANDLERS
    ══════════════════════════════════════════════ */

    /* ── 저장 ──────────────────────────────────── */
    async onSave() {
        const name      = document.getElementById('inp-name').value.trim();
        const birthdate = document.getElementById('inp-birth').value.trim();
        const phone     = document.getElementById('inp-phone').value.trim();

        if (!name || !birthdate || !phone) {
            alert('이름, 생년월일, 전화번호를 모두 입력해주세요.');
            return;
        }

        if (PREVIEW) {   // 미리보기: 서버에 등록하지 않는다
            this.applicant      = { id: 'preview', name, birthdate, phone };
            this.currentAttempt = null;
            this.transcripts    = {};
            this.qList          = this.previewQs || SAMPLE_QUESTIONS;
            this._buildScreens();
            this._previewMsg();
            return;
        }

        const msg = document.getElementById('save-msg');
        msg.textContent = '저장 중...';
        msg.className   = 'save-msg ing';

        try {
            const res  = await fetch(`${API}/api/applicant`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({ name, birthdate, phone })
            });
            const data = await res.json();

            if (data.success) {
                this.applicant       = { id: data.id, name, birthdate, phone };
                this.currentAttempt  = null;
                this.transcripts     = {};
                this._loadQuestions(data.id);
                msg.textContent = '✓ 저장되었습니다.';
                msg.className   = 'save-msg ok';
            } else {
                throw new Error(data.error || '저장 실패');
            }
        } catch (err) {
            msg.textContent = '저장 실패: ' + err.message;
            msg.className   = 'save-msg err';
        }
    },

    /* ── 테스트 시작 ────────────────────────────── */
    async onTest() {
        try {
            const stream = await this.getStream();
            document.getElementById('vid-test-live').srcObject = stream;
            this.show('test');
            this.startRec(stream);

            const el = document.getElementById('test-count');
            this.speak('10초간 테스트 중 입니다. 카메라와 마이크를 테스트 해보세요');
            this.countdown(
                10,
                rem => { el.textContent = rem; },
                ()  => this._finishTest()
            );
        } catch (err) { this._camErr(err); }
    },

    async _finishTest() {
        const blob = await this.stopRec();
        this._releaseStream();

        if (this.testBlobUrl) URL.revokeObjectURL(this.testBlobUrl);
        this.testBlobUrl = URL.createObjectURL(blob);

        const pbVid = document.getElementById('vid-test-pb');
        pbVid.src = this.testBlobUrl;

        document.getElementById('play-overlay').style.display = 'flex';
        document.getElementById('play-after').style.display   = 'none';
        if (PREVIEW && !blob.size) {   // 미리보기 · 카메라 없음: 재생할 것이 없으니 바로 다음 버튼
            document.getElementById('play-overlay').style.display = 'none';
            document.getElementById('play-after').style.display   = 'flex';
        }

        this.show('test-play');
    },

    onPlayTest() {
        document.getElementById('play-overlay').style.display = 'none';
        document.getElementById('vid-test-pb').play();
    },

    onReplay() {
        const vid = document.getElementById('vid-test-pb');
        document.getElementById('play-after').style.display = 'none';
        vid.currentTime = 0;
        vid.play();
    },

    _clearTestBlob() {
        if (this.testBlobUrl) { URL.revokeObjectURL(this.testBlobUrl); this.testBlobUrl = null; }
        document.getElementById('vid-test-pb').src = '';
    },

    onBackMain() {   // 테스트 재생 화면 → 인터뷰 시작 (전체 화면 안내 먼저)
        if (!this._startCheck()) return;
        this._clearTestBlob();
        this.onStartNotice();
    },

    onRetest() {     // 테스트 재생 화면 → 테스트 다시하기
        this._clearTestBlob();
        this.onTest();
    },

    /* ── 인터뷰 시작 ────────────────────────────── */
    _startCheck() {
        if (!document.getElementById('chk-consent').checked) {
            alert('개인정보 수집 · 이용에 동의해주세요.');
            return false;
        }
        if (!document.getElementById('chk-consent-bio').checked) {
            alert('생체정보 수집 · 이용에 동의해주세요.');
            return false;
        }
        if (!this.applicant) {
            alert('이름, 생년월일, 전화번호를 입력해주세요.');
            return false;
        }
        if (!this.qList || this.qList.length === 0) {
            alert('질문 데이터를 불러오는 중입니다. 잠시 후 다시 시도해주세요.');
            return false;
        }
        return true;
    },

    /* ── 전체 화면 (2026-12-01) ──────────────────────
       '인터뷰 시작' → 전체 화면 진행 안내 창 → [확인하고 시작] 을 누르면 그 누름 안에서 전체 화면으로 바꾸고 시작.
       (브라우저는 사용자가 누른 순간에만 전체 화면을 허락한다.) 인터뷰 중 전체 화면을 나가면 '전체 화면으로 돌아가기' 버튼.
       지원하지 않는 기기(아이폰 사파리 등)는 안내만 하고 지금 화면으로 진행. 끝나면 전체 화면을 푼다. */
    _fsSupported() {
        return !!(document.fullscreenEnabled && document.documentElement.requestFullscreen);
    },
    _enterFs() {
        if (!this._fsSupported() || document.fullscreenElement) return Promise.resolve(!!document.fullscreenElement);
        return document.documentElement.requestFullscreen({ navigationUI: 'hide' }).then(() => true, () => false);
    },
    _exitFs() {
        this.inInterview = false;
        this._fsReturnUpdate();
        if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
    },
    _fsReturnUpdate() {
        let b = document.getElementById('fs-return');
        const need = this.inInterview && !this.guard && this._fsSupported() && !document.fullscreenElement;   // 코드 문제 중엔 그 화면 덮개의 버튼
        if (!need) { if (b) b.hidden = true; return; }
        if (!b) {
            b = document.createElement('button');
            b.id = 'fs-return';
            b.type = 'button';
            b.className = 'fs-return';
            b.textContent = '⛶ 전체 화면으로 돌아가기';
            b.addEventListener('click', () => this._enterFs());
            document.body.appendChild(b);
        }
        b.hidden = false;
    },

    onStartNotice() {
        if (!this._startCheck()) return;
        const old = document.getElementById('fs-notice');
        if (old) old.remove();
        const ok = this._fsSupported();
        const wrap = document.createElement('div');
        wrap.id = 'fs-notice';
        wrap.className = 'fs-notice';
        wrap.setAttribute('role', 'dialog');
        wrap.setAttribute('aria-modal', 'true');
        wrap.innerHTML = `<div class="fs-card">
  <div class="fs-icon">⛶</div>
  <h2>전체 화면으로 진행합니다</h2>
  <ul>
    <li>[확인하고 시작] 을 누르면 화면이 <strong>전체 화면</strong>으로 바뀌고 인터뷰가 바로 시작됩니다.</li>
    <li>인터뷰 중에는 다른 창·탭으로 이동하거나 전체 화면을 나가지 마세요. <strong>코드 문제에서는 이동·전체 화면 나감·복사 시도가 기록</strong>되고, 전체 화면이 아니면 코드가 가려집니다.</li>
    <li>실수로 나갔다면 화면의 '전체 화면으로 돌아가기' 버튼을 누르세요.</li>
  </ul>
  ${ok ? '' : '<p class="fs-warn">이 기기·브라우저는 전체 화면을 지원하지 않아 지금 화면 그대로 진행합니다. 가능하면 PC 의 크롬·엣지를 사용해 주세요.</p>'}
  <div class="fs-btns">
    <button type="button" class="btn btn-outline" id="fs-cancel">취소</button>
    <button type="button" class="btn btn-primary" id="fs-ok">확인하고 시작</button>
  </div>
</div>`;
        document.body.appendChild(wrap);
        const close = () => { document.removeEventListener('keydown', onKey, true); wrap.remove(); };
        const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
        document.addEventListener('keydown', onKey, true);
        wrap.querySelector('#fs-cancel').addEventListener('click', close);
        wrap.querySelector('#fs-ok').addEventListener('click', () => {
            close();
            this.inInterview = true;
            this._enterFs().then(() => this._fsReturnUpdate());   // 누름 안에서 바로 요청
            this.onStart();
        });
        setTimeout(() => { const b = wrap.querySelector('#fs-ok'); if (b) b.focus(); }, 0);
    },

    async onStart() {
        if (!this._startCheck()) return;

        // 시작 횟수 서버 기록 (미리보기는 기록하지 않음)
        const { name, birthdate, phone, id } = this.applicant;
        this.currentAttempt = null;
        if (!PREVIEW) try {
            const startRes = await fetch(`${API}/api/start`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({ applicantId: id, name, birthdate, phone })
            });
            if (startRes.ok) {
                const startData = await startRes.json();
                if (startData && startData.attempt) {
                    this.currentAttempt = startData.attempt;
                }
            }
        } catch {}

        await this.onQStart(1);
    },

    /* ── 질문 n 시작 ────────────────────────────── */
    async onQStart(n) {
        const q        = this.qList[n - 1];
        const prevNext = n > 1 ? document.getElementById(`btn-next-q${n}`) : null;
        if (prevNext) prevNext.disabled = true;
        // 코드 문제: 버튼 누름 안에서 바로 전체 화면 · 기록 시작 (기다린 뒤에는 브라우저가 전체 화면을 막는다)
        if (q.type === 'code') this._guardStart(n);

        try {
            const stream = await this.getStream();
            document.getElementById(`vid-q${n}`).srcObject = stream;
            this.show(`q${n}`);
            if (q.type === 'code') {
                this._drawCode(n);
                if (this.guard) this.guard.armed = true;
            }
            this.startRec(stream);

            if (q.type === 'text') {
                const ov = document.getElementById(`overlay-q${n}`);
                if (ov) ov.textContent = q.display || '';
            }

            const timerEl = document.getElementById(`q${n}-timer`);
            const dur     = q.durationSec || 600;
            this.countdown(
                dur,
                rem => {
                    timerEl.textContent = this.fmt(rem);
                    timerEl.className   = rem <= 30 ? 'timer danger'
                                        : rem <= 60 ? 'timer warn' : 'timer';
                },
                () => this.onQDone(n)
            );

            // TTS 종료 후 음성 인식 시작 (TTS 음성이 인식되지 않도록)
            this.speak(q.tts || '')
                .then(() => this.startTranscription(`sr-q${n}`));
        } catch (err) {
            if (q.type === 'code') { this._guardStop(); delete this.integrity[n]; }
            if (prevNext) prevNext.disabled = false;
            if (n === 1) this._exitFs();   // 시작 못 함 → 전체 화면 풂
            this._camErr(err);
        }
    },

    /* ── 질문 n 완료 ────────────────────────────── */
    async onQDone(n) {
        this._stopTicker();
        if (this.guard && this.guard.n === n) this._guardStop();
        const doneBtn = document.getElementById(`btn-q${n}-done`);
        if (doneBtn) doneBtn.disabled = true;

        const text  = this.stopTranscription(`sr-q${n}`);
        this.transcripts[n] = text;

        const total  = this.qList.length;
        const isLast = (n === total);

        if (isLast) {
            // 완료 화면 먼저 표시 후 업로드
            this.show('complete');
            this._exitFs();
            const st      = document.getElementById('up-status-final');
            const exitBtn = document.getElementById('btn-exit');
            st.textContent   = '영상을 업로드 중입니다...';
            st.className     = 'up-status';
            exitBtn.disabled = true;

            const blob = await this.stopRec();
            this._releaseStream();

            const q        = this.qList[n - 1];
            const qPrefix  = (q.type === 'code' && q.questionId)
                ? `[문제: ${q.questionId}] ${q.title}\n\n`
                : '';

            this.upload(blob, n, qPrefix + text, p => {
                st.textContent = `업로드 중... ${Math.round(p * 100)}%`;
            }).then(r => {
                st.textContent = (r && r.preview)
                    ? '✓ 미리보기 끝 — 영상은 업로드하지 않았습니다.'
                    : (r && r.success)
                    ? '✓ 모든 영상이 성공적으로 업로드되었습니다.'
                    : '업로드 실패. 관리자에게 문의해주세요.';
                st.className = (r && r.success) ? 'up-status ok' : 'up-status err';
            }).catch(() => {
                st.textContent = '업로드 실패. 관리자에게 문의해주세요.';
                st.className   = 'up-status err';
            }).finally(() => {
                exitBtn.disabled = false;
            });
        } else {
            // 대기 화면으로 이동 후 백그라운드 업로드
            const blob = await this.stopRec();
            this._releaseStream();

            this.show(`q${n}-done`);

            const st      = document.getElementById(`up-status-${n}`);
            const nextBtn = document.getElementById(`btn-next-q${n + 1}`);
            st.textContent       = '업로드 중...';
            st.className         = 'up-status';
            if (nextBtn) nextBtn.disabled = true;

            this.upload(blob, n, text, p => {
                st.textContent = `업로드 중... ${Math.round(p * 100)}%`;
            }).then(r => {
                st.textContent = (r && r.preview) ? '✓ 미리보기 — 업로드하지 않음'
                               : (r && r.success) ? '✓ 업로드 완료' : '업로드 실패';
                st.className   = (r && r.success) ? 'up-status ok'  : 'up-status err';
            }).catch(() => {
                st.textContent = '업로드 실패 (네트워크를 확인해주세요)';
                st.className   = 'up-status err';
            }).finally(() => {
                if (nextBtn) nextBtn.disabled = false;
            });

            if (doneBtn) doneBtn.disabled = false;
        }
    },

    /* ── Event binding ──────────────────────────── */
    _bindAll() {
        const $ = id => document.getElementById(id);

        $('btn-save').addEventListener('click',      () => this.onSave());
        $('btn-test').addEventListener('click',      () => this.onTest());
        $('btn-start').addEventListener('click',     () => this.onStartNotice());

        const updateStartBtn = () => {
            $('btn-start').disabled = !($('chk-consent').checked && $('chk-consent-bio').checked);
        };
        $('chk-consent').addEventListener('change', updateStartBtn);
        $('chk-consent-bio').addEventListener('change', updateStartBtn);

        $('btn-play-test').addEventListener('click', () => this.onPlayTest());
        $('btn-replay').addEventListener('click',    () => this.onReplay());
        $('btn-retest').addEventListener('click',    () => this.onRetest());
        $('btn-back-main').addEventListener('click', () => this.onBackMain());

        $('vid-test-pb').addEventListener('ended', () => {
            $('play-after').style.display = 'flex';
        });

        document.addEventListener('fullscreenchange', () => this._fsReturnUpdate());

        $('btn-exit').addEventListener('click', () => {
            this._exitFs();
            this.applicant      = null;
            this.currentAttempt = null;
            this.transcripts    = {};
            this.qList          = null;
            $('save-msg').textContent = '';
            $('save-msg').className   = 'save-msg';
            $('chk-consent').checked  = false;
            $('chk-consent-bio').checked = false;
            $('btn-start').disabled   = true;
            this.show('main');
        });
    }
};

document.addEventListener('DOMContentLoaded', () => App.init());
