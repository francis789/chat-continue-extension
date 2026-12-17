(() => {
  'use strict';

  // Evita UI/interval duplicados se o background reinjetar o script.
  if (window.__CCA_LOADED__) {
    window.dispatchEvent(new CustomEvent('cca-reopen'));
    return;
  }
  window.__CCA_LOADED__ = true;

  const STORAGE_KEY = 'cca_settings';
  const CURRENT_SAVED_TEXTS_VERSION = 3;
  const DEFAULT_SAVED_TEXTS = [
    {
      text: 'Execute o comando.',
      tag: 'Geral',
      keywords: '',
    },
    {
      text: 'Faça a classificação conforme comando.',
      tag: 'Classificação',
      keywords: 'CLS-',
    },
    {
      text: 'Execute o comando. As questões a serem elaboradas devem ser interpretativas e em inglês, seguindo o estilo de questões do material teórico.',
      tag: 'Quiz Inglês',
      keywords: 'QIA- =INGLÊS=',
    },
    {
      text: 'Faça o sumário conforme comando.',
      tag: 'Sumário',
      keywords: 'SUM-',
    },
  ];
  const DEFAULT_MARKER_MAX = {
    '=ff=': 100,
    'assunto:': 0,
    '=fim=': 1,
  };
  const DEFAULTS = {
    text: DEFAULT_SAVED_TEXTS[0].text,
    savedTexts: DEFAULT_SAVED_TEXTS,
    times: 100,
    /** Strings alternativas aceitas na resposta da IA (separadas por ponto e vírgula). */
    marker: '=ff=;Assunto:;=FIM=',
    /** Mínimo de ocorrências de uma das strings aceitas na última resposta. */
    minNew: 1,
    /** Limite máximo individual por string aceita na página (0 = sem limite). */
    markerMax: { ...DEFAULT_MARKER_MAX },
    /** Texto que encerra as inserções após concluir a resposta da IA. */
    stopText: 'COMANDO FINALIZADO',
    /**
     * Textos (vírgula) que, se presentes no título, impedem a exclusão
     * automática de notebooks não fixados no NotebookLM.
     */
    protectTitles: '',
    /** Seção NotebookLM — limpeza expandida no painel. */
    nlmSectionOpen: false,
    /** Seção NotebookLM — fontes expandida no painel. */
    nlmSourcesSectionOpen: true,
    /** Último caminho de pasta de fontes utilizado. */
    nlmSourcesPath: '',
    /** Seção de configuração (strings aceitas e limites) expandida no painel. */
    configSectionOpen: false,
    /** Exibir ou ocultar o ícone da extensão no site. */
    visible: true,
    /** Painel da extensão aberto por padrão ao carregar a página. */
    panelOpen: true,
    /** Tema visual: 'dark' ou 'light'. */
    theme: 'dark',
    /** Inversão de cores da página (modo escuro/alto contraste). */
    invertPage: false,
    /** Inversão de cores do painel da extensão. */
    invertPanel: false,
    /** Envio automático de arquivos ao NotebookLM. */
    autoUploadFiles: true,
  };
  /** Default antigo — migra para o novo se o usuário nunca personalizou. */
  const LEGACY_DEFAULT_TEXTS = new Set([
    'continue',
    'execute o comando',
    'faça o sumário',
    'faça a classificação',
  ]);
  /** Textos salvos de versões anteriores — não reinsere após o usuário substituí-los. */
  const LEGACY_DEFAULT_SAVED_TEXTS = new Set([
    'faça o sumário',
    'faça a classificação',
    'Faça o sumário.',
    'Faça a classificação.',
    'Execute o comando. PROIBIDO qualquer tipo de texto antes ou depois do resumo.',
    'Execute o comando. Lembre-se: use obrigatoriamente a sintaxe =tag= (=id=, =pai=, =tipo=, =texto=, =fonte=, =detalhe=) e nunca dois pontos.',
    'Execute o comando. Uma tag por linha, copiando o exemplo do COMANDO. Proibido: dois pontos (id:), wrapper =tag=(...), vírgula depois do valor, aspas no =texto=.',
  ]);
  const LEGACY_DEFAULT_MARKERS = new Set([
    '=ff=',
    '=ff=; blueprint',
    '=ff=; **Item',
    '=ff=;### Item',
    '=ff=; ### Item',
    '=ff=;Assunto:',
  ]);
  const LEGACY_DEFAULT_TIMES = 4;
  const LEGACY_DEFAULT_MAX_TOTAL = 0;

  /** Delay após a IA parar, antes de digitar (UI estabilizar). */
  const AFTER_IDLE_MS = 1200;
  /** Delay entre digitar e enviar. */
  const BEFORE_SEND_MS = 250;
  /** Polling de estado gerando/idle. */
  const POLL_MS = 400;
  /** Tempo de parede sem mudança para considerar texto/marcador estável. */
  const STABLE_MS = 2400;
  /** Intervalo mínimo entre tentativas de envio após falha. */
  const SEND_RETRY_MS = 2000;
  /** Tentativas de inserção no composer por envio. */
  const INSERT_ATTEMPTS = 5;
  /** Se pendingSend ficar preso além disso, libera (envio travado). */
  const PENDING_SEND_TIMEOUT_MS = 45000;
  /** Sem novo envio por tanto tempo (e IA parada) → força novo ciclo. */
  const STUCK_WATCH_MS = 150000;

  const state = {
    armed: false,
    remaining: 0,
    text: DEFAULTS.text,
    /** Biblioteca de mensagens que podem ser selecionadas no campo principal. */
    savedTexts: [...DEFAULTS.savedTexts],
    times: DEFAULTS.times,
    /** idle | watch | streaming */
    phase: 'idle',
    pendingSend: false,
    /** Timestamp em que pendingSend ficou true (0 = livre). */
    pendingSendSince: 0,
    lastSendAt: 0,
    /** Última tentativa de envio (sucesso ou falha) — para backoff. */
    lastSendAttemptAt: 0,
    /** Repetir a mesma inserção sem aguardar outra resposta (último envio falhou). */
    retrySend: false,
    /** Último nudge do watchdog de progresso travado. */
    lastStuckNudgeAt: 0,
    panelOpen: DEFAULTS.panelOpen,
    /** Assinatura da última resposta (tamanho) para detectar estabilização. */
    lastReplySig: '',
    /** Elemento da última resposta; detecta até uma nova resposta com texto idêntico. */
    lastReplyEl: null,
    /** Quantidade de turnos no seletor que encontrou a última resposta. */
    lastReplyCount: null,
    /** Seletor/fallback usado no snapshot, para comparar contagens equivalentes. */
    lastReplySource: '',
    /** Um sinal forte de geração foi visto neste ciclo. */
    sawHardStreaming: false,
    stableTicks: 0,
    /** Timestamp em que a assinatura da resposta passou a ficar igual (0 = mudou). */
    replyStableSince: 0,
    sawStreaming: false,
    /** Lista de strings aceitas na resposta, separadas por ponto e vírgula. */
    marker: DEFAULTS.marker,
    minNew: DEFAULTS.minNew,
    /** Limite máximo individual por string aceita na página (0 = sem limite). */
    markerMax: { ...DEFAULTS.markerMax },
    /** Texto de parada: encerra somente após a resposta da IA terminar. */
    stopText: DEFAULTS.stopText,
    /** Contagem do texto de parada no Iniciar (null = ainda não registrada). */
    stopTextBaseline: null,
    /** Contagem do marcador no momento do último envio (null = registrar). */
    markerBaseline: null,
    /** Maior contagem já vista desde a baseline (imune a DOM virtualizado). */
    markerLast: 0,
    /** Baseline por string aceita (chave normalizada). */
    markerBaselineCounts: null,
    /** Maior contagem vista por string aceita no ciclo atual. */
    markerLastCounts: null,
    /** Ticks consecutivos sem ocorrência nova (fallback; preferir wall-clock). */
    markerStableTicks: 0,
    /** Timestamp em que a contagem do marcador parou de crescer (0 = cresceu). */
    markerStableSince: 0,
    /**
     * Última inserção já enviada; ainda aguardando a IA terminar de responder
     * (e satisfazer a lista de strings aceita) antes de encerrar de vez.
     */
    finishing: false,
    /** Temporizador: timestamp de início (0 = nunca iniciado). */
    timerStart: 0,
    /** Temporizador: timestamp de parada (válido só com timerRunning=false). */
    timerStop: 0,
    /** Temporizador em contagem. */
    timerRunning: false,
    /**
     * Textos (vírgula) que protegem notebooks da exclusão em massa
     * se aparecerem no título.
     */
    protectTitles: DEFAULTS.protectTitles,
    /** Seção NotebookLM — limpeza expandida. */
    nlmSectionOpen: DEFAULTS.nlmSectionOpen,
    /** Seção de configuração expandida. */
    configSectionOpen: DEFAULTS.configSectionOpen,
    /** Exclusão em massa de notebooks em andamento. */
    deletingNotebooks: false,
    /** Exibir ou ocultar o ícone da extensão no site. */
    visible: DEFAULTS.visible,
    /** Tema visual da interface ('dark' | 'light'). */
    theme: DEFAULTS.theme,
    /** Inversão de cores da página ativa. */
    invertPage: DEFAULTS.invertPage,
    /** Inversão de cores do painel ativa. */
    invertPanel: DEFAULTS.invertPanel,
    /** Envio automático de arquivos habilitado. */
    autoUploadFiles: DEFAULTS.autoUploadFiles,
    /** Menu de configurações (tema e ajuda) aberto. */
    settingsMenuOpen: false,
  };

  let isSettingsLoaded = false;
  let rootEl = null;
  let statusEl = null;
  let fabEl = null;
  /** Porta longa com o SW enquanto armado (evita throttle de aba em background). */
  let armedPort = null;
  let armedPortReconnectQueued = false;
  /** Delays que também podem ser liberados pelos pulsos vindos do SW. */
  const pendingSleeps = new Set();

  let extVersion = '?';
  try {
    extVersion = chrome.runtime.getManifest().version;
  } catch {
    // contexto invalidado — segue sem versão
  }

  // ─── Notificação Visual na Aba (Play / Check) e Barra de Tarefas ──

  let tabVisualState = 'idle'; // 'idle' | 'running' | 'finished' | 'alert'
  let notificationSetAt = 0;
  let originalDocumentTitle = '';
  let originalFaviconHrefs = [];
  let originalFaviconElements = [];
  let faviconObserver = null;
  let titleObserver = null;
  /** Evita reemitir o alerta da mesma resposta concluída. */
  let lastAlertedReplyKey = '';

  let detectedDiscipline = '';
  let detectedAula = '';
  let detectedCommandType = '';
  let detectedBatchCode = '';
  let detectedBatchFromPage = '';
  let detectedClassLabel = '';
  let lastMonitoredUrl = location.href;
  let lastObservedUrl = location.href;
  let lastClassScanAt = 0;

  const FORBIDDEN_WORDS = new Set([
    'gtm', 'height', 'width', 'style', 'class', 'id', 'iframe', 'script', 'noscript',
    'target', 'window', 'document', 'undefined', 'null', 'http', 'https', 'www'
  ]);

  const CLS_IGNORED_TAGS = new Set([
    'cls', 'q', 's', 'ni', 'p', 'o', 'f', 'ff', 'sumario', 'fim',
    'q-tratada', 'qn-tratada', 'qn', 'alvos', 'fontes', 'formato', 'progresso'
  ]);

  function isValidDiscipline(disc) {
    if (!disc || typeof disc !== 'string') return false;
    const d = disc.trim();
    if (d.length < 2 || d.length > 35) return false;
    if (!/^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9 \-_]{0,34}$/.test(d)) return false;
    if (/["'<>&=\\\/;{}[\]?!%]/.test(d)) return false;
    const lower = d.toLowerCase();
    if (CLS_IGNORED_TAGS.has(lower) || FORBIDDEN_WORDS.has(lower)) return false;
    for (const part of lower.split(/[\s\-_]+/)) {
      if (FORBIDDEN_WORDS.has(part)) return false;
    }
    return true;
  }

  /**
   * Extrai o tipo do comando (ex: de "COMANDO MAP-T2L49Z.md" extrai "MAP").
   * Extrai o texto antes do último hífen antes do identificador do comando.
   */
  function extractCommandType(text) {
    if (!text || typeof text !== 'string') return '';

    // 1. "COMANDO <TIPO>-<ID>" (ex: "COMANDO MAP-T2L49Z.md", "COMANDO MAP - T2L49Z.md", "COMANDO CLS-GFP95M.md")
    const cmdMatch = text.match(/\bCOMANDO[_\s\-]+([A-Za-z0-9_]+)\s*-\s*[A-Za-z0-9_]+(?:\.md|\b)/i);
    if (cmdMatch) {
      const raw = cmdMatch[1].trim().toUpperCase();
      if (raw && !FORBIDDEN_WORDS.has(raw.toLowerCase())) return raw;
    }

    // 2. Arquivos de comando no formato "<TIPO>-<ID>.md" (ex: "MAP-T2L49Z.md")
    const fileMatch = text.match(/\b([A-Za-z0-9_]{2,8})\s*-\s*[A-Za-z0-9_]{4,12}\.md\b/i);
    if (fileMatch) {
      const raw = fileMatch[1].trim().toUpperCase();
      if (raw && raw !== 'AULA' && !FORBIDDEN_WORDS.has(raw.toLowerCase())) {
        return raw;
      }
    }

    return '';
  }

  function extractDiscipline(text) {
    if (!text || typeof text !== 'string') return '';
    const sepRegex = /=([A-Za-zÀ-ÖØ-öø-ÿ0-9][A-Za-zÀ-ÖØ-öø-ÿ0-9 \-_]{1,35}?)=([a-zA-ZÀ-ÖØ-öø-ÿ_\-]{2,25})=/g;
    let match;
    while ((match = sepRegex.exec(text)) !== null) {
      const rawDisc = match[1].trim();
      const rawType = match[2].trim().toLowerCase();
      if (!isValidDiscipline(rawDisc)) continue;
      if (CLS_IGNORED_TAGS.has(rawType) || FORBIDDEN_WORDS.has(rawType)) continue;
      return rawDisc;
    }
    return '';
  }

  function extractAula(text) {
    if (!text || typeof text !== 'string') return '';
    const match = text.match(/\bAula\s*(\d+)/i);
    return match ? match[1].padStart(2, '0') : '';
  }

  function extractBatchCodeForTab(text) {
    if (!text || typeof text !== 'string') return '';
    const loteMatch = text.match(/=lote=\s*([A-Z]{2,6}-[A-Z0-9]{5,12})\b/);
    if (loteMatch && !/^GTM-/i.test(loteMatch[1])) return loteMatch[1];
    const cmdMatch = text.match(/\bCOMANDO[\s_-]+([A-Z]{2,6}-[A-Z0-9]{5,12})\b/i);
    if (cmdMatch && !/^GTM-/i.test(cmdMatch[1])) return cmdMatch[1].toUpperCase();
    const token = extractBatchCodeToken(text);
    if (token && !/^GTM-/i.test(token)) return token;
    return '';
  }

  /**
   * Atualiza o estado de disciplina, aula, comando e lote. Reconstrói o título da aba assim que houver dados.
   * Formatos:
   * - DISCIPLINA - XX - TIPO (- LOTE)
   * - LOTE - Título original da aba (quando identificado o lote sem disciplina explícita)
   */
  function updateClassState(disc = '', aula = '', cmd = '', batch = '') {
    let changed = false;
    if (disc && disc !== detectedDiscipline) {
      detectedDiscipline = disc;
      changed = true;
    }
    if (aula && aula !== detectedAula) {
      detectedAula = aula;
      changed = true;
    }
    if (cmd && cmd !== detectedCommandType) {
      detectedCommandType = cmd;
      changed = true;
    }
    if (batch && !/^GTM-/i.test(batch) && batch !== detectedBatchCode) {
      detectedBatchCode = batch;
      changed = true;
    }

    if (!changed) return;

    if (detectedDiscipline) {
      let newLabel = detectedDiscipline;
      if (detectedAula) {
        newLabel += ` - ${detectedAula}`;
      }
      if (detectedCommandType && detectedCommandType !== 'CLS') {
        newLabel += ` - ${detectedCommandType}`;
      }
      if (detectedBatchCode && !newLabel.includes(detectedBatchCode)) {
        newLabel += ` - ${detectedBatchCode}`;
      }
      applyDetectedClass(newLabel);
      return;
    }

    if (detectedBatchCode) {
      if (!originalDocumentTitle) {
        originalDocumentTitle = stripTabTitleMark(document.title) || '';
      }
      const cleanOrig = (originalDocumentTitle || '')
        .replace(new RegExp(`^${detectedBatchCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[-–—·]\\s*`, 'i'), '')
        .trim();
      const newLabel = cleanOrig && !cleanOrig.includes(detectedBatchCode)
        ? `${detectedBatchCode} - ${cleanOrig}`
        : detectedBatchCode;
      applyDetectedClass(newLabel);
    }
  }

  function setDetectedBatchExternal(batchCode, { lockFromUpload = false } = {}) {
    const clean = String(batchCode || '').trim();
    if (!clean || /^GTM-/i.test(clean)) return;
    if (lockFromUpload) {
      detectedBatchFromPage = clean;
    } else if (detectedBatchFromPage && detectedBatchFromPage !== clean) {
      // Preserva o lote da conversa já aberta na aba até haver upload explícito nela
      return;
    }
    updateClassState('', '', '', clean);
  }

  /**
   * Processa qualquer fragmento de texto (nomes de arquivos, inputs, chat, etc.)
   */
  function processTextForClassInfo(text, { fromPageContent = true } = {}) {
    if (!text || typeof text !== 'string') return;
    const cmd = extractCommandType(text);
    const disc = extractDiscipline(text);
    const aula = extractAula(text);
    const batch = extractBatchCodeForTab(text);
    if (batch && fromPageContent && !detectedBatchFromPage) {
      detectedBatchFromPage = batch;
    }
    if (cmd || disc || aula || batch) {
      updateClassState(disc, aula, cmd, batch);
    }
  }

  function extractClassInfo(text, forcedCmdType = '') {
    if (!text || typeof text !== 'string') return null;
    processTextForClassInfo(text);
    if (forcedCmdType) {
      updateClassState('', '', forcedCmdType);
    }
    return detectedClassLabel || null;
  }

  function getDesiredTabTitle() {
    const base = detectedClassLabel || originalDocumentTitle || stripTabTitleMark(document.title) || '';
    if (tabVisualState === 'running') {
      return `▶ ${base}`;
    }
    if (tabVisualState === 'finished') {
      return `✔ ${base}`;
    }
    if (tabVisualState === 'alert') {
      return `⚠ ${base}`;
    }
    if (detectedClassLabel) {
      return detectedClassLabel;
    }
    return base;
  }

  function syncTabTitle() {
    if (!detectedClassLabel && tabVisualState === 'idle') return;
    const desired = getDesiredTabTitle();
    if (desired && document.title !== desired) {
      document.title = desired;
    }
  }

  function sanitizeDetectedClass() {
    if (
      detectedClassLabel &&
      (detectedClassLabel.includes('"') ||
       detectedClassLabel.includes('<') ||
       detectedClassLabel.includes('>') ||
       detectedClassLabel.toLowerCase().includes('gtm') ||
       detectedClassLabel.toLowerCase().includes('height'))
    ) {
      detectedClassLabel = '';
      detectedDiscipline = '';
      detectedAula = '';
      detectedCommandType = '';
      detectedBatchCode = '';
      detectedBatchFromPage = '';
    }
    if (
      originalDocumentTitle &&
      (originalDocumentTitle.includes('"') ||
       originalDocumentTitle.toLowerCase().includes('gtm') ||
       originalDocumentTitle.toLowerCase().includes('height'))
    ) {
      originalDocumentTitle = '';
    }
    if (
      document.title.includes('"') ||
      document.title.toLowerCase().includes('gtm') ||
      document.title.toLowerCase().includes('height')
    ) {
      const cleaned = stripTabTitleMark(document.title)
        .replace(/GTM-[^\s"]*"?\s*height/gi, '')
        .trim();
      document.title = cleaned || 'Chat';
    }
  }

  function applyDetectedClass(label) {
    if (!label || label === detectedClassLabel) return;
    if (
      label.includes('"') ||
      label.includes('<') ||
      label.includes('>') ||
      label.toLowerCase().includes('gtm') ||
      label.toLowerCase().includes('height')
    ) {
      return;
    }
    if (!originalDocumentTitle) {
      originalDocumentTitle = stripTabTitleMark(document.title) || '';
    }
    dlog('Disciplina/Lote detectado para a aba:', label);
    detectedClassLabel = label;
    syncTabTitle();
    ensureVisualObservers();
  }

  function scanForClassInfo() {
    sanitizeDetectedClass();

    // 1. Textareas e campos editáveis (onde o usuário digita ou cola)
    const inputEls = document.querySelectorAll('textarea, [contenteditable="true"], input[type="text"]');
    for (const input of inputEls) {
      if (input.closest('#cca-root')) continue;
      const val = input.value || input.innerText || '';
      if (val && val.length < 5000) {
        processTextForClassInfo(val);
      }
    }

    // 2. Chips, fontes e elementos de arquivo anexado na UI do chat
    const fileCandidates = document.querySelectorAll(
      '[data-filename], [data-name], [title*="Aula" i], [title*="="], [title*="COMANDO" i], [aria-label*="Aula" i], [aria-label*="="], [aria-label*="COMANDO" i], [class*="attachment" i], [class*="file" i], [data-testid*="attachment" i], [data-testid*="file" i], .new-file-preview-container, uploader-file-preview, .source-title, [class*="source-title" i], [class*="source-name" i]'
    );
    for (const el of fileCandidates) {
      if (el.closest('#cca-root')) continue;
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'iframe' || tag === 'svg') continue;

      const txt = el.getAttribute('data-filename') ||
                  el.getAttribute('data-name') ||
                  el.getAttribute('title') ||
                  el.getAttribute('aria-label') ||
                  (el.textContent && el.textContent.length < 300 ? el.textContent : '');
      if (txt) {
        processTextForClassInfo(txt);
      }
    }

    // 3. Procura por elementos contendo "COMANDO" ou "=lote=" na página
    try {
      if (document.evaluate) {
        const xpathRes = document.evaluate(
          "//*[(contains(text(), 'COMANDO') or contains(text(), '=lote=')) and not(self::script) and not(self::style) and not(self::noscript)]",
          document,
          null,
          XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
          null
        );
        for (let i = 0; i < xpathRes.snapshotLength; i++) {
          const node = xpathRes.snapshotItem(i);
          if (node.parentElement?.closest('#cca-root')) continue;
          const txt = node.textContent || '';
          if (txt && txt.length < 500) {
            processTextForClassInfo(txt);
          }
        }
      }
    } catch {}

    // 4. Mensagens enviadas pelo usuário e respostas no chat ativo
    const userMessages = document.querySelectorAll(
      '[data-message-author-role="user"], [data-testid*="user-message" i], [class*="user-message" i], [class*="human" i], user-query, model-response, [class*="query-text" i]'
    );
    for (const msgEl of userMessages) {
      if (msgEl.closest('#cca-root')) continue;
      const txt = msgEl.innerText || msgEl.textContent || '';
      if (txt && txt.length < 10000) {
        processTextForClassInfo(txt);
      }
    }
  }

  function stripTabTitleMark(title) {
    return String(title || '').replace(/^(?:[▶✔🔴●]|⚠\uFE0F?)\s*/, '');
  }

  /** Coleta os favicons originais da página antes de aplicar o ícone customizado. */
  function captureOriginalFavicons() {
    if (originalFaviconElements.length > 0) return;
    const links = Array.from(
      document.querySelectorAll(
        "link[rel*='icon'], link[rel*='shortcut'], link[rel*='apple-touch-icon']"
      )
    );
    if (links.length > 0) {
      originalFaviconElements = links.map((l) => ({
        rel: l.getAttribute('rel') || 'icon',
        type: l.getAttribute('type') || '',
        sizes: l.getAttribute('sizes') || '',
        href: l.getAttribute('href') || l.href,
      }));
      originalFaviconHrefs = links.map((l) => l.getAttribute('href') || l.href);
    } else {
      originalFaviconElements = [{ rel: 'icon', type: '', sizes: '', href: '/favicon.ico' }];
      originalFaviconHrefs = ['/favicon.ico'];
    }
  }

  /** Ícone SVG com símbolo de Play (▶) em verde para quando estiver em atividade. */
  function getPlayFaviconSvgDataUrl() {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
      <circle cx="16" cy="16" r="15" fill="#0f172a"/>
      <circle cx="16" cy="16" r="13" fill="#10b981"/>
      <polygon points="12.5,9.5 23.5,16 12.5,22.5" fill="#ffffff"/>
    </svg>`;
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
  }

  /** Ícone SVG de alerta (⚠) para resposta concluída sem string aceita nem texto de parada. */
  function getAlertFaviconSvgDataUrl() {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
      <circle cx="16" cy="16" r="15" fill="#0f172a"/>
      <circle cx="16" cy="16" r="13" fill="#f59e0b"/>
      <rect x="14.2" y="8" width="3.6" height="11" rx="1.6" fill="#0f172a"/>
      <circle cx="16" cy="23.2" r="2.15" fill="#0f172a"/>
    </svg>`;
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
  }

  /** Ícone SVG com símbolo de Check (✔) e bolinha de notificação para quando terminar. */
  function getCheckFaviconSvgDataUrl() {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
      <defs>
        <filter id="cca-shadow" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="1" stdDeviation="1" flood-color="#000000" flood-opacity="0.4"/>
        </filter>
      </defs>
      <circle cx="16" cy="16" r="15" fill="#0f172a"/>
      <circle cx="16" cy="16" r="13" fill="#2563eb"/>
      <!-- Checkmark -->
      <path d="M9 16.5l4.5 4.5 9.5-9.5" fill="none" stroke="#ffffff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
      <!-- Bolinha de Notificação Vermelha com contorno branco -->
      <circle cx="23" cy="9" r="6.5" fill="#ffffff" filter="url(#cca-shadow)"/>
      <circle cx="23" cy="9" r="4.5" fill="#ef4444"/>
    </svg>`;
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
  }

  /** Aplica o favicon SVG customizado no DOM. */
  function applyCustomFavicon(svgUrl) {
    const existing = Array.from(
      document.querySelectorAll(
        "link[rel*='icon'], link[rel*='shortcut'], link[rel*='apple-touch-icon']"
      )
    );
    for (const el of existing) {
      if (el.dataset.ccaCustom !== 'true') {
        el.remove();
      }
    }

    let link = document.querySelector('link[data-cca-custom="true"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      link.type = 'image/svg+xml';
      link.dataset.ccaCustom = 'true';
      document.head.appendChild(link);
    }
    link.href = svgUrl;
  }

  function ensureVisualObservers() {
    if (!faviconObserver) {
      faviconObserver = new MutationObserver(() => {
        if (tabVisualState === 'running') {
          const current = document.querySelector('link[data-cca-custom="true"]');
          if (!current) applyCustomFavicon(getPlayFaviconSvgDataUrl());
        } else if (tabVisualState === 'finished') {
          const current = document.querySelector('link[data-cca-custom="true"]');
          if (!current) applyCustomFavicon(getCheckFaviconSvgDataUrl());
        } else if (tabVisualState === 'alert') {
          const current = document.querySelector('link[data-cca-custom="true"]');
          if (!current) applyCustomFavicon(getAlertFaviconSvgDataUrl());
        }
      });
      faviconObserver.observe(document.head, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['href', 'rel'],
      });
    }

    if (!titleObserver) {
      titleObserver = new MutationObserver(() => {
        if (detectedClassLabel || tabVisualState !== 'idle') {
          syncTabTitle();
        }
      });
      const titleEl = document.querySelector('title') || document.head;
      if (titleEl) {
        titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
      }
    }
  }

  /** Ativa o ícone de Play (▶) na aba enquanto a extensão estiver em atividade. */
  function setRunningTabVisual() {
    tabVisualState = 'running';
    captureOriginalFavicons();
    if (!originalDocumentTitle) {
      originalDocumentTitle = stripTabTitleMark(document.title) || '';
    }

    applyCustomFavicon(getPlayFaviconSvgDataUrl());
    syncTabTitle();
    ensureVisualObservers();

    try {
      chrome.runtime.sendMessage({
        type: 'cca-notify-running',
        classLabel: detectedClassLabel,
      }).catch(() => {});
    } catch {
      // ignore
    }
  }

  /** Ativa o ícone de Check (✔) na aba e a notificação no Brave/barra de tarefas ao terminar. */
  function setFinishedTabVisual(reason = '') {
    tabVisualState = 'finished';
    notificationSetAt = Date.now();
    captureOriginalFavicons();
    if (!originalDocumentTitle) {
      originalDocumentTitle = stripTabTitleMark(document.title) || '';
    }

    applyCustomFavicon(getCheckFaviconSvgDataUrl());
    syncTabTitle();
    ensureVisualObservers();

    // Notifica o background para gerar a notificação no Windows e destacar a barra de tarefas
    try {
      chrome.runtime
        .sendMessage({
          type: 'cca-notify-stopped',
          reason,
          classLabel: detectedClassLabel,
        })
        .then((res) => {
          if (res && res.ok === false && res.error) {
            setStatus(`Falha ao notificar na barra de tarefas: ${res.error}`);
          }
        })
        .catch(() => {});
    } catch {
      // ignore
    }

    try {
      if (typeof navigator.setAppBadge === 'function') {
        navigator.setAppBadge().catch(() => {});
      }
    } catch {
      // ignore
    }

    dlog('Visual de conclusão ativado (ícone ✔ na aba e notificação na barra de tarefas):', reason);
  }

  /** Volta ao visual de atividade sem limpar a notificação nativa de alerta. */
  function restoreRunningTabVisualIfNeeded() {
    if (tabVisualState !== 'alert') return;
    tabVisualState = 'running';
    applyCustomFavicon(getPlayFaviconSvgDataUrl());
    syncTabTitle();
  }

  /** Ativa o ícone de alerta na aba e a notificação nativa com ícone de aviso. */
  function setAlertTabVisual(reason = '') {
    tabVisualState = 'alert';
    notificationSetAt = Date.now();
    captureOriginalFavicons();
    if (!originalDocumentTitle) {
      originalDocumentTitle = stripTabTitleMark(document.title) || '';
    }

    applyCustomFavicon(getAlertFaviconSvgDataUrl());
    syncTabTitle();
    ensureVisualObservers();

    try {
      chrome.runtime
        .sendMessage({
          type: 'cca-notify-alert',
          reason,
          classLabel: detectedClassLabel,
        })
        .then((res) => {
          if (res && res.ok === false && res.error) {
            setStatus(`Falha ao emitir alerta: ${res.error}`);
          }
        })
        .catch(() => {});
    } catch {
      // ignore
    }

    dlog('Alerta: resposta final sem string aceita nem texto de parada:', reason);
  }

  /** Remove os ícones customizados e restaura o favicon e título originais da página. */
  function clearTabVisuals() {
    if (tabVisualState === 'idle' && !detectedClassLabel) return;
    tabVisualState = 'idle';
    notificationSetAt = 0;

    // Desconecta observador de favicon
    if (faviconObserver) {
      faviconObserver.disconnect();
      faviconObserver = null;
    }
    // Desconecta observador de título apenas se não houver classLabel
    if (!detectedClassLabel && titleObserver) {
      titleObserver.disconnect();
      titleObserver = null;
    }

    // Remove favicon customizado
    const customLinks = document.querySelectorAll('link[data-cca-custom="true"]');
    customLinks.forEach((el) => el.remove());

    // Restaura favicons originais
    if (originalFaviconElements.length > 0) {
      for (const orig of originalFaviconElements) {
        const link = document.createElement('link');
        link.rel = orig.rel || 'icon';
        if (orig.type) link.type = orig.type;
        if (orig.sizes) link.sizes = orig.sizes;
        link.href = orig.href;
        document.head.appendChild(link);
      }
    } else {
      const link = document.createElement('link');
      link.rel = 'icon';
      link.href = originalFaviconHrefs[0] || '/favicon.ico';
      document.head.appendChild(link);
    }
    originalFaviconElements = [];
    originalFaviconHrefs = [];

    // Restaura título
    if (detectedClassLabel) {
      document.title = detectedClassLabel;
    } else if (
      document.title.startsWith('▶ ') ||
      document.title.startsWith('✔ ') ||
      document.title.startsWith('⚠') ||
      document.title.startsWith('🔴 ') ||
      document.title.startsWith('● ')
    ) {
      document.title = stripTabTitleMark(document.title);
      originalDocumentTitle = '';
    }

    // Notifica background para limpar badge da extensão e notificação da barra de tarefas
    try {
      chrome.runtime.sendMessage({ type: 'cca-clear-notification' }).catch(() => {});
    } catch {
      // ignore
    }

    try {
      if (typeof navigator.clearAppBadge === 'function') {
        navigator.clearAppBadge().catch(() => {});
      }
    } catch {
      // ignore
    }

    dlog('Visuais da aba restaurados ao padrão.');
  }

  // Remove o visual de conclusão/alerta ao focar ou clicar na aba
  function onUserInteractedWithTab(e) {
    if (tabVisualState !== 'finished' && tabVisualState !== 'alert') return;
    if (Date.now() - notificationSetAt < 600) return;
    if (e && e.isTrusted === false) return;
    if (e?.target && rootEl && rootEl.contains(e.target)) return;
    if (tabVisualState === 'alert' && state.armed) {
      restoreRunningTabVisualIfNeeded();
      try {
        chrome.runtime.sendMessage({ type: 'cca-clear-notification' }).catch(() => {});
      } catch {
        // ignore
      }
      return;
    }
    clearTabVisuals();
  }

  window.addEventListener('focus', onUserInteractedWithTab, true);
  document.addEventListener('pointerdown', onUserInteractedWithTab, true);
  document.addEventListener('click', onUserInteractedWithTab, true);
  document.addEventListener('keydown', onUserInteractedWithTab, true);


  /** Log de diagnóstico — abra o console (F12) e filtre por [CCA]. */
  function dlog(...args) {
    try {
      console.log('[CCA]', ...args);
    } catch {
      // ignore
    }
  }

  function escapeHtml(s) {
    return String(s).replace(
      /[&<>"']/g,
      (c) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  }

  function defaultTagForText(text) {
    const found = DEFAULT_SAVED_TEXTS.find((item) => item.text === text);
    return found?.tag || 'Geral';
  }

  function defaultKeywordsForText(text) {
    const found = DEFAULT_SAVED_TEXTS.find((item) => item.text === text);
    return found?.keywords || '';
  }

  function sortSavedTexts(list) {
    if (!Array.isArray(list)) return [];
    return [...list].sort((a, b) => {
      const tagA = (typeof a === 'string' ? '' : a?.tag || '').trim();
      const tagB = (typeof b === 'string' ? '' : b?.tag || '').trim();
      const isGeralA = tagA.toLowerCase() === 'geral';
      const isGeralB = tagB.toLowerCase() === 'geral';
      if (isGeralA && !isGeralB) return -1;
      if (!isGeralA && isGeralB) return 1;
      const tagComp = tagA.localeCompare(tagB, 'pt-BR', { sensitivity: 'base', numeric: true });
      if (tagComp !== 0) return tagComp;
      const textA = (typeof a === 'string' ? a : a?.text || '').trim();
      const textB = (typeof b === 'string' ? b : b?.text || '').trim();
      return textA.localeCompare(textB, 'pt-BR', { sensitivity: 'base', numeric: true });
    });
  }

  function normalizeSavedTexts(value) {
    if (!Array.isArray(value)) return [];
    const result = [];
    const seenTexts = new Set();
    for (const item of value) {
      let text = '';
      let tag = '';
      let keywords = '';
      if (typeof item === 'string') {
        text = item.trim();
        tag = defaultTagForText(text);
        keywords = defaultKeywordsForText(text);
      } else if (item && typeof item === 'object') {
        text = typeof item.text === 'string' ? item.text.trim() : '';
        tag = typeof item.tag === 'string' ? item.tag.trim() : '';
        if (!tag) tag = defaultTagForText(text);
        keywords =
          typeof item.keywords === 'string'
            ? item.keywords.trim()
            : defaultKeywordsForText(text);
      }
      if (text && !seenTexts.has(text)) {
        seenTexts.add(text);
        result.push({ text, tag, keywords });
      }
    }
    return sortSavedTexts(result);
  }

  // ─── Busca de Palavras nos Títulos dos Arquivos e Fallback Geral ─────────────

  let lastProcessedPathForInput = '';
  let lastProcessedFilesSigForInput = '';

  function normalizeSearchKeyword(str) {
    if (!str || typeof str !== 'string') return '';
    return str
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function matchTermInFileName(fileNorm, term) {
    if (!term || !fileNorm) return false;
    const endsWithHyphen = term.endsWith('-');
    const baseTerm = endsWithHyphen ? term.slice(0, -1).trim() : term.trim();
    if (!baseTerm) return false;

    const escaped = escapeRegex(baseTerm).replace(/(?:\\-)|\-/g, '[\\s-_]+');
    let patternStr;
    if (endsWithHyphen) {
      // Para termos com hífen final (ex: "SUM-", "CLS-", "QIA-"):
      // Exige início de palavra (início da linha ou caractere não alfanumérico)
      // E após o termo: espaço, hífen, underline, ponto (extensão) ou fim de linha
      patternStr = '(?:^|[^a-z0-9])' + escaped + '(?:[\\s-_.]+|$)';
    } else {
      // Para termos sem hífen final, respeita bordas alfanuméricas caso o termo comece/termine com alfanumérico
      const startBound = /^[a-z0-9]/i.test(baseTerm) ? '(?:^|[^a-z0-9])' : '';
      const endBound = /[a-z0-9]$/i.test(baseTerm) ? '(?:[^a-z0-9]|$)' : '';
      patternStr = startBound + escaped + endBound;
    }
    try {
      return new RegExp(patternStr, 'i').test(fileNorm);
    } catch (_) {
      return false;
    }
  }

  /**
   * Extrai grupos de termos das palavras-chave configuradas.
   * - Grupos separados por vírgula (ou ponto-e-vírgula/quebra de linha) funcionam como E/OU (alternativas).
   * - Termos dentro de cada grupo separados por espaço são verificados em conjunto (E / conjunção).
   */
  function getKeywordGroups(item) {
    const raw = typeof item === 'object' && item?.keywords ? String(item.keywords) : '';
    if (!raw.trim()) return [];
    return raw
      .split(/[,;\n]+/)
      .map((group) => {
        return group
          .split(/\s+/)
          .map(normalizeSearchKeyword)
          .filter(Boolean);
      })
      .filter((terms) => terms.length > 0);
  }

  function getKeywordsList(item) {
    const groups = getKeywordGroups(item);
    return groups.map((g) => g.join(' '));
  }

  function getGeralSavedText() {
    if (Array.isArray(state.savedTexts) && state.savedTexts.length > 0) {
      const geralItem = state.savedTexts.find((item) => {
        const tag = (typeof item === 'object' && item?.tag ? item.tag : '').trim().toLowerCase();
        return tag === 'geral';
      });
      if (geralItem) {
        const txt = typeof geralItem === 'string' ? geralItem : geralItem.text;
        if (typeof txt === 'string' && txt.trim()) return txt.trim();
      }
      for (const item of state.savedTexts) {
        const txt = typeof item === 'string' ? item : item?.text;
        if (typeof txt === 'string' && txt.trim()) return txt.trim();
      }
    }
    return DEFAULTS.text || 'Execute o comando.';
  }

  /**
   * Procura palavras-chave dos textos salvos nos títulos dos arquivos.
   * - Termos separados por espaço são verificados em conjunto (ocorrência em conjunto / E).
   * - Grupos separados por vírgula funcionam como e/ou (alternativas / OU).
   * Se localizadas, retorna o(s) texto(s) correspondente(s).
   * Caso não sejam localizadas, retorna o texto da tag Geral (definida como principal).
   */
  function findMatchingSavedText(files) {
    if (!Array.isArray(files) || files.length === 0) {
      return { text: getGeralSavedText(), isFallback: true, matchedCount: 0, tags: ['Geral'] };
    }
    if (!Array.isArray(state.savedTexts) || state.savedTexts.length === 0) {
      return { text: DEFAULTS.text, isFallback: true, matchedCount: 0, tags: ['Geral'] };
    }

    const fileNames = files
      .map((f) => {
        const name = typeof f === 'string' ? f : f?.name || '';
        return {
          raw: name,
          norm: normalizeSearchKeyword(name),
        };
      })
      .filter((f) => f.norm);

    if (fileNames.length === 0) {
      return { text: getGeralSavedText(), isFallback: true, matchedCount: 0, tags: ['Geral'] };
    }

    const exactMatches = [];
    const exactTags = [];
    const folderMatches = [];
    const folderTags = [];

    for (const item of state.savedTexts) {
      const groups = getKeywordGroups(item);
      if (groups.length === 0) continue;

      let itemHasExactMatch = false;
      let itemHasFolderMatch = false;

      for (const terms of groups) {
        // 1. Ocorrência em conjunto no mesmo arquivo (E)
        const matchedInSameFile = fileNames.some((f) => {
          return terms.every((term) => matchTermInFileName(f.norm, term));
        });

        if (matchedInSameFile) {
          itemHasExactMatch = true;
          break;
        }

        // 2. Se houver mais de 1 termo e nenhum arquivo isolado contiver todos,
        // verifica se os arquivos da pasta em conjunto contemplam todos os termos
        if (
          terms.length > 1 &&
          terms.every((term) => fileNames.some((f) => matchTermInFileName(f.norm, term)))
        ) {
          itemHasFolderMatch = true;
        }
      }

      const text = typeof item === 'string' ? item : item?.text;
      const tag = typeof item === 'object' && item?.tag ? item.tag : '';

      if (itemHasExactMatch) {
        if (text && !exactMatches.includes(text)) {
          exactMatches.push(text);
          if (tag) exactTags.push(tag);
        }
      } else if (itemHasFolderMatch) {
        if (text && !folderMatches.includes(text)) {
          folderMatches.push(text);
          if (tag) folderTags.push(tag);
        }
      }
    }

    // Se houver matches exatos (no mesmo arquivo), prioriza-os totalmente
    const matchingTexts = exactMatches.length > 0 ? exactMatches : folderMatches;
    const matchedTags = exactMatches.length > 0 ? exactTags : folderTags;

    if (matchingTexts.length > 0) {
      return {
        text: matchingTexts.join('\n'),
        isFallback: false,
        matchedCount: matchingTexts.length,
        tags: matchedTags,
      };
    }

    // Palavras não localizadas nos títulos: seleciona o texto da tag Geral (definida como principal)
    return {
      text: getGeralSavedText(),
      isFallback: true,
      matchedCount: 0,
      tags: ['Geral'],
    };
  }

  function applyMatchingSavedText(matchedText, reason = '') {
    if (typeof matchedText !== 'string' || !matchedText) return false;
    state.text = matchedText;
    const textEl = rootEl?.querySelector('#cca-text');
    if (textEl) {
      textEl.value = matchedText;
    }
    persistUiFields();
    updateSaveTextButton();
    dlog(`[CCA] Input do texto a inserir atualizado (${reason}):`, matchedText);
    return true;
  }

  function checkAndUpdateInputWithFiles(files, pathOrSource = '', force = false) {
    const cleanSource = String(pathOrSource || '').trim();
    if (!force && cleanSource && cleanSource === lastProcessedPathForInput) {
      return;
    }
    if (cleanSource) {
      lastProcessedPathForInput = cleanSource;
    }

    const safeFiles = Array.isArray(files) ? files : [];
    const result = findMatchingSavedText(safeFiles);
    if (result && result.text) {
      const desc = result.isFallback
        ? `tag Geral (principal, nenhuma palavra localizada)`
        : `palavras localizadas nos arquivos [${result.tags.join(', ')}]`;
      applyMatchingSavedText(result.text, desc);
    }
  }

  /**
   * Extrai código de lote padronizado (ex.: CON-9BSL36, MAP-T8MW4U, CLS-GFP95M, SUM-A1B2C3).
   */
  function extractBatchCodeToken(text) {
    if (!text || typeof text !== 'string') return '';
    const matches = [];
    const rx = /(?:^|[^A-Za-z0-9])([A-Z]{2,6}-[A-Z0-9]{5,12})(?=$|[^A-Za-z0-9])/g;
    let m;
    while ((m = rx.exec(text)) !== null) {
      matches.push(m[1]);
    }
    if (matches.length > 0) {
      return matches[matches.length - 1];
    }
    return '';
  }

  /**
   * Converte URI file://, vscode://file/ ou cursor://file/ em caminho local decodificado.
   */
  function uriToLocalPath(raw) {
    const clean = String(raw || '').trim().replace(/^["']|["']$/g, '');
    if (/^file:\/\//i.test(clean)) {
      try {
        const u = new URL(clean);
        let p = decodeURIComponent(u.pathname || '');
        if (/^\/[a-zA-Z]:[\\/]/.test(p)) p = p.slice(1);
        if (u.host && u.host.toLowerCase() !== 'localhost') {
          p = `//${u.host}${p}`;
        }
        return p;
      } catch (_) {
        return '';
      }
    }
    const ideMatch = clean.match(/^(?:vscode|cursor|windsurf):\/\/file(\/.*)$/i);
    if (ideMatch) {
      try {
        let p = decodeURIComponent(ideMatch[1]);
        if (/^\/[a-zA-Z]:[\\/]/.test(p)) p = p.slice(1);
        return p;
      } catch (_) {
        return ideMatch[1];
      }
    }
    return '';
  }

  function stripTrailingFilename(pathStr) {
    const clean = String(pathStr || '').trim().replace(/[\\/]+$/, '');
    if (!clean) return '';
    const normalized = clean.replace(/\\/g, '/');
    if (/\.[a-zA-Z0-9]{1,5}$/.test(normalized)) {
      const idx = normalized.lastIndexOf('/');
      if (idx > 0) {
        return clean.slice(0, idx);
      }
    }
    return clean;
  }

  /**
   * Valida se a string representa estritamente um caminho de pasta válido do Windows ou Linux.
   * Rejeita textos comuns, frases, URLs HTTP, tags ou termos copiados (ex: "QIA- =INGLÊS=").
   */
  function isValidFolderPath(path) {
    if (!path || typeof path !== 'string') return false;
    const clean = path.trim().replace(/^["']|["']$/g, '');
    if (!clean || clean.includes('\n') || clean.includes('\r') || clean.length > 500) return false;

    // Rejeita URLs (ex: http://, https://)
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//i.test(clean)) return false;

    // Windows: Letra de unidade (ex: C:\..., D:/..., C:, C:\)
    if (/^[a-zA-Z]:([\\/].*)?$/i.test(clean)) return true;

    // Windows: Caminho de rede UNC (ex: \\servidor\pasta ou //servidor/pasta)
    if (/^(\\\\{2}|\/\/)[^\\/\0]+[\\/].+/i.test(clean)) return true;

    // Linux/Unix: Caminho absoluto iniciando com / (ex: /home/user, /mnt/c/...)
    if (/^\/[^/\0]+.*$/i.test(clean)) return true;

    // Linux/Unix: Caminho relativo à home (~/ ou ~\)
    if (/^~[\\/].+/i.test(clean)) return true;

    // Caminho relativo explícito (./ ou ../ ou .\ ou ..\)
    if (/^\.\.?[\\/].+/i.test(clean)) return true;

    // Caminho com subpastas (requer ao menos uma barra e sem caracteres proibidos de sistema de arquivos)
    if (/[\\/]/.test(clean)) {
      if (/[<>:"|?*]/.test(clean)) return false;
      return true;
    }

    return false;
  }

  /**
   * Resolve um caminho local, link (file://, http(s)://, vscode://) ou código de lote
   * da área de transferência em { targetPath, batchCode, fromLink }.
   */
  function resolveClipboardTarget(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const clean = rawText.trim().replace(/^["']|["']$/g, '');
    if (!clean || clean.includes('\n') || clean.includes('\r') || clean.length > 1000) return null;

    // 1. Links file:// ou IDE (vscode://file/...)
    const localFromUri = uriToLocalPath(clean);
    if (localFromUri && isValidFolderPath(localFromUri)) {
      const folderPath = stripTrailingFilename(localFromUri) || localFromUri;
      const batchFromFull = extractBatchCodeToken(localFromUri);
      const parts = folderPath.replace(/\\/g, '/').split('/').filter(Boolean);
      const batchCode = batchFromFull || parts[parts.length - 1] || '';
      return { targetPath: folderPath, batchCode, fromLink: true };
    }

    // 2. Links http:// ou https:// (ou outros links com query/path)
    if (/^https?:\/\//i.test(clean)) {
      try {
        const u = new URL(clean);
        for (const param of ['path', 'pasta', 'dir', 'folder', 'caminho', 'target']) {
          const val = u.searchParams.get(param);
          if (val) {
            const decoded = decodeURIComponent(val).trim().replace(/^["']|["']$/g, '');
            const nestedUri = uriToLocalPath(decoded) || decoded;
            if (isValidFolderPath(nestedUri)) {
              const folderPath = stripTrailingFilename(nestedUri) || nestedUri;
              const parts = folderPath.replace(/\\/g, '/').split('/').filter(Boolean);
              const batchCode = extractBatchCodeToken(nestedUri) || parts[parts.length - 1] || '';
              return { targetPath: folderPath, batchCode, fromLink: true };
            }
          }
        }
        for (const param of ['lote', 'batch', 'codigo', 'code']) {
          const val = u.searchParams.get(param);
          if (val) {
            const trimmed = val.trim();
            const token = extractBatchCodeToken(trimmed);
            if (token) {
              return { targetPath: token, batchCode: token, fromLink: true };
            }
            if (/^[A-Za-z0-9_-]{3,40}$/.test(trimmed)) {
              return { targetPath: trimmed, batchCode: trimmed, fromLink: true };
            }
          }
        }
        const urlToken =
          extractBatchCodeToken(decodeURIComponent(u.pathname || '')) ||
          extractBatchCodeToken(decodeURIComponent(u.hash || '')) ||
          extractBatchCodeToken(decodeURIComponent(u.search || ''));
        if (urlToken) {
          return { targetPath: urlToken, batchCode: urlToken, fromLink: true };
        }
      } catch (_) {}
      return null;
    }

    // 3. Caminho de pasta/arquivo local (Windows/Linux)
    if (isValidFolderPath(clean)) {
      const folderPath = stripTrailingFilename(clean) || clean;
      const parts = folderPath.replace(/\\/g, '/').split('/').filter(Boolean);
      const batchCode = extractBatchCodeToken(clean) || parts[parts.length - 1] || '';
      return { targetPath: folderPath, batchCode, fromLink: false };
    }

    // 4. Código de lote isolado ou nome de arquivo COMANDO (ex.: CON-9BSL36)
    const standaloneToken = extractBatchCodeToken(clean);
    if (standaloneToken && (clean === standaloneToken || /^COMANDO[\s_-]+/i.test(clean))) {
      return { targetPath: standaloneToken, batchCode: standaloneToken, fromLink: false };
    }

    return null;
  }

  function isValidSourceTarget(value) {
    return Boolean(resolveClipboardTarget(value));
  }

  function checkAndUpdateInputForPath(targetPath, force = false) {
    const resolved = resolveClipboardTarget(targetPath);
    if (!resolved) return;
    const clean = resolved.targetPath;
    if (!clean || clean.includes('\n') || clean.includes('\r') || clean.length > 500) return;
    if (!force && clean === lastProcessedPathForInput) return;

    // Registra imediatamente para evitar chamadas redundantes para o mesmo caminho
    lastProcessedPathForInput = clean;

    try {
      chrome.runtime.sendMessage({ type: 'cca-read-folder-files', path: clean }, (res) => {
        if (!res?.ok || !Array.isArray(res.files)) {
          if (lastProcessedPathForInput === clean) {
            lastProcessedPathForInput = '';
          }
          return;
        }
        checkAndUpdateInputWithFiles(res.files, clean, true);
      });
    } catch (_) {
      if (lastProcessedPathForInput === clean) {
        lastProcessedPathForInput = '';
      }
    }
  }

  function checkAndUpdateInputFromDroppedFiles(files) {
    if (!files || files.length === 0) return;
    const names = Array.from(files).map((f) => f.name).sort().join('|');
    if (names && names === lastProcessedFilesSigForInput) return;
    lastProcessedFilesSigForInput = names;
    checkAndUpdateInputWithFiles(Array.from(files), `arquivos-drag-drop:${names}`, true);
  }

  // ─── Detecção por site ───────────────────────────────────────────

  function host() {
    return location.hostname;
  }

  function isChatGPT() {
    return /chatgpt\.com$|chat\.openai\.com$/.test(host());
  }

  function isClaude() {
    return /claude\.ai$/.test(host());
  }

  function isGemini() {
    return /gemini\.google\.com$|aistudio\.google\.com$/.test(host());
  }

  function isGeminiApp() {
    return /gemini\.google\.com$/.test(host());
  }

  function isAIStudio() {
    return /aistudio\.google\.com$/.test(host());
  }

  function isDeepSeek() {
    return /chat\.deepseek\.com$/.test(host());
  }

  function isPerplexity() {
    return /perplexity\.ai$/.test(host());
  }

  function isNotebookLM() {
    return /notebooklm\.google\.com$|notebook\.google\.com$|notebooklm\.google$/.test(host());
  }

  // ─── Sincronização de modelo e nível de raciocínio entre abas ────

  const MODEL_PREFS_KEY = 'cca_model_prefs';
  let isAutoSelectingModel = false;
  let modelCaptureTimer = null;
  let modelSyncInFlight = false;
  let initialModelSyncCompleted = false;
  let lastObservedModelSnapshot = '';
  let lastModelAlertInfo = null; // { message, prefs }

  function getModelPlatformKey() {
    if (isChatGPT()) return 'chatgpt';
    if (isGeminiApp()) return 'gemini';
    if (isClaude()) return 'claude';
    if (isDeepSeek()) return 'deepseek';
    if (isAIStudio()) return 'aistudio';
    if (isPerplexity()) return 'perplexity';
    return null;
  }

  function cleanElementLabel(el) {
    if (!el) return '';
    try {
      const clone = el.cloneNode(true);
      const noise = clone.querySelectorAll(
        'svg, mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded, [aria-hidden="true"]'
      );
      for (const n of noise) n.remove();
      const raw = (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
      if (raw) {
        return raw
          .replace(/\b(keyboard_arrow_down|arrow_drop_down|expand_more|chevron_down|unfold_more)\b/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
      }
    } catch {
      // ignore
    }
    return (el.getAttribute('aria-label') || el.textContent || '')
      .replace(/\b(keyboard_arrow_down|arrow_drop_down|expand_more|chevron_down|unfold_more)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeModelKey(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9.+]+/g, ' ')
      .trim();
  }

  function modelLabelsMatch(current, target, { allowSubstring = false } = {}) {
    const a = normalizeModelKey(current);
    const b = normalizeModelKey(target);
    if (!a || !b) return false;
    if (a === b) return true;
    if (!allowSubstring) return false;
    // Usado apenas ao buscar item correspondente em menus (ex.: "Ajuda no dia a dia 4 Hydrogen" contém "Hydrogen")
    if (b.length >= 2 && a.includes(b)) return true;
    if (a.length >= 2 && b.includes(a)) return true;
    return false;
  }

  function splitModelAndReasoningSuffix(rawLabel) {
    const clean = String(rawLabel || '').replace(/\s+/g, ' ').trim();
    if (!clean) return { modelLabel: '', reasoningLabel: '' };
    const m = clean.match(
      /^(.*?)\s*(Baixo|M[eé]dio|Alto|M[aá]ximo|Low|Medium|High|Max|Padr[aã]o|Estendido|Leve|Pesado|Standard|Extended|Light|Heavy)$/i
    );
    if (m && m[1].trim()) {
      return { modelLabel: m[1].trim(), reasoningLabel: m[2].trim() };
    }
    return { modelLabel: clean, reasoningLabel: '' };
  }

  function findModelSelectorButton() {
    const platform = getModelPlatformKey();
    if (!platform) return null;

    if (platform === 'chatgpt') {
      const direct = queryAll(
        'button[data-testid="model-switcher-dropdown-button"], [data-testid*="model-switcher"] button'
      ).find((b) => !b.closest('#cca-root'));
      if (direct) return direct;
      return (
        queryAll('header button[aria-haspopup="menu"], main button[aria-haspopup="menu"]').find((b) => {
          if (b.closest('#cca-root')) return false;
          const t = cleanElementLabel(b);
          return /\b(chatgpt|gpt|o1|o3|o4|auto|instant|thinking|pro)\b/i.test(t);
        }) || null
      );
    }

    if (platform === 'gemini') {
      const direct = queryAll(
        'bard-mode-switcher button, button[data-test-id="bard-mode-menu-button"], [data-test-id="model-selector"] button, .gds-mode-switch-button'
      ).find((b) => !b.closest('#cca-root'));
      if (direct) return direct;
      return (
        queryAll('button[aria-haspopup="menu"], button[aria-haspopup="listbox"]').find((b) => {
          if (b.closest('#cca-root')) return false;
          const aria = (b.getAttribute('aria-label') || '').toLowerCase();
          const t = cleanElementLabel(b).toLowerCase();
          return (
            /model|modelo|mode|modo|alternar/.test(aria) ||
            /\b(flash|pro|thinking|raciocinio|rápido|rapido|2\.5|2\.0|3\.0)\b/i.test(t)
          );
        }) || null
      );
    }

    if (platform === 'claude') {
      const direct = queryAll('button[data-testid="model-selector-dropdown"]').find(
        (b) => !b.closest('#cca-root')
      );
      if (direct) return direct;
      return (
        queryAll('button[aria-haspopup="menu"], button[aria-haspopup="listbox"]').find((b) => {
          if (b.closest('#cca-root')) return false;
          const t = cleanElementLabel(b);
          return /\b(claude|sonnet|opus|haiku)\b/i.test(t);
        }) || null
      );
    }

    if (platform === 'aistudio') {
      return (
        queryAll(
          'ms-model-selector button, ms-model-selector [role="combobox"], mat-select[aria-label*="model" i]'
        ).find((b) => !b.closest('#cca-root')) || null
      );
    }

    if (platform === 'perplexity') {
      return (
        queryAll(
          'button[data-testid*="model" i], button[aria-label*="Model" i], button[aria-label*="Modelo" i]'
        ).find((b) => !b.closest('#cca-root')) || null
      );
    }

    return null;
  }

  function findModelMenuOptions() {
    const platform = getModelPlatformKey();
    let selectors = [
      '[role="menu"] [role="menuitem"]',
      '[role="menu"] [role="menuitemradio"]',
      '[role="listbox"] [role="option"]',
      '[data-radix-popper-content-wrapper] [role="menuitem"]',
      '[data-radix-popper-content-wrapper] [role="menuitemradio"]',
      '[data-radix-popper-content-wrapper] [role="option"]',
    ];
    if (platform === 'gemini' || platform === 'aistudio') {
      selectors = [
        '.cdk-overlay-pane [role="menuitem"]',
        '.cdk-overlay-pane [role="menuitemradio"]',
        '.cdk-overlay-pane [role="option"]',
        '.cdk-overlay-pane button.mat-mdc-menu-item',
        '.cdk-overlay-pane mat-option',
        'mat-menu-panel button',
        ...selectors,
      ];
    } else if (platform === 'chatgpt') {
      selectors = ['[data-testid^="model-switcher-"]', ...selectors];
    }

    const seen = new Set();
    const out = [];
    for (const sel of selectors) {
      for (const el of queryAll(sel)) {
        if (el.closest('#cca-root') || seen.has(el)) continue;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        const label = cleanElementLabel(el);
        if (!label) continue;
        seen.add(el);
        out.push({ el, label });
      }
    }
    return out;
  }

  function findReasoningControls() {
    const platform = getModelPlatformKey();
    if (!platform) return [];

    if (platform === 'deepseek') {
      return queryAll('button, [role="button"]').filter((b) => {
        if (b.closest('#cca-root')) return false;
        const t = cleanElementLabel(b);
        return /deepthink|\br1\b/i.test(t);
      });
    }

    const selectors = [
      'button[data-testid*="thinking" i]',
      'button[data-testid*="reason" i]',
      'button[data-testid*="effort" i]',
      'button[aria-label*="thinking" i]',
      'button[aria-label*="reason" i]',
      'button[aria-label*="effort" i]',
      'button[aria-label*="racioc" i]',
      'button[aria-label*="esfor" i]',
      'button[aria-label*="pensar" i]',
      '[role="switch"][aria-label*="thinking" i]',
      '[role="switch"][aria-label*="racioc" i]',
      '[role="switch"][aria-label*="pensar" i]',
      'mat-select[aria-label*="thinking" i]',
    ];
    const seen = new Set();
    const list = [];
    for (const sel of selectors) {
      for (const el of queryAll(sel)) {
        if (el.closest('#cca-root')) continue;
        if (seen.has(el)) continue;
        seen.add(el);
        list.push(el);
      }
    }

    if (list.length === 0 && (platform === 'chatgpt' || platform === 'claude' || platform === 'aistudio')) {
      const scope =
        platform === 'chatgpt'
          ? queryAll('form button, [data-testid*="composer"] button, button, [role="button"], [role="switch"]')
          : queryAll('button, [role="button"], [role="switch"]');
      for (const el of scope) {
        if (el.closest('#cca-root') || seen.has(el)) continue;
        const t = cleanElementLabel(el);
        const aria = (el.getAttribute('aria-label') || '').trim();
        const combined = `${t} ${aria}`;
        if (
          /^(thinking|extended thinking|racioc[ií]nio|pensar|standard|extended|light|heavy|low|medium|high|max|padr[aã]o|estendido|leve|pesado|baixo|m[eé]dio|alto|m[aá]ximo)(\s*(·|:|-|\s)\s*(thinking|racioc[ií]nio|effort|esfor[cç]o|padr[aã]o|estendido|leve|pesado|low|medium|high|standard|extended|light|heavy))?$/i.test(
            t
          ) ||
          /\b(effort|esfor[cç]o|thinking\s+effort|n[ií]vel\s+de\s+esfor[cç]o)\b/i.test(combined)
        ) {
          seen.add(el);
          list.push(el);
        }
      }
    }
    return list;
  }

  function readReasoningState(controls) {
    if (!controls || controls.length === 0) return '';
    const el = controls[0];
    const role = el.getAttribute('role') || '';
    const ariaPressed = el.getAttribute('aria-pressed');
    const ariaChecked = el.getAttribute('aria-checked');
    const dataState = el.getAttribute('data-state');
    const label = cleanElementLabel(el);

    if (role === 'switch' || ariaPressed !== null || ariaChecked !== null || dataState === 'checked' || dataState === 'unchecked') {
      const active =
        ariaPressed === 'true' ||
        ariaChecked === 'true' ||
        dataState === 'checked' ||
        el.classList.contains('ds-toggle-button--selected');
      return `${label || 'Thinking'}:${active ? 'ON' : 'OFF'}`;
    }

    // Controle tipo dropdown/pill cujo próprio texto indica o nível (ex: "Extended", "High", "Thinking")
    return label;
  }

  function readCurrentModelAndReasoning() {
    const platform = getModelPlatformKey();
    const modelBtn = findModelSelectorButton();
    const rawModelLabel = modelBtn ? cleanElementLabel(modelBtn) : '';
    const reasoningControls = findReasoningControls();
    let modelLabel = rawModelLabel;
    let reasoningLabel = readReasoningState(reasoningControls);

    if (platform === 'gemini' && rawModelLabel && !reasoningLabel) {
      const split = splitModelAndReasoningSuffix(rawModelLabel);
      modelLabel = split.modelLabel;
      reasoningLabel = split.reasoningLabel;
    }

    return { modelLabel, reasoningLabel, hasAnyControl: !!(modelBtn || reasoningControls.length) };
  }

  function getSavedModelPrefs() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([MODEL_PREFS_KEY], (res) => {
          resolve(res && typeof res[MODEL_PREFS_KEY] === 'object' ? res[MODEL_PREFS_KEY] : {});
        });
      } catch {
        resolve({});
      }
    });
  }

  function saveModelPrefForPlatform(platform, pref) {
    if (!platform) return;
    getSavedModelPrefs().then((all) => {
      const next = {
        ...all,
        [platform]: {
          modelLabel: pref.modelLabel || '',
          reasoningLabel: pref.reasoningLabel || '',
          updatedAt: Date.now(),
        },
      };
      chrome.storage.local.set({ [MODEL_PREFS_KEY]: next });
      dlog('modelo salvo para', platform, next[platform]);
    });
  }

  function showModelSelectionAlert(message, prefs = null) {
    lastModelAlertInfo = { message, prefs };
    if (!rootEl) return;
    const box = rootEl.querySelector('#cca-model-alert');
    const body = rootEl.querySelector('#cca-model-alert-body');
    if (!box || !body) return;
    const targetDesc = [
      prefs?.modelLabel ? `Modelo: <strong>${escapeHtml(prefs.modelLabel)}</strong>` : '',
      prefs?.reasoningLabel ? `Raciocínio: <strong>${escapeHtml(prefs.reasoningLabel)}</strong>` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    body.innerHTML =
      `${escapeHtml(message)}` +
      (targetDesc ? `<div style="margin-top:4px;">${targetDesc}</div>` : '') +
      `<div style="margin-top:4px;"><strong>Selecione manualmente o modelo/nível de raciocínio no chat.</strong></div>`;
    box.style.display = 'block';
    openPanel();
  }

  function clearModelSelectionAlert() {
    lastModelAlertInfo = null;
    if (!rootEl) return;
    const box = rootEl.querySelector('#cca-model-alert');
    if (box) box.style.display = 'none';
  }

  function closeOpenMenusWithEscape() {
    try {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true })
      );
    } catch {
      // ignore
    }
  }

  async function applyReasoningPreference(targetReasoning) {
    if (!targetReasoning) return { ok: true };
    const platform = getModelPlatformKey();

    if (platform === 'gemini') {
      const modelBtn = findModelSelectorButton();
      if (!modelBtn) {
        return { ok: false, error: 'Botão seletor de modelo do Gemini não encontrado.' };
      }
      modelBtn.click();
      await sleep(350);

      const levelTrigger =
        document.querySelector('.cdk-overlay-pane gem-menu-item[value="thinking_level"]') ||
        Array.from(document.querySelectorAll('.cdk-overlay-pane [role="menuitem"]')).find((el) =>
          /n[ií]vel\s+de\s+racioc[ií]nio|thinking\s+level|reasoning/i.test(cleanElementLabel(el))
        );

      if (!levelTrigger) {
        closeOpenMenusWithEscape();
        return { ok: false, error: `Submenu "Nível de raciocínio" não encontrado para selecionar "${targetReasoning}".` };
      }

      try {
        levelTrigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      } catch {
        // ignore
      }
      levelTrigger.click();

      let subOptions = [];
      for (let i = 0; i < 6; i++) {
        await sleep(250);
        const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane'));
        const targetPane = panes.length > 1 ? panes[panes.length - 1] : panes[0];
        if (!targetPane) continue;
        const candidates = Array.from(
          targetPane.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"], button')
        ).filter((el) => !el.closest('#cca-root') && visible(el));
        subOptions = candidates
          .map((el) => ({ el, label: cleanElementLabel(el) }))
          .filter((o) => o.label && !/n[ií]vel\s+de\s+racioc[ií]nio|thinking\s+level/i.test(o.label));
        if (subOptions.length > 0) break;
      }

      const targetNorm = normalizeModelKey(targetReasoning);
      const match =
        subOptions.find((o) => normalizeModelKey(o.label).startsWith(targetNorm)) ||
        subOptions.find((o) => modelLabelsMatch(o.label, targetReasoning, { allowSubstring: true }));

      if (!match) {
        closeOpenMenusWithEscape();
        await sleep(150);
        closeOpenMenusWithEscape();
        return { ok: false, error: `Nível de raciocínio "${targetReasoning}" não encontrado no submenu.` };
      }

      match.el.click();
      await sleep(400);
      closeOpenMenusWithEscape();
      return { ok: true };
    }

    const controls = findReasoningControls();
    if (!controls.length) {
      return { ok: false, error: `Controle de raciocínio "${targetReasoning}" não encontrado.` };
    }

    const current = readReasoningState(controls);
    if (modelLabelsMatch(current, targetReasoning)) {
      return { ok: true };
    }

    const el = controls[0];
    const toggleMatch = targetReasoning.match(/^(.*):(ON|OFF)$/i);
    if (toggleMatch) {
      const wantOn = toggleMatch[2].toUpperCase() === 'ON';
      const curOn = /:ON$/i.test(current);
      if (wantOn !== curOn) {
        el.click();
        await sleep(350);
      }
      const after = readReasoningState(findReasoningControls());
      if ((wantOn && /:ON$/i.test(after)) || (!wantOn && /:OFF$/i.test(after))) {
        return { ok: true };
      }
      return { ok: false, error: `Não foi possível alternar o raciocínio para "${targetReasoning}".` };
    }

    // Controle tipo dropdown/menu de nível de raciocínio
    el.click();
    await sleep(350);
    const options = findModelMenuOptions();
    const match =
      options.find((o) => normalizeModelKey(o.label) === normalizeModelKey(targetReasoning)) ||
      options.find((o) => modelLabelsMatch(o.label, targetReasoning, { allowSubstring: true }));
    if (match) {
      match.el.click();
      await sleep(400);
      return { ok: true };
    }
    closeOpenMenusWithEscape();
    return { ok: false, error: `Nível de raciocínio "${targetReasoning}" não encontrado.` };
  }

  async function applySavedModelPreference(rawPref) {
    const platform = getModelPlatformKey();
    if (!platform || !rawPref || (!rawPref.modelLabel && !rawPref.reasoningLabel)) return;
    let pref = rawPref;
    if (platform === 'gemini' && pref.modelLabel && !pref.reasoningLabel) {
      const split = splitModelAndReasoningSuffix(pref.modelLabel);
      if (split.reasoningLabel) {
        pref = { ...pref, modelLabel: split.modelLabel, reasoningLabel: split.reasoningLabel };
      }
    }
    if (modelSyncInFlight) return;
    modelSyncInFlight = true;
    isAutoSelectingModel = true;

    try {
      // Aguarda o seletor montar na SPA ao abrir a aba (até 12s)
      let ready = false;
      for (let i = 0; i < 30; i++) {
        const cur = readCurrentModelAndReasoning();
        if (cur.hasAnyControl) {
          ready = true;
          break;
        }
        await sleep(400);
      }

      if (!ready) {
        showModelSelectionAlert(
          'Não foi possível localizar o seletor de modelo na página a tempo.',
          pref
        );
        return;
      }

      const initial = readCurrentModelAndReasoning();
      const modelAlreadyOk = !pref.modelLabel || modelLabelsMatch(initial.modelLabel, pref.modelLabel);
      const reasoningAlreadyOk =
        !pref.reasoningLabel || modelLabelsMatch(initial.reasoningLabel, pref.reasoningLabel);

      if (modelAlreadyOk && reasoningAlreadyOk) {
        clearModelSelectionAlert();
        return;
      }

      if (pref.modelLabel && !modelAlreadyOk) {
        const modelBtn = findModelSelectorButton();
        if (!modelBtn) {
          showModelSelectionAlert('Botão seletor de modelo não encontrado.', pref);
          return;
        }
        modelBtn.click();
        let options = [];
        for (let i = 0; i < 6; i++) {
          await sleep(300);
          options = findModelMenuOptions();
          if (options.length > 0) break;
        }
        if (options.length === 0) {
          closeOpenMenusWithEscape();
          showModelSelectionAlert('O menu de modelos não abriu automaticamente.', pref);
          return;
        }

        const targetNorm = normalizeModelKey(pref.modelLabel);
        const match =
          options.find((o) => normalizeModelKey(o.label) === targetNorm) ||
          options.find((o) => modelLabelsMatch(o.label, pref.modelLabel, { allowSubstring: true }));

        if (!match) {
          closeOpenMenusWithEscape();
          showModelSelectionAlert(
            `Modelo "${pref.modelLabel}" não encontrado na lista disponível.`,
            pref
          );
          return;
        }

        match.el.click();
        await sleep(500);
      }

      if (pref.reasoningLabel && !reasoningAlreadyOk) {
        const rRes = await applyReasoningPreference(pref.reasoningLabel);
        if (!rRes.ok) {
          showModelSelectionAlert(rRes.error, pref);
          return;
        }
      }

      await sleep(300);
      const finalState = readCurrentModelAndReasoning();
      const finalModelOk =
        !pref.modelLabel || modelLabelsMatch(finalState.modelLabel, pref.modelLabel);
      const finalReasoningOk =
        !pref.reasoningLabel ||
        modelLabelsMatch(finalState.reasoningLabel, pref.reasoningLabel);

      if (!finalModelOk || !finalReasoningOk) {
        showModelSelectionAlert(
          'O modelo ou nível de raciocínio selecionado não pôde ser confirmado.',
          pref
        );
        return;
      }

      clearModelSelectionAlert();
      dlog('modelo aplicado automaticamente:', finalState);
    } catch (err) {
      dlog('applySavedModelPreference erro:', err);
      showModelSelectionAlert(
        `Erro ao selecionar modelo automaticamente (${err?.message || 'erro desconhecido'}).`,
        pref
      );
    } finally {
      isAutoSelectingModel = false;
      modelSyncInFlight = false;
    }
  }

  function scheduleCaptureModelPreference() {
    const platform = getModelPlatformKey();
    if (!platform) return;
    if (modelCaptureTimer) clearTimeout(modelCaptureTimer);
    modelCaptureTimer = setTimeout(() => {
      modelCaptureTimer = null;
      if (isAutoSelectingModel) return;
      const cur = readCurrentModelAndReasoning();
      if (!cur.modelLabel && !cur.reasoningLabel) return;
      saveModelPrefForPlatform(platform, cur);
      clearModelSelectionAlert();
    }, 450);
  }

  function setupModelPreferenceListeners() {
    const platform = getModelPlatformKey();
    if (!platform) return;

    const handleInteraction = (e) => {
      if (!e.isTrusted || isAutoSelectingModel) return;
      const target = e.target;
      if (!target || target.closest?.('#cca-root')) return;

      const inMenu = !!target.closest?.(
        '[role="menu"], [role="listbox"], .cdk-overlay-pane, [data-radix-popper-content-wrapper], mat-menu-panel'
      );
      const modelBtn = findModelSelectorButton();
      const clickedModelBtn = modelBtn && (target === modelBtn || modelBtn.contains(target));
      const reasoningControls = findReasoningControls();
      const clickedReasoning = reasoningControls.some(
        (ctrl) => target === ctrl || ctrl.contains(target)
      );

      if (inMenu || clickedModelBtn || clickedReasoning) {
        scheduleCaptureModelPreference();
      }
    };

    document.addEventListener('pointerdown', handleInteraction, true);
    document.addEventListener('click', handleInteraction, true);

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[MODEL_PREFS_KEY]) return;
        dlog('preferência de modelo atualizada em outra aba');
      });
    } catch {
      // ignore
    }
  }

  function syncModelIfChangedByUser() {
    if (!initialModelSyncCompleted || isAutoSelectingModel || modelSyncInFlight) return;
    if (pageLikelyBackgrounded()) return;
    const platform = getModelPlatformKey();
    if (!platform) return;
    const cur = readCurrentModelAndReasoning();
    if (!cur.modelLabel && !cur.reasoningLabel) return;
    const sig = `${cur.modelLabel}|||${cur.reasoningLabel}`;
    if (!lastObservedModelSnapshot) {
      lastObservedModelSnapshot = sig;
      return;
    }
    if (sig !== lastObservedModelSnapshot) {
      lastObservedModelSnapshot = sig;
      saveModelPrefForPlatform(platform, cur);
      clearModelSelectionAlert();
    }
  }

  async function requestModelPrefFromPeers(platform) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'cca-sync-model-from-peers', platform }, (res) => {
          if (chrome.runtime.lastError || !res?.ok || !res.pref) {
            resolve(null);
            return;
          }
          resolve(res.pref);
        });
      } catch {
        resolve(null);
      }
    });
  }

  async function initModelSyncOnTabOpen() {
    const platform = getModelPlatformKey();
    if (!platform) return;
    setupModelPreferenceListeners();
    try {
      const allPrefs = await getSavedModelPrefs();
      let pref = allPrefs[platform];
      if (!pref || (!pref.modelLabel && !pref.reasoningLabel)) {
        pref = await requestModelPrefFromPeers(platform);
      }
      if (pref && (pref.modelLabel || pref.reasoningLabel)) {
        await applySavedModelPreference(pref);
      }
    } finally {
      const cur = readCurrentModelAndReasoning();
      if (cur.modelLabel || cur.reasoningLabel) {
        lastObservedModelSnapshot = `${cur.modelLabel}|||${cur.reasoningLabel}`;
      }
      initialModelSyncCompleted = true;
    }
  }

  function visible(el) {
    if (!el) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function queryAll(sel, { requireVisible = true } = {}) {
    const list = Array.from(document.querySelectorAll(sel));
    return requireVisible ? list.filter(visible) : list;
  }

  function findStopButton() {
    const selectors = [
      'button[data-testid="stop-button"]',
      'button[aria-label="Stop streaming"]',
      'button[aria-label="Stop generating"]',
      'button[aria-label="Stop Response"]',
      'button[aria-label="Stop response"]',
      'button[aria-label="Parar de gerar"]',
      'button[aria-label="Parar resposta"]',
      'button[aria-label="Parar"]',
      'button[aria-label="Interromper resposta"]',
    ];
    for (const sel of selectors) {
      const el = queryAll(sel)[0];
      if (el) return el;
    }
    for (const btn of queryAll('button')) {
      const t = (btn.getAttribute('aria-label') || btn.getAttribute('title') || '')
        .trim()
        .toLowerCase();
      if (
        t === 'stop' ||
        t === 'parar' ||
        t.includes('stop streaming') ||
        t.includes('stop generating') ||
        t.includes('stop response') ||
        t.includes('parar de gerar') ||
        t.includes('parar resposta') ||
        t.includes('parar gera') ||
        t.includes('interromper')
      ) {
        return btn;
      }
      // Ícone quadrado de stop sem label útil (ChatGPT) ou mat-icon stop (Gemini)
      if (
        (btn.querySelector('svg') &&
          (btn.closest('form') || btn.closest('[class*="composer"]')) &&
          /stop|square|rect/i.test(btn.innerHTML) &&
          !/send|enviar|submit/i.test(t)) ||
        (isGemini() &&
          !btn.closest('#cca-root') &&
          !/send|enviar|submit|voice|voz|ditar|dictate|mic/i.test(t) &&
          (() => {
            const icon = btn.querySelector('mat-icon');
            if (!icon) return false;
            const name = (
              icon.getAttribute('data-mat-icon-name') ||
              icon.getAttribute('fonticon') ||
              icon.textContent ||
              ''
            )
              .trim()
              .toLowerCase();
            return name === 'stop' || name === 'stop_circle';
          })())
      ) {
        // Heurística fraca — só se send-button sumiu
        if (!document.querySelector('button[data-testid="send-button"]')) return btn;
      }
    }
    return null;
  }

  /** Sinais confiáveis: só existem no DOM enquanto a IA realmente gera. */
  function hasHardStreamingSignal() {
    if (findStopButton()) return true;
    if (isGemini() && !pageLikelyBackgrounded()) {
      const responses = document.querySelectorAll('model-response');
      const lastMr = responses.length ? responses[responses.length - 1] : null;
      if (lastMr) {
        const footer = lastMr.querySelector('.response-footer');
        if (footer && !footer.classList.contains('complete')) return true;
      }
    }
    return !!document.querySelector('.result-streaming, [data-is-streaming="true"]');
  }

  /**
   * Sinais fracos: blocos de thinking/reasoning ficam no DOM depois que a
   * resposta termina (Claude/ChatGPT), então sozinhos não provam geração.
   */
  function hasSoftStreamingSignal() {
    if (queryAll('[data-testid*="thinking"], [data-testid*="reasoning"]').length) {
      return true;
    }
    // ChatGPT: logo após nosso envio o send-button some antes do stop aparecer.
    if (
      isChatGPT() &&
      state.phase !== 'idle' &&
      Date.now() - state.lastSendAt > 600 &&
      Date.now() - state.lastSendAt < 15000
    ) {
      const send = document.querySelector('button[data-testid="send-button"]');
      // Composer vazio no ChatGPT mostra o botão de voz no lugar do send —
      // isso é estado idle, não geração.
      const voice = document.querySelector(
        'button[data-testid="composer-speech-button"], button[aria-label*="voice" i], button[aria-label*="dictation" i], button[aria-label*="ditar" i]'
      );
      if (!send && !voice) return true;
    }
    return false;
  }

  function isSendButtonReady() {
    const btn =
      document.querySelector('button[data-testid="send-button"]') ||
      queryAll('button[aria-label="Send message"], button[aria-label="Send Message"], button[aria-label*="Enviar mensagem" i]')[0];
    if (!btn) return false;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
    return visible(btn);
  }

  function isGenerating() {
    if (hasHardStreamingSignal()) return true;
    if (hasSoftStreamingSignal()) {
      // Sinal fraco pode ser um bloco de thinking de resposta JÁ concluída
      // preso no DOM. Se o texto da conversa está parado há ~3s, ignora.
      if (replyStableFor(3200) || state.stableTicks >= 8) return false;
      return true;
    }
    return false;
  }

  function replyStableFor(ms) {
    return state.replyStableSince > 0 && Date.now() - state.replyStableSince >= ms;
  }

  function pageLikelyBackgrounded() {
    try {
      return document.hidden || document.visibilityState === 'hidden';
    } catch {
      return false;
    }
  }

  /** Última bolha conhecida do assistente nas interfaces suportadas. */
  function getLastAssistantReplyInfo() {
    const selectors = [
      '[data-message-author-role="assistant"]',
      '[data-turn="assistant"]',
      'section[data-turn="assistant"]',
      '.font-claude-message',
      '.font-claude-response',
      '[data-is-streaming]',
      'model-response',
    ];
    for (const selector of selectors) {
      const list = Array.from(document.querySelectorAll(selector)).filter(
        (el) => !el.closest('#cca-root')
      );
      if (!list.length) continue;
      const el = list[list.length - 1];
      if (!el) continue;
      return { element: el, count: list.length, source: selector };
    }
    return { element: null, count: null, source: '' };
  }

  function getLastAssistantReplyElement() {
    return getLastAssistantReplyInfo().element;
  }

  function getReadableText(el) {
    if (!el) return '';
    const inner = (el.innerText || '').trim();
    const content = (el.textContent || '').trim();
    // Em abas em segundo plano (ex.: Gemini), elementos sem layout/paint
    // podem retornar innerText vazio ou apenas o cabeçalho ("O Gemini disse")
    // enquanto textContent já contém toda a resposta.
    if (!inner) return content;
    if (pageLikelyBackgrounded() && content.length > inner.length + 40) {
      return content;
    }
    return inner;
  }

  /** Snapshot da última resposta — texto e nó, para detectar respostas muito rápidas. */
  function getLastReplySnapshot() {
    const info = getLastAssistantReplyInfo();
    const reply = info.element;
    if (reply) {
      const t = getReadableText(reply);
      return {
        element: reply,
        signature: t ? `${t.length}:${t.slice(-80)}` : '',
        count: info.count,
        source: info.source,
      };
    }
    // Genérico: texto do conteúdo principal (painel fica fora do <main>).
    const main = document.querySelector('main, [role="main"]');
    if (main && !main.contains(document.getElementById('cca-root'))) {
      const t = getReadableText(main);
      return {
        element: main,
        signature: t ? `${t.length}:${t.slice(-80)}` : '',
        count: null,
        source: 'main',
      };
    }
    return { element: null, signature: '', count: null, source: '' };
  }

  // ─── Modo contagem (marcador do usuário) ─────────────────────────

  function parseMarkerStrings(raw = state.marker) {
    const unique = new Map();
    for (const part of String(raw || '').split(';')) {
      const value = part.trim();
      if (!value) continue;
      const key = value.toLocaleLowerCase();
      if (!unique.has(key)) unique.set(key, value);
    }
    return [...unique.values()];
  }

  function markerActive() {
    return parseMarkerStrings().length > 0 && state.minNew >= 1;
  }

  function countIn(text, needle) {
    if (!needle) return 0;
    let count = 0;
    let i = 0;
    while ((i = text.indexOf(needle, i)) !== -1) {
      count += 1;
      i += needle.length;
    }
    return count;
  }

  function markerCountsIn(text, markers = parseMarkerStrings()) {
    const haystack = String(text || '').toLocaleLowerCase();
    return markers.map((marker) => ({
      marker,
      count: countIn(haystack, marker.toLocaleLowerCase()),
    }));
  }

  /**
   * Marcadores que começam com Markdown de negrito perdem os delimitadores
   * quando a resposta é renderizada ("**Item" vira <strong>Item...</strong>).
   * Conta essa forma renderizada sem reduzir o marcador a "Item" no texto
   * inteiro, o que geraria muitos falsos positivos.
   */
  function renderedBoldMarkerCount(root, marker) {
    if (!root?.querySelectorAll) return 0;
    const opener = marker.startsWith('**') ? '**' : marker.startsWith('__') ? '__' : '';
    if (!opener) return 0;

    const hasClosing = marker.length > opener.length * 2 && marker.endsWith(opener);
    const visibleText = marker
      .slice(opener.length, hasClosing ? -opener.length : undefined)
      .toLocaleLowerCase();
    if (!visibleText) return 0;

    let nodes;
    try {
      nodes = Array.from(root.querySelectorAll('strong, b'));
      if (root.matches?.('strong, b')) nodes.unshift(root);
    } catch {
      return 0;
    }

    // Evita contar duas vezes uma marcação incomum como <strong><b>Item</b></strong>.
    const unique = [...new Set(nodes)].filter(
      (node, _index, all) =>
        !all.some((parent) => parent !== node && parent.contains?.(node))
    );
    return unique.reduce((total, node) => {
      const text = getReadableText(node).toLocaleLowerCase();
      const matches = hasClosing ? text === visibleText : text.startsWith(visibleText);
      return total + (matches ? 1 : 0);
    }, 0);
  }

  function markerCountsInElement(root, markers = parseMarkerStrings()) {
    const text = getReadableText(root);
    const literal = markerCountsIn(text, markers);
    return literal.map((item) => ({
      marker: item.marker,
      count: item.count + renderedBoldMarkerCount(root, item.marker),
    }));
  }

  function countMarkerStringsIn(text, markers = parseMarkerStrings()) {
    return markerCountsIn(text, markers).reduce(
      (total, item) => total + item.count,
      0
    );
  }

  /**
   * Total de ocorrências do marcador no conteúdo da página (fora do painel).
   * Usa o <body> inteiro: em apps como o NotebookLM o chat fica fora do
   * <main>, o que zerava a contagem. O texto do próprio painel é descontado.
   */
  function countMarkerDetails() {
    const markers = parseMarkerStrings();
    if (!markers.length) return { total: 0, items: [] };
    const body = document.body;
    if (!body) return { total: 0, items: markers.map((marker) => ({ marker, count: 0 })) };
    const bodyCounts = markerCountsInElement(body, markers);
    const panel = document.getElementById('cca-root');
    const panelCounts = panel
      ? markerCountsInElement(panel, markers)
      : markers.map((marker) => ({ marker, count: 0 }));
    const items = bodyCounts.map((item, index) => ({
      marker: item.marker,
      count: Math.max(0, item.count - panelCounts[index].count),
    }));
    return {
      total: items.reduce((sum, item) => sum + item.count, 0),
      items,
    };
  }

  function countMarker() {
    return countMarkerDetails().total;
  }

  function markerKey(marker) {
    return String(marker || '').trim().toLocaleLowerCase();
  }

  function getMarkerMax(marker) {
    const key = markerKey(marker);
    if (!key) return 0;
    if (state.markerMax && Number.isFinite(state.markerMax[key])) {
      return Math.max(0, state.markerMax[key]);
    }
    if (Number.isFinite(DEFAULT_MARKER_MAX[key])) {
      return Math.max(0, DEFAULT_MARKER_MAX[key]);
    }
    return 0;
  }

  function checkMarkerMaxExceeded(details = countMarkerDetails()) {
    if (!details?.items?.length) return null;
    const exceeded = [];
    for (const item of details.items) {
      const max = getMarkerMax(item.marker);
      if (max >= 1 && item.count >= max) {
        exceeded.push({ marker: item.marker, count: item.count, max });
      }
    }
    return exceeded.length ? exceeded : null;
  }

  function formatExceededMessage(exceededList) {
    if (!Array.isArray(exceededList) || !exceededList.length) return '';
    return exceededList
      .map((item) => `<strong>${escapeHtml(item.marker)}</strong> (${item.count}/${item.max})`)
      .join(', ');
  }

  function markerCountMap(items = []) {
    return Object.fromEntries(items.map((item) => [markerKey(item.marker), item.count]));
  }

  /**
   * Confere a lista na última resposta conhecida. Quando o site não expõe uma
   * bolha de assistente reconhecível, usa as novas ocorrências do ciclo.
   */
  function responseMarkerStatus() {
    const markers = parseMarkerStrings();
    if (!markers.length) {
      return { required: false, satisfied: true, count: 0, matched: [], source: 'disabled' };
    }

    const reply = getLastAssistantReplyElement();
    if (reply) {
      const counts = markerCountsInElement(reply, markers).map((item) => item.count);
      const matched = markers.filter((_marker, index) => counts[index] > 0);
      const count = counts.length ? Math.max(...counts) : 0;
      return {
        required: true,
        satisfied: counts.some((value) => value >= state.minNew),
        count,
        matched,
        source: 'last-reply',
      };
    }

    const counts = markers.map((marker) => {
      const key = markerKey(marker);
      const baseline = state.markerBaselineCounts?.[key];
      const last = state.markerLastCounts?.[key];
      return Number.isFinite(baseline) && Number.isFinite(last)
        ? Math.max(0, last - baseline)
        : 0;
    });
    const matched = markers.filter((_marker, index) => counts[index] > 0);
    const count = counts.length ? Math.max(...counts) : 0;
    return {
      required: true,
      satisfied: counts.some((value) => value >= state.minNew),
      count,
      matched,
      source: 'page-delta',
    };
  }

  function markerRequirementStatusHtml(status = responseMarkerStatus()) {
    const expected = parseMarkerStrings()
      .map((marker) => `"${escapeHtml(marker)}"`)
      .join(' ou ');
    return (
      `Resposta concluída, mas ainda não contém ${expected}. ` +
      `Aguardando uma resposta válida sem parar a extensão… ` +
      `(<strong>${status.count}/${state.minNew}</strong>)`
    );
  }

  function resetMarkerCounters(baseline = null) {
    const details = baseline && Array.isArray(baseline.items) ? baseline : null;
    const total = details?.total ?? baseline;
    const hasBaseline = Number.isFinite(total);
    state.markerBaseline = hasBaseline ? total : null;
    state.markerLast = hasBaseline ? total : 0;
    state.markerBaselineCounts = details ? markerCountMap(details.items) : null;
    state.markerLastCounts = details ? markerCountMap(details.items) : null;
    state.markerStableTicks = 0;
    state.markerStableSince = hasBaseline ? Date.now() : 0;
  }

  function connectArmedKeepalive() {
    if (armedPort) return;
    try {
      armedPort = chrome.runtime.connect({ name: 'cca-armed' });
      armedPort.onMessage.addListener((msg) => {
        if (msg?.type !== 'cca-tick') return;
        runHeartbeat(msg.now);
      });
      armedPort.onDisconnect.addListener(() => {
        armedPort = null;
        if (!state.armed && !state.deletingNotebooks) return;
        // SW reiniciou — reconecta no mesmo ciclo de tarefas. Um setTimeout
        // aqui também seria throttled justamente quando a aba está oculta.
        if (armedPortReconnectQueued) return;
        armedPortReconnectQueued = true;
        queueMicrotask(() => {
          armedPortReconnectQueued = false;
          if (state.armed || state.deletingNotebooks) connectArmedKeepalive();
        });
      });
      dlog('keepalive: conectado ao service worker');
    } catch (err) {
      dlog('keepalive: falha ao conectar', err);
      armedPort = null;
    }
  }

  function disconnectArmedKeepalive() {
    // Mantém a porta se ainda houver limpeza ou execução automática ativa.
    if (state.armed || state.deletingNotebooks) return;
    armedPortReconnectQueued = false;
    if (!armedPort) return;
    try {
      armedPort.disconnect();
    } catch {
      // ignore
    }
    armedPort = null;
  }

  /** Texto de parada ativo (não vazio). */
  function stopTextActive() {
    return !!(state.stopText && state.stopText.trim());
  }

  /**
   * Total de ocorrências do texto de parada no conteúdo da página
   * (fora do painel da extensão).
   */
  function countStopText() {
    const needle = state.stopText;
    if (!needle || !needle.trim()) return 0;
    const body = document.body;
    if (!body) return 0;
    let count = countIn(getReadableText(body), needle);
    const panel = document.getElementById('cca-root');
    if (panel) {
      count -= countIn(getReadableText(panel), needle);
    }
    return Math.max(0, count);
  }

  /**
   * Depois que o fim da resposta foi confirmado, verifica se o texto de parada
   * surgiu desde o Iniciar e está na última resposta conhecida da IA. Encerra
   * as inserções e retorna true somente nesse momento.
   */
  function checkStopTextAndHaltAfterGeneration() {
    if (!stopTextActive() || !state.armed) return false;

    // Defesa adicional: esta função só deve ser chamada após o fim confirmado.
    if (isGenerating()) return false;

    const current = countStopText();
    if (state.stopTextBaseline === null) {
      state.stopTextBaseline = current;
      return false;
    }
    if (current <= state.stopTextBaseline) return false;

    // Evita aceitar texto de botões, prompts ou outras áreas da página. Em uma
    // interface sem seletor conhecido, mantém a contagem da conversa como
    // fallback para não quebrar os sites já suportados.
    const reply = getLastAssistantReplyElement();
    if (reply && !countIn(getReadableText(reply), state.stopText)) return false;

    dlog('texto de parada detectado', {
      text: state.stopText,
      baseline: state.stopTextBaseline,
      current,
      source: reply ? 'última resposta da IA' : 'conversa (fallback)',
    });
    stop();
    setStatus(
      `🛑 <strong>Resposta concluída com o texto de parada</strong>: ` +
        `"${escapeHtml(state.stopText)}". Inserções encerradas.`
    );
    setFinishedTabVisual(`Texto de parada: "${state.stopText}"`);
    return true;
  }

  /** A última resposta conhecida contém o texto de parada configurado. */
  function lastReplyContainsStopText() {
    if (!stopTextActive()) return false;
    const needle = state.stopText;
    const reply = getLastAssistantReplyElement();
    if (reply) return countIn(getReadableText(reply), needle) > 0;
    return countStopText() > (state.stopTextBaseline ?? 0);
  }

  function finalReplyAlertKey() {
    const reply = getLastReplySnapshot();
    return `${reply.source}|${reply.count}|${reply.signature}`;
  }

  /**
   * Interrompe a execução com alerta: para o temporizador, desarma a extensão,
   * atualiza o status no painel e ativa o visual/notificação de alerta na aba e barra de tarefas.
   */
  function haltWithAlert(reason = '', markerStatus = null) {
    state.armed = false;
    state.finishing = false;
    state.phase = 'idle';
    state.pendingSend = false;
    state.pendingSendSince = 0;
    state.retrySend = false;
    state.stopTextBaseline = null;
    disconnectArmedKeepalive();
    stopTimer();
    updateFab();

    const expected = parseMarkerStrings().join(', ');
    const stop = (state.stopText || '').trim();
    const detailReason = stop
      ? `Não contém as strings aceitas (${expected}) nem o texto de parada "${stop}".`
      : `Não contém as strings aceitas: ${expected}.`;

    const statusHtml = `⚠️ <strong>Alerta: resposta sem strings aceitas</strong>. ${detailReason} Execução interrompida.`;
    setStatus(statusHtml);

    setAlertTabVisual(detailReason);
  }

  /**
   * Resposta já concluída, sem nenhuma string aceita e sem o texto de parada.
   * Emite notificação de alerta (ícone de aviso) e encerra a execução.
   */
  function notifyIfFinalReplyMissingExpected(markerStatus, reason = 'resposta sem strings aceitas') {
    if (!markerStatus?.required || markerStatus.satisfied) return;
    if (lastReplyContainsStopText()) return;
    const key = finalReplyAlertKey();
    if (key && key === lastAlertedReplyKey) return;
    lastAlertedReplyKey = key;
    dlog('alerta: resposta final sem string aceita nem texto de parada', {
      expected: parseMarkerStrings(),
      stopText: (state.stopText || '').trim(),
      count: markerStatus.count,
      source: markerStatus.source,
    });
    haltWithAlert(reason, markerStatus);
  }

  function findComposer() {
    const preferred = [
      // ChatGPT
      '#prompt-textarea',
      'div#prompt-textarea[contenteditable="true"]',
      'div[contenteditable="true"]#prompt-textarea',
      'div.ProseMirror#prompt-textarea',
      'div[contenteditable="true"][data-id="root"]',
      // Claude
      'div.ProseMirror[contenteditable="true"]',
      'fieldset div[contenteditable="true"].ProseMirror',
      'div[contenteditable="true"][aria-label*="Write" i]',
      'div[contenteditable="true"][aria-label*="Reply" i]',
      // Gemini
      'rich-textarea .ql-editor[contenteditable="true"]',
      'div[contenteditable="true"][aria-label*="prompt" i]',
      // Genéricos
      'div[contenteditable="true"][role="textbox"]',
      'textarea[name="prompt-textarea"]',
      'textarea[data-id="root"]',
      'form textarea',
    ];

    for (const sel of preferred) {
      // #prompt-textarea às vezes tem height 0 no wrapper — aceita sem visible estrito
      const loose = sel.includes('prompt-textarea');
      const els = queryAll(sel, { requireVisible: !loose });
      const sorted = els
        .filter((el) => !el.closest('#cca-root'))
        .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
      if (sorted[0]) {
        // Se pegou um wrapper, desce para o contenteditable interno
        const el = sorted[0];
        if (!el.isContentEditable && el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT') {
          const inner =
            el.querySelector('[contenteditable="true"]') ||
            el.querySelector('textarea');
          if (inner && !inner.closest('#cca-root')) return inner;
        }
        return el;
      }
    }

    // Último recurso: contenteditable mais baixo da página
    const all = queryAll('div[contenteditable="true"], textarea')
      .filter((el) => !el.closest('#cca-root'))
      .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return all[0] || null;
  }

  function findSendButton(composerHint = null) {
    const selectors = [
      'button[data-testid="send-button"]',
      'button[data-testid*="send" i]',
      'button[aria-label="Send message"]',
      'button[aria-label="Send Message"]',
      'button[aria-label="Enviar mensagem"]',
      'button[aria-label*="Send message" i]',
      'button[aria-label*="Enviar" i]',
      'button[aria-label="Submit"]',
      'button[type="submit"][aria-label*="submit" i]',
      'button[title*="send" i]',
      'button[title*="enviar" i]',
    ];
    const identifiedAsSend = (button) => {
      const identity = [
        button.getAttribute('data-testid'),
        button.getAttribute('aria-label'),
        button.getAttribute('title'),
        button.getAttribute('name'),
        button.getAttribute('data-action'),
        button.textContent,
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase();
      if (
        /stop|parar|cancel|cancelar|interromper|voice|voz|audio|microphone|microfone|attach|anexar|upload|feedback/.test(
          identity
        )
      ) {
        return false;
      }
      return /send|enviar|submit|mandar/.test(identity);
    };
    const usable = (button) =>
      !!button &&
      !button.closest('#cca-root') &&
      !button.disabled &&
      button.getAttribute('aria-disabled') !== 'true' &&
      identifiedAsSend(button) &&
      visible(button);

    // Primeiro limita a busca ao formulário do composer que acabou de receber
    // o texto, evitando clicar no botão de outro formulário da SPA.
    const hintedForm = composerHint?.closest?.('form');
    if (hintedForm) {
      for (const sel of selectors) {
        const local = Array.from(hintedForm.querySelectorAll(sel)).find(usable);
        if (local) return local;
      }
      const localSend = Array.from(hintedForm.querySelectorAll('button')).find(usable);
      if (localSend) return localSend;
    }

    for (const sel of selectors) {
      const el = queryAll(sel).find(usable);
      if (el) return el;
    }
    // Alguns sites expõem o identificador fora dos seletores conhecidos.
    const composer = composerHint || findComposer();
    if (composer) {
      const form = composer.closest('form');
      if (form) {
        const sendLike = Array.from(form.querySelectorAll('button')).find(usable);
        if (sendLike) return sendLike;
      }
    }
    return null;
  }

  function getComposerPlainText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value || '';
    return el.innerText || el.textContent || '';
  }

  function composerHasText(el, text) {
    const got = getComposerPlainText(el).replace(/\s+/g, ' ').trim();
    const want = text.replace(/\s+/g, ' ').trim();
    if (!want) return got.length > 0;
    return got.includes(want.slice(0, Math.min(24, want.length)));
  }

  /** Contagem da página sem o rascunho atual do contenteditable. */
  function markerCountOutsideComposer(composer) {
    if (!markerActive()) return null;
    const current = countMarkerDetails();
    if (!composer || composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      return current;
    }
    const draftCounts = markerCountMap(markerCountsIn(getComposerPlainText(composer)));
    const items = current.items.map((item) => ({
      marker: item.marker,
      count: Math.max(0, item.count - (draftCounts[markerKey(item.marker)] || 0)),
    }));
    return {
      total: items.reduce((sum, item) => sum + item.count, 0),
      items,
    };
  }

  function focusComposerForEdit(el) {
    if (!el) return;
    try {
      el.focus({ preventScroll: true });
    } catch {
      try {
        el.focus();
      } catch {
        // ignore
      }
    }
    // Em abas inativas (document.hidden), el.focus() nem sempre dispara
    // eventos de foco esperados por editores ricos (ProseMirror/Quill/React).
    if (document.activeElement !== el || pageLikelyBackgrounded()) {
      try {
        el.dispatchEvent(new FocusEvent('focus', { bubbles: false, composed: true }));
        el.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
      } catch {
        // ignore
      }
    }
    if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
      try {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch {
        // ignore
      }
    }
  }

  function clearContentEditableSelection(el) {
    try {
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      if ((el.textContent || '').length > 0) {
        range.deleteContents();
      }
    } catch {
      // ignore
    }
  }

  function insertViaPasteEvent(el, text) {
    focusComposerForEdit(el);
    clearContentEditableSelection(el);
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    let evt;
    try {
      evt = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
    } catch {
      evt = new Event('paste', { bubbles: true, cancelable: true });
    }
    try {
      if (!evt.clipboardData) {
        Object.defineProperty(evt, 'clipboardData', { value: dt, configurable: true });
      }
    } catch {
      // ignore
    }
    return el.dispatchEvent(evt);
  }

  function insertViaExecCommand(el, text) {
    focusComposerForEdit(el);
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    let inserted = false;
    try {
      document.execCommand('selectAll', false, null);
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }
    if (inserted) {
      el.dispatchEvent(
        new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: text })
      );
    }
    return inserted;
  }

  function insertViaBeforeInput(el, text) {
    focusComposerForEdit(el);
    clearContentEditableSelection(el);
    el.dispatchEvent(
      new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: text,
      })
    );
    el.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: text,
      })
    );
  }

  function setNativeValue(el, text) {
    const proto =
      el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    desc?.set?.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function setComposerText(el, text) {
    if (!el) return false;

    // Garante foco (ProseMirror/Lexical/Quill exigem foco/seleção mesmo em aba oculta).
    try {
      el.click();
    } catch {
      // ignore
    }
    focusComposerForEdit(el);

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      setNativeValue(el, text);
      return composerHasText(el, text);
    }

    if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
      // 1) execCommand insertText (melhor para ProseMirror quando a aba tem foco)
      try {
        const execOk = insertViaExecCommand(el, text);
        if (execOk && composerHasText(el, text)) return true;
      } catch {
        // ignore
      }

      // 2) evento paste sintético (funciona em ProseMirror/Quill mesmo com aba inativa)
      try {
        insertViaPasteEvent(el, text);
      } catch {
        // ignore
      }
      if (composerHasText(el, text)) return true;

      // 3) beforeinput + input
      try {
        insertViaBeforeInput(el, text);
      } catch {
        // ignore
      }
      if (composerHasText(el, text)) return true;

      // 4) fallback estruturado com <p> (preserva esquema ProseMirror/Quill)
      focusComposerForEdit(el);
      try {
        const p = document.createElement('p');
        p.textContent = text;
        el.replaceChildren(p);
      } catch {
        el.textContent = text;
      }
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: text,
        })
      );
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return composerHasText(el, text);
    }

    return false;
  }

  function pressEnter(el) {
    if (!el) return;
    const opts = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  function composerSubmissionObserved(composer, text, hardStreamingBeforeSubmit = false) {
    return (
      !composer ||
      composer.isConnected === false ||
      !composerHasText(composer, text) ||
      (!hardStreamingBeforeSubmit && hasHardStreamingSignal())
    );
  }

  /**
   * Popup "Parar de gerar?" (NotebookLM/Gemini): ao enviar texto enquanto a IA
   * ainda gera, o site pergunta se deve interromper. Clica em "Continuar gerando".
   * Só age com a extensão armada — parada, deixa o modal intacto.
   */
  function dismissStopGeneratingDialog() {
    if (!state.armed) return false;
    const dialogs = Array.from(
      document.querySelectorAll(
        'mat-dialog-container, [role="dialog"], .mat-mdc-dialog-container, .cdk-overlay-pane'
      )
    );
    for (const dlg of dialogs) {
      if (dlg.closest?.('#cca-root')) continue;
      const text = (dlg.innerText || dlg.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const lower = text.toLowerCase();
      if (
        !/parar de gerar|stop generating|interromper a resposta|interrupt (the )?response|removê-la da conversa|remove it from the conversation/.test(
          lower
        )
      ) {
        continue;
      }

      const btns = Array.from(dlg.querySelectorAll('button, [role="button"]'));
      const continueBtn = btns.find((b) => {
        const t = (b.innerText || b.textContent || b.getAttribute('aria-label') || '')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        return (
          /continuar gerando|continue generating|keep generating|continuar|keep going/.test(t) &&
          !/parar$|^stop$|interromper/.test(t)
        );
      });
      if (!continueBtn) continue;

      dlog('popup "Parar de gerar?" — clicando Continuar gerando');
      try {
        continueBtn.click();
      } catch {
        try {
          continueBtn.dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true, view: window })
          );
        } catch {
          // ignore
        }
      }
      return true;
    }
    return false;
  }

  /**
   * Registra o estado imediatamente antes do clique/Enter. A resposta nova
   * ainda não pode ter começado, portanto este é o limite correto do ciclo.
   */
  function createWatchSnapshot(text, markerCountBeforeInsert) {
    const reply = getLastReplySnapshot();
    let markerBaseline = null;
    if (markerActive()) {
      const outside =
        markerCountBeforeInsert && Array.isArray(markerCountBeforeInsert.items)
          ? markerCountBeforeInsert
          : countMarkerDetails();
      const outgoing = markerCountMap(markerCountsIn(text));
      const items = outside.items.map((item) => ({
        marker: item.marker,
        count: item.count + (outgoing[markerKey(item.marker)] || 0),
      }));
      // A base exclui o rascunho antigo e inclui o prompt exatamente uma vez.
      markerBaseline = {
        total: items.reduce((sum, item) => sum + item.count, 0),
        items,
      };
    }
    return {
      replyElement: reply.element,
      replySignature: reply.signature,
      replyCount: reply.count,
      replySource: reply.source,
      markerBaseline,
    };
  }

  async function sendMessage(text) {
    try {
      dismissStopGeneratingDialog();

      let composer = null;
      let markerCountBeforeInsert = null;
      let ok = false;
      for (let attempt = 0; attempt < INSERT_ATTEMPTS; attempt++) {
        dismissStopGeneratingDialog();
        // SPAs costumam substituir o composer ao finalizar uma resposta. Busca
        // novamente em cada tentativa para não escrever em um nó desconectado.
        composer = findComposer();
        if (composer && composer.isConnected !== false) {
          markerCountBeforeInsert = markerCountOutsideComposer(composer);
          dlog('sendMessage: composer =', composer.id || composer.className || composer.tagName, {
            attempt: attempt + 1,
            hidden: pageLikelyBackgrounded(),
          });
          setStatus(`Campo achado (<code>${composer.id || composer.tagName}</code>). Inserindo…`);
          ok = setComposerText(composer, text);
          if (ok) break;
        }
        dlog('sendMessage: composer ausente/desconectado ou inserção falhou, retry', attempt + 1);
        await sleep(250 + attempt * 200);
      }
      if (!ok || !composer) {
        dlog('sendMessage: inserção FALHOU no composer após retries');
        setStatus(
          pageLikelyBackgrounded()
            ? 'Aba em segundo plano bloqueou a inserção. Mantendo ativo — tentando de novo…'
            : 'Não consegui inserir no campo do chat. Mantendo ativo — tentando de novo…'
        );
        return false;
      }

      await sleep(BEFORE_SEND_MS);
      dismissStopGeneratingDialog();

      // Sempre confirma o composer imediatamente antes do envio. Algumas SPAs
      // mantêm o nó antigo conectado enquanto já exibem um novo campo.
      const freshComposer = findComposer();
      if (
        !freshComposer ||
        freshComposer !== composer ||
        composer.isConnected === false ||
        !composerHasText(composer, text)
      ) {
        const freshMarkerCountBeforeInsert = markerCountOutsideComposer(freshComposer);
        if (!freshComposer || !setComposerText(freshComposer, text)) {
          dlog('sendMessage: composer foi substituído antes do envio');
          return false;
        }
        composer = freshComposer;
        markerCountBeforeInsert = freshMarkerCountBeforeInsert;
        await sleep(100);
      }

      const watchSnapshot = createWatchSnapshot(text, markerCountBeforeInsert);
      const hardStreamingBeforeSubmit = hasHardStreamingSignal();
      let sendBtn = findSendButton(composer);
      if (!sendBtn) {
        // Em abas em segundo plano, React/Angular/ProseMirror podem atrasar
        // a habilitação do botão de envio após a inserção do texto.
        const maxWaitChecks = pageLikelyBackgrounded() ? 5 : 2;
        for (let i = 0; i < maxWaitChecks && !sendBtn; i++) {
          await sleep(150);
          sendBtn = findSendButton(composer);
        }
      }
      dlog('sendMessage: inserido OK; sendBtn =', sendBtn ? 'achado' : 'não achado');
      if (sendBtn) {
        sendBtn.click();
        await sleep(250);
        // Continuar gerando = o site bloqueou nosso envio para não interromper a IA.
        if (dismissStopGeneratingDialog()) {
          dlog('sendMessage: popup Continuar gerando — envio NÃO concluído');
          await sleep(200);
          dismissStopGeneratingDialog();
          return false;
        }
        await sleep(350);
        if (dismissStopGeneratingDialog()) {
          dlog('sendMessage: popup Continuar gerando (tardio) — envio NÃO concluído');
          return false;
        }
        if (!composerSubmissionObserved(composer, text, hardStreamingBeforeSubmit)) {
          dlog('sendMessage: clique não produziu evidência de envio');
          setStatus('O botão foi acionado, mas o chat não confirmou o envio. Tentando de novo…');
          return false;
        }
        state.lastSendAt = Date.now();
        return watchSnapshot;
      }

      focusComposerForEdit(composer);
      pressEnter(composer);
      await sleep(250);
      if (dismissStopGeneratingDialog()) {
        dlog('sendMessage: popup Continuar gerando após Enter — envio NÃO concluído');
        return false;
      }
      if (composerSubmissionObserved(composer, text, hardStreamingBeforeSubmit)) {
        state.lastSendAt = Date.now();
        return watchSnapshot;
      }

      // Enter não foi consumido: tenta apenas um botão inequivocamente de envio.
      const retry = findSendButton(composer);
      if (retry) {
        retry.click();
        await sleep(250);
        if (dismissStopGeneratingDialog()) {
          dlog('sendMessage: popup Continuar gerando no retry — envio NÃO concluído');
          return false;
        }
        if (!composerSubmissionObserved(composer, text, hardStreamingBeforeSubmit)) {
          dlog('sendMessage: retry do botão não produziu evidência de envio');
          return false;
        }
        state.lastSendAt = Date.now();
        return watchSnapshot;
      }

      if (!composerSubmissionObserved(composer, text, hardStreamingBeforeSubmit)) {
        dlog('sendMessage: Enter não enviou e o texto permaneceu no composer');
        setStatus('O texto entrou no campo, mas o Enter não enviou. Tentando de novo…');
        return false;
      }
      state.lastSendAt = Date.now();
      dismissStopGeneratingDialog();
      return watchSnapshot;
    } catch (err) {
      dlog('sendMessage erro', err);
      return false;
    }
  }

  function sleep(ms) {
    const delay = Math.max(0, Number(ms) || 0);
    return new Promise((resolve) => {
      const waiter = {
        deadline: Date.now() + delay,
        timer: null,
        resolve: null,
      };
      waiter.resolve = () => {
        if (!pendingSleeps.delete(waiter)) return;
        if (waiter.timer != null) clearTimeout(waiter.timer);
        resolve();
      };
      pendingSleeps.add(waiter);
      // Caminho normal com a aba visível. Em segundo plano, runHeartbeat()
      // libera o mesmo waiter pelo relógio de parede, sem depender deste timer.
      waiter.timer = setTimeout(waiter.resolve, delay);
    });
  }

  function flushDueSleeps(now = Date.now()) {
    const timestamp = Number.isFinite(now) ? now : Date.now();
    for (const waiter of Array.from(pendingSleeps)) {
      if (timestamp >= waiter.deadline) waiter.resolve();
    }
  }

  function runHeartbeat(now = Date.now()) {
    // Sincroniza e detecta disciplina/aula/lote ao mudar de URL ou periodicamente
    if (location.href !== lastMonitoredUrl) {
      lastMonitoredUrl = location.href;
      detectedDiscipline = '';
      detectedAula = '';
      detectedCommandType = '';
      detectedBatchCode = '';
      detectedBatchFromPage = '';
      detectedClassLabel = '';
      originalDocumentTitle = '';
      scanForClassInfo();
    } else {
      const needsScan = !detectedDiscipline || !detectedCommandType || !detectedBatchCode;
      if (needsScan && now - lastClassScanAt >= 2000) {
        lastClassScanAt = now;
        scanForClassInfo();
      }
    }
    syncTabTitle();

    // NotebookLM e Gemini: checa mudança de URL, mantém botão flutuante ao lado do campo de mensagem
    if (isNotebookLM() || isGemini()) {
      if (location.href !== lastObservedUrl) {
        lastObservedUrl = location.href;
        dlog('runHeartbeat: URL alterada para:', lastObservedUrl);
        void autoCaptureClipboardPath();
        if (isNotebookLM() && isNotebookLMNotebookPage() && isValidSourceTarget(state.nlmSourcesPath)) {
          preloadNotebookLMFiles(state.nlmSourcesPath);
        }
      } else if (isNotebookLM() && isNotebookLMNotebookPage() && isValidSourceTarget(state.nlmSourcesPath)) {
        const isBridgeArmed = document.documentElement.dataset?.ccaNlmArmed === '1';
        if (!isBridgeArmed) {
          preloadNotebookLMFiles(state.nlmSourcesPath);
        }
        const dialog = getNotebookLMOpenDialog();
        if (dialog && !userDismissedModal && !isBridgeArmed) {
          void autoArmAndHighlightModalUpload(state.nlmSourcesPath, true);
        }
      }
    }
    if (isGeminiApp() || isNotebookLM()) {
      ensureGeminiAttachButton();
    }
    syncModelIfChangedByUser();

    // Resolve primeiro os awaits internos que estariam throttled na aba oculta.
    // A continuação roda como microtask depois deste handler; o tick atual ainda
    // respeita pendingSend e o próximo pulso observa o novo estado.
    flushDueSleeps(now);
    try {
      // Reconecta keepalive se a porta caiu (SW MV3 reiniciou / aba em background).
      if ((state.armed || state.deletingNotebooks) && !armedPort) {
        connectArmedKeepalive();
      }

      // pendingSend preso (ex.: exceção no meio do envio) → libera o ciclo.
      if (
        state.pendingSend &&
        state.pendingSendSince > 0 &&
        now - state.pendingSendSince > PENDING_SEND_TIMEOUT_MS
      ) {
        dlog('watchdog: pendingSend preso — liberando', {
          sinceMs: now - state.pendingSendSince,
        });
        state.pendingSend = false;
        state.pendingSendSince = 0;
        if (state.armed && state.phase === 'idle') {
          state.phase = 'watch';
          state.sawStreaming = true;
        }
        setStatus('Recuperando de envio preso… continuando.');
      }

      // Mesmo com pendingSend: o popup "Parar de gerar?" aparece ao enviar.
      // Só com a extensão ativa — parada, não interferir no modal.
      if (state.armed) dismissStopGeneratingDialog();
      tick();

      // Sem progresso por muito tempo com a IA parada → força novo ciclo de envio.
      if (
        state.armed &&
        !state.pendingSend &&
        !state.finishing &&
        state.phase !== 'idle' &&
        state.remaining > 0
      ) {
        const sinceSend = now - (state.lastSendAt || 0);
        const sinceNudge = now - (state.lastStuckNudgeAt || 0);
        if (sinceSend >= STUCK_WATCH_MS && sinceNudge >= 30000 && !isGenerating()) {
          const markerStatus = responseMarkerStatus();
          if (markerStatus.required && !markerStatus.satisfied) {
            state.lastStuckNudgeAt = now;
            dlog('watchdog: resposta sem strings aceitas — acionando alerta e parando', markerStatus);
            haltWithAlert('watchdog sem progresso (resposta sem strings aceitas)', markerStatus);
            return;
          }
          dlog('watchdog: sem progresso — forçando ciclo', { sinceSend });
          state.lastStuckNudgeAt = now;
          state.sawStreaming = true;
          state.phase = 'streaming';
          state.stableTicks = 99;
          state.replyStableSince = now - 5000;
          state.markerStableTicks = 99;
          if (!state.markerStableSince) state.markerStableSince = now - STABLE_MS;
          void onGenerationEnded('watchdog sem progresso');
        }
      }
    } catch (err) {
      dlog('heartbeat erro', err);
    }
  }

  // ─── Máquina de estados ──────────────────────────────────────────

  function armWatchAfterSend(snapshot = null) {
    state.phase = 'watch';
    state.sawStreaming = false;
    state.stableTicks = 0;
    state.replyStableSince = 0;
    const fallbackReply = snapshot ? null : getLastReplySnapshot();
    state.lastReplySig = snapshot?.replySignature ?? fallbackReply?.signature ?? '';
    state.lastReplyEl = snapshot ? snapshot.replyElement : fallbackReply?.element || null;
    state.lastReplyCount = snapshot ? snapshot.replyCount : fallbackReply?.count ?? null;
    state.lastReplySource = snapshot ? snapshot.replySource : fallbackReply?.source || '';
    state.sawHardStreaming = false;
    // Usa a fotografia anterior ao clique. Assim, nenhuma parte da resposta
    // nova — ainda que o marcador apareça logo no início — entra na baseline.
    resetMarkerCounters(snapshot?.markerBaseline);
    dlog('monitor armado após envio', {
      markerBaseline: state.markerBaseline,
      replySignature: state.lastReplySig,
    });
  }

  function replyAdvancedSince(previous) {
    const current = getLastReplySnapshot();
    const countAdvanced =
      current.source === previous.source &&
      Number.isFinite(current.count) &&
      Number.isFinite(previous.count) &&
      current.count > previous.count;
    return {
      current,
      advanced: countAdvanced || current.signature !== previous.signature,
    };
  }

  function resumeWatchingReply(reply, status) {
    state.lastReplyEl = reply.element;
    state.lastReplySig = reply.signature;
    state.lastReplyCount = reply.count;
    state.lastReplySource = reply.source;
    state.stableTicks = 0;
    state.replyStableSince = 0;
    state.phase = 'streaming';
    state.sawStreaming = true;
    setStatus(status);
  }

  async function onGenerationEnded(reason) {
    if (!state.armed || state.pendingSend) return;
    if (state.phase === 'idle') return;

    // Evita reagir imediatamente após o nosso próprio send
    if (Date.now() - state.lastSendAt < 2500) return;
    // Backoff após falha de inserção (comum com aba/minimizado em segundo plano)
    if (Date.now() - state.lastSendAttemptAt < SEND_RETRY_MS) return;
    const endCandidateReply = getLastReplySnapshot();

    // Modo finalização: a última inserção já foi enviada. Ao detectar que a IA
    // terminou de responder a ela, encerra (para timer/contagens) sem reenviar.
    if (state.finishing) {
      dlog('onGenerationEnded (finalizando):', reason, '— confirmando fim');
      state.pendingSend = true;
      state.pendingSendSince = Date.now();
      state.phase = 'idle';
      setStatus(`IA finalizando a última resposta (${reason})… confirmando.`);

      try {
        await sleep(AFTER_IDLE_MS);

        if (!state.armed) return;
        if (isGenerating()) {
          state.phase = 'streaming';
          state.sawStreaming = true;
          setStatus('Geração retomou — aguardando parar de novo.');
          return;
        }
        const finalReplyCheck = replyAdvancedSince(endCandidateReply);
        if (finalReplyCheck.advanced) {
          resumeWatchingReply(
            finalReplyCheck.current,
            'A resposta voltou a mudar — aguardando estabilizar novamente.'
          );
          return;
        }
        if (markerActive() && state.markerBaseline !== null) {
          const c = countMarker();
          if (c > state.markerLast) {
            state.markerLast = c;
            state.markerStableTicks = 0;
            state.markerStableSince = 0;
            state.phase = 'streaming';
            state.sawStreaming = true;
            setStatus('Novas ocorrências surgiram — aguardando estabilizar.');
            return;
          }
        }
        if (checkStopTextAndHaltAfterGeneration()) return;
        const finalMarkerStatus = responseMarkerStatus();
        if (finalMarkerStatus.required && !finalMarkerStatus.satisfied) {
          haltWithAlert(reason, finalMarkerStatus);
          return;
        }
        finishRun(reason);
      } finally {
        state.pendingSend = false;
        state.pendingSendSince = 0;
      }
      return;
    }

    if (state.remaining <= 0) return;

    dlog('onGenerationEnded:', reason, '— enviando após delay');
    state.pendingSend = true;
    state.pendingSendSince = Date.now();
    state.phase = 'idle'; // trava reentrância até o próximo send
    setStatus(
      `IA parou (${reason}). Enviando em ${AFTER_IDLE_MS / 1000}s… (${restHtml()})`
    );

    try {
      await sleep(AFTER_IDLE_MS);

      if (!state.armed || state.remaining <= 0) return;

      if (isGenerating()) {
        state.phase = 'streaming';
        state.sawStreaming = true;
        setStatus('Geração retomou — aguardando parar de novo.');
        return;
      }
      const replyCheck = replyAdvancedSince(endCandidateReply);
      if (replyCheck.advanced) {
        resumeWatchingReply(
          replyCheck.current,
          'A resposta voltou a mudar — aguardando estabilizar novamente.'
        );
        return;
      }

      if (markerActive() && state.markerBaseline !== null) {
        const exceeded = checkMarkerMaxExceeded();
        if (exceeded) {
          dlog('marcador: máximo atingido antes do envio', exceeded);
          stop();
          setStatus(
            `⚠️ <strong>Limite máximo atingido</strong>: ${formatExceededMessage(exceeded)} ` +
              `ocorrências na página. Execução parada.`
          );
          setFinishedTabVisual('Limite de ocorrências atingido');
          return;
        }
        const c = countMarker();
        if (c > state.markerLast) {
          state.markerLast = c;
          state.markerStableTicks = 0;
          state.markerStableSince = 0;
          state.phase = 'streaming';
          state.sawStreaming = true;
          setStatus('Novas ocorrências surgiram durante a espera — aguardando estabilizar.');
          return;
        }
      }

      if (checkStopTextAndHaltAfterGeneration()) return;
      const markerStatus = responseMarkerStatus();
      if (markerStatus.required && !markerStatus.satisfied) {
        haltWithAlert(reason, markerStatus);
        return;
      }

      const text = state.text;
      state.lastSendAttemptAt = Date.now();
      const sendResult = await sendMessage(text);
      if (sendResult) {
        state.remaining -= 1;
        persistUiFields();
        if (state.remaining <= 0) {
          state.finishing = true;
          armWatchAfterSend(sendResult);
          setStatus('Última inserção enviada. Aguardando a IA terminar a resposta…');
        } else {
          armWatchAfterSend(sendResult);
          setStatus(`Enviado. Aguardando próxima resposta… (${restHtml()})`);
        }
      } else {
        dlog('onGenerationEnded: envio falhou — reagendando (background?)', {
          hidden: pageLikelyBackgrounded(),
        });
        state.retrySend = true;
        state.phase = 'watch';
        state.sawStreaming = true;
        state.markerStableTicks = 0;
        if (state.markerStableSince) state.markerStableSince = Date.now();
        state.replyStableSince = 0;
        state.stableTicks = 0;
        setStatus(
          pageLikelyBackgrounded()
            ? `Falha ao enviar (navegador em segundo plano). Continuando a tentar… (${restHtml()})`
            : `IA ainda gerando ou envio bloqueado. Aguardando e tentando de novo… (${restHtml()})`
        );
      }
    } catch (err) {
      dlog('onGenerationEnded erro', err);
      state.retrySend = true;
      state.phase = 'watch';
      state.sawStreaming = true;
    } finally {
      state.pendingSend = false;
      state.pendingSendSince = 0;
      updateFab();
    }
  }

  /** Atualiza contagem, atividade e limite das strings aceitas. */
  function markerTick(elapsed) {
    const currentDetails = countMarkerDetails();
    const current = currentDetails.total;

    // Limite máximo individual por string na página: ao atingir qualquer um, para tudo com aviso.
    const exceeded = checkMarkerMaxExceeded(currentDetails);
    if (exceeded) {
      dlog('marcador: máximo atingido', exceeded);
      stop();
      setStatus(
        `⚠️ <strong>Limite máximo atingido</strong>: ${formatExceededMessage(exceeded)} ` +
          `ocorrências na página. Execução parada.`
      );
      setFinishedTabVisual('Limite de ocorrências atingido');
      return true;
    }

    // Fallback para ciclos antigos/sem snapshot. Nos envios normais a baseline
    // já vem da fotografia feita antes do clique no botão Enviar.
    if (state.markerBaseline === null) {
      resetMarkerCounters(currentDetails);
      dlog('marcador: baseline de fallback =', current, { elapsed });
      return false;
    }

    let markerGrew = false;
    state.markerBaselineCounts ||= {};
    state.markerLastCounts ||= {};
    for (const item of currentDetails.items) {
      const key = markerKey(item.marker);
      if (!Number.isFinite(state.markerBaselineCounts[key])) {
        state.markerBaselineCounts[key] = item.count;
        state.markerLastCounts[key] = item.count;
        continue;
      }
      const previous = state.markerLastCounts[key] ?? state.markerBaselineCounts[key];
      if (item.count > previous) {
        state.markerLastCounts[key] = item.count;
        markerGrew = true;
      }
    }

    if (markerGrew) {
      state.markerLast = Math.max(state.markerLast, current);
      state.markerStableTicks = 0;
      state.markerStableSince = 0;
      state.sawStreaming = true;
      state.phase = 'streaming';
    } else {
      state.markerStableTicks += 1;
      if (!state.markerStableSince) state.markerStableSince = Date.now();
    }
    return false;
  }

  function tick() {
    updateCountLine();
    updateTimerLine();

    if (!state.armed || state.pendingSend) return;
    if (!state.finishing && state.remaining <= 0) return;
    if (state.phase === 'idle') return;

    const elapsed = Date.now() - state.lastSendAt;

    // Se a tentativa anterior não chegou a ser enviada, repete diretamente.
    // Não exige strings da resposta anterior, pois ainda não existe um novo ciclo.
    if (state.retrySend) {
      if (isGenerating()) {
        setStatus(`A tentativa anterior falhou; aguardando a IA parar antes de repetir… (${restHtml()})`);
        return;
      }
      if (Date.now() - state.lastSendAttemptAt < SEND_RETRY_MS) {
        setStatus(`Falha ao inserir/enviar. Nova tentativa automática em instantes… (${restHtml()})`);
        return;
      }
      state.retrySend = false;
      state.phase = 'idle';
      void sendFirstNow(state.remaining);
      return;
    }

    if (markerActive() && markerTick(elapsed)) return;

    // Estabilidade do texto ANTES de isGenerating(): ela destrava sinais
    // fracos presos (blocos de thinking de respostas já concluídas).
    if (elapsed >= 1500) {
      const reply = getLastReplySnapshot();
      const sig = reply.signature;
      const sameSource = reply.source === state.lastReplySource;
      const newReplyTurn =
        sameSource &&
        Number.isFinite(reply.count) &&
        Number.isFinite(state.lastReplyCount) &&
        reply.count > state.lastReplyCount;
      const textChanged = !!sig && sig !== state.lastReplySig;
      if (sig && sig === state.lastReplySig && !newReplyTurn) {
        // Rerender do mesmo turno: atualiza o nó sem fingir que uma nova
        // resposta começou.
        state.lastReplyEl = reply.element;
        state.lastReplyCount = reply.count;
        state.lastReplySource = reply.source;
        state.stableTicks += 1;
        if (!state.replyStableSince) state.replyStableSince = Date.now();
      } else {
        state.lastReplyEl = reply.element;
        state.lastReplySig = sig;
        state.lastReplyCount = reply.count;
        state.lastReplySource = reply.source;
        state.stableTicks = 0;
        state.replyStableSince = 0;
        if (textChanged || newReplyTurn) {
          state.sawStreaming = true;
          state.phase = 'streaming';
        }
      }
    }

    const hardGenerating = hasHardStreamingSignal();
    const gen = hardGenerating || isGenerating();

    if (gen) {
      restoreRunningTabVisualIfNeeded();
      state.sawStreaming = true;
      if (hardGenerating) state.sawHardStreaming = true;
      state.phase = 'streaming';
      setStatus(`IA gerando… (${restHtml()})`);
      return;
    }

    const sendReady = isSendButtonReady();
    // No Gemini, modelos com raciocínio (thinking) podem manter o texto do
    // model-response estável por vários segundos antes de concluir o footer.
    const geminiPendingFooter =
      isGemini() &&
      !pageLikelyBackgrounded() &&
      (() => {
        const responses = document.querySelectorAll('model-response');
        const lastMr = responses.length ? responses[responses.length - 1] : null;
        return !!lastMr && !lastMr.querySelector('.response-footer.complete');
      })();
    const stableEnough = geminiPendingFooter
      ? replyStableFor(12000)
      : replyStableFor(2000) || state.stableTicks >= 5;
    const finishedByStop =
      state.sawHardStreaming && state.phase === 'streaming' && !gen && elapsed >= 2500;
    // Não exige sendReady: ChatGPT com composer vazio mostra o botão de voz,
    // então o send-button não existe mesmo com a IA parada.
    const finishedByStable = state.sawStreaming && stableEnough && elapsed >= 4000;
    const finishedBySendBack =
      state.sawStreaming &&
      sendReady &&
      elapsed >= 3000 &&
      !gen &&
      state.phase === 'streaming' &&
      (state.sawHardStreaming || stableEnough);

    const finishReason = finishedByStop
      ? 'stop sumiu'
      : finishedBySendBack
        ? 'send voltou'
        : finishedByStable
          ? 'texto estável'
          : '';

    if (finishReason) {
      // O texto de parada tem precedência sobre a lista de respostas aceitas.
      if (checkStopTextAndHaltAfterGeneration()) return;
      const markerStatus = responseMarkerStatus();
      if (markerStatus.required && !markerStatus.satisfied) {
        dlog('fim detectado, resposta sem strings aceitas — acionando alerta e parando', {
          reason: finishReason,
          count: markerStatus.count,
          source: markerStatus.source,
        });
        haltWithAlert(finishReason, markerStatus);
        return;
      }
      dlog('fim detectado:', finishReason, {
        elapsed,
        stableTicks: state.stableTicks,
        stableMs: state.replyStableSince ? Date.now() - state.replyStableSince : 0,
        matchedMarkers: markerStatus.matched,
      });
      void onGenerationEnded(finishReason);
      return;
    }

    if (state.phase === 'watch') {
      setStatus(
        `Aguardando a IA gerar/terminar… (${restHtml()})` +
          (state.sawStreaming ? ' · stream visto' : '')
      );
    } else if (state.phase === 'streaming' && !gen) {
      setStatus(
        `Confirmando fim da resposta… (${state.stableTicks}/5) · ${restHtml()}`
      );
    }
  }

  // ─── NotebookLM: exclusão de notebooks não fixados ───────────────

  /** Parseia textos protetores (separados por vírgula), sem vazios. */
  function parseProtectTitles(raw) {
    const src = typeof raw === 'string' ? raw : state.protectTitles;
    return src
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function notebookTitle(card) {
    if (!card) return '';
    const el = card.querySelector(
      '.project-button-title, [class*="project-button-title"], [class*="project-title" i], [class*="notebook-title" i], h3, h2, [class*="title" i]'
    );
    const text = el?.textContent || card.getAttribute('aria-label') || card.getAttribute('title') || '';
    return text.replace(/\s+/g, ' ').trim();
  }

  /**
   * Retorna true APENAS se o texto/atributo indicar explicitamente que o item
   * JÁ ESTÁ fixado (ex.: "Fixado", "Pinned", "Desafixar", "Unpin").
   * Retorna false se indicar ação de fixar (ex.: "Fixar", "Pin to top") ou "Não fixado".
   */
  function textOrAttrIsPinned(str) {
    if (!str || typeof str !== 'string') return false;
    const s = str.trim().toLowerCase();
    if (!s) return false;

    // Se disser expressamente "não fixado" ou "unpinned" ou ação de "fixar / pin"
    if (/não fixad|not pinned|unpinned/.test(s)) return false;
    if (/^(fixar|pin|fijar|épingler|anpinnen)(\s+na\s+parte\s+superior|\s+to\s+top)?$/.test(s)) {
      return false; // Ação de fixar = o notebook atualmente NÃO está fixado
    }

    // Termos que indicam que o notebook JÁ ESTÁ fixado:
    return /\bfixad[ao]s?\b|desafix|pinned|unpin|push_pin|pushpin|thumbtack|keep_pin|desfij|désépingl|loslös/.test(
      s
    );
  }

  /**
   * Verifica se um elemento ou ícone corresponde a um alfinete/pin.
   */
  function iconLooksLikePin(el) {
    if (!el) return false;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (
      /^(push_pin|keep|keep_pin|pin|pushpin|thumbtack|bookmark|push_pin_filled|keep_public)$/i.test(
        text
      )
    ) {
      return true;
    }
    const fontIcon = (
      el.getAttribute('fonticon') ||
      el.getAttribute('data-mat-icon-name') ||
      ''
    ).toLowerCase();
    if (/push_pin|keep|pin|pushpin|thumbtack/.test(fontIcon)) {
      return true;
    }
    return false;
  }

  /**
   * Verifica se o card possui elementos visuais, classes ou atributos que provam que está fixado.
   */
  function cardHasPinIndicators(card) {
    if (!card) return false;
    if (card.dataset.ccaIsPinned === '1' || card.dataset.ccaPinned === '1') return true;

    // 1. Classes e atributos de estado fixado no próprio card
    if (
      card.matches(
        '.pinned, .is-pinned, .project-pinned, [data-pinned="true"], [data-is-pinned="true"], [aria-pinned="true"]'
      )
    ) {
      return true;
    }

    // 2. Classes explícitas de pin ativo em elementos descendentes
    if (
      card.querySelector(
        '.project-action-pin-icon, .pinned-icon, [class*="pinned-icon" i]'
      )
    ) {
      return true;
    }

    // 3. Atributos em elementos no card (aria-label, title, mattooltip, etc.)
    const candidates = [card, ...card.querySelectorAll('*')];
    for (const el of candidates) {
      const ariaLabel = el.getAttribute('aria-label') || '';
      const title = el.getAttribute('title') || '';
      const tooltip = el.getAttribute('mattooltip') || el.getAttribute('data-tooltip') || '';
      const ariaDesc = el.getAttribute('aria-description') || '';
      if (
        textOrAttrIsPinned(ariaLabel) ||
        textOrAttrIsPinned(title) ||
        textOrAttrIsPinned(tooltip) ||
        textOrAttrIsPinned(ariaDesc)
      ) {
        return true;
      }
    }

    // 4. Ícones estáticos ou botões de pin
    const icons = Array.from(
      card.querySelectorAll(
        'mat-icon, .material-symbols-outlined, .material-icons, .material-icons-outlined, i, svg, [role="img"]'
      )
    );
    for (const icon of icons) {
      if (iconLooksLikePin(icon)) {
        const parentBtn = icon.closest('button');
        if (parentBtn) {
          const btnText = (
            (parentBtn.getAttribute('aria-label') || '') +
            ' ' +
            (parentBtn.getAttribute('title') || '') +
            ' ' +
            (parentBtn.textContent || '')
          ).toLowerCase();
          if (/desafix|unpin|desfij|désépingl|loslös/.test(btnText)) {
            return true;
          }
          if (/^(fixar|pin|fijar|épingler|anpinnen)/.test(btnText.trim())) {
            // Botão para fixar -> card não fixado
            continue;
          }
        }
        // Ícone estático no card
        return true;
      }
    }

    return false;
  }

  /**
   * Verifica se o card está localizado dentro da seção de notebooks fixados.
   */
  function isCardInPinnedSection(card) {
    if (!card) return false;

    // 1. Ancestrais de contêiner específicos de itens fixados
    let parent = card.parentElement;
    while (
      parent &&
      parent !== document.body &&
      parent !== document.documentElement &&
      !parent.matches('main, [role="main"], body')
    ) {
      const cls = (
        (parent.id || '') +
        ' ' +
        (parent.className || '') +
        ' ' +
        (parent.getAttribute('data-section') || '')
      ).toLowerCase();
      if (
        /\bpinned[-_]?(section|container|grid|list|projects|group)?\b|\bfixad[ao]s?[-_]?(secao|container|grade|lista|projetos|grupo)?\b/.test(
          cls
        )
      ) {
        if (!/unpinned|não[-_]?fixad|recent|tod/i.test(cls)) {
          return true;
        }
      }
      parent = parent.parentElement;
    }

    // 2. Posição relativa a cabeçalhos de seção visíveis na página
    const allHeadings = Array.from(
      document.querySelectorAll(
        'h1, h2, h3, h4, h5, h6, [role="heading"], .section-header, .section-title, [class*="section-title" i], [class*="section-header" i], [class*="group-title" i]'
      )
    ).filter((h) => visible(h) && !h.closest('#cca-root'));

    let lastPrecedingHeading = null;
    for (const h of allHeadings) {
      if (h.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING) {
        lastPrecedingHeading = h;
      }
    }

    if (lastPrecedingHeading) {
      const ht = (lastPrecedingHeading.textContent || '').trim().toLowerCase();
      if (
        /\bfixad[ao]s?\b|\bpinned\b/.test(ht) &&
        !/não fixad|not pinned|unpinn|recent|tod|outr|all\b/.test(ht)
      ) {
        return true;
      }
    }

    return false;
  }

  function isNotebookPinned(card) {
    if (!card) return false;
    if (card.dataset.ccaIsPinned === '1' || card.dataset.ccaPinned === '1') return true;
    if (cardHasPinIndicators(card)) return true;
    if (isCardInPinnedSection(card)) return true;
    return false;
  }

  function titleIsProtected(title, protectList) {
    if (!title || !protectList.length) return false;
    const lower = title.toLowerCase();
    return protectList.some((p) => lower.includes(p.toLowerCase()));
  }

  function isMoreButton(btn) {
    if (!btn) return false;
    if (btn.classList.contains('project-button-more')) return true;
    const label = (
      (btn.getAttribute('aria-label') || '') +
      ' ' +
      (btn.getAttribute('title') || '') +
      ' ' +
      (btn.textContent || '')
    ).toLowerCase();
    if (/ações|acoes|action|option|opç|mais|more|menu|more_vert|more_horiz/.test(label)) {
      return true;
    }
    const icon = btn.querySelector('mat-icon, .material-symbols-outlined, .material-icons, svg');
    if (icon) {
      const iconText = (icon.textContent || '').trim().toLowerCase();
      if (/more_vert|more_horiz|menu/.test(iconText)) return true;
    }
    return false;
  }

  function findNotebookCards() {
    const selectors = [
      'project-button',
      '.project-button',
      '[class*="project-button"]',
      '.project-card',
      '[class*="project-card"]',
      'mat-card[class*="project"]',
      'a[href*="/notebook/"]',
      '[data-project-id]'
    ];
    const found = [];
    for (const sel of selectors) {
      const els = Array.from(document.querySelectorAll(sel));
      for (const el of els) {
        if (!el || el.closest('#cca-root')) continue;
        const card = el.closest('project-button') || el;
        if (!found.includes(card)) {
          found.push(card);
        }
      }
    }
    return found;
  }

  /** Cards de notebook elegíveis para exclusão (não fixados e sem texto protetor). */
  function findDeletableNotebooks(protectList, skipTitles) {
    const skipped = skipTitles || new Set();
    const cards = findNotebookCards();

    return cards.filter((card) => {
      if (card.closest('#cca-root')) return false;
      if (card.dataset.ccaSkipDelete === '1' || card.dataset.ccaIsPinned === '1') return false;
      if (isNotebookPinned(card)) return false;
      const title = notebookTitle(card);
      if (!title) return false;
      if (skipped.has(title.toLowerCase())) return false;
      if (titleIsProtected(title, protectList)) return false;
      const more = findNotebookMoreButton(card);
      return !!more;
    });
  }

  function findNotebookMoreButton(card) {
    if (!card) return null;
    const direct =
      card.querySelector('button.project-button-more') ||
      card.querySelector(
        'button[aria-label*="ações do projeto" i], button[aria-label*="ações" i], button[aria-label*="Project Actions" i], button[aria-label*="More options" i], button[aria-label*="Mais opções" i], button[aria-label*="Options" i], button[aria-label*="Opções" i]'
      );
    if (direct) return direct;
    for (const btn of card.querySelectorAll('button')) {
      if (isMoreButton(btn)) return btn;
    }
    return null;
  }

  function menuItemLooksLikeDelete(el) {
    const t = (
      (el.getAttribute('aria-label') || '') +
      ' ' +
      (el.textContent || '')
    )
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (!t) return false;
    // Evita "Desafixar" / "Unpin" e itens de compartilhamento.
    if (
      /desafixar|desafix|unpin|desfij|désépingl|loslös|renomear|rename|compartilh|share|abrir|open|mover|move|copiar|copy/.test(
        t
      )
    ) {
      return false;
    }
    // "Fixar"/"Pin" sozinhos não são exclusão.
    if (/^(fixar|pin|unpin|keep|desafixar)$/.test(t)) return false;
    return /exclu|delete|apagar|remover notebook|delete notebook|remove notebook/.test(t);
  }

  function findOpenDeleteMenuItem() {
    const items = Array.from(
      document.querySelectorAll(
        '[role="menuitem"], button.mat-mdc-menu-item, .mat-mdc-menu-item, .mat-menu-item'
      )
    );
    return (
      items.find((el) => {
        if (!menuItemLooksLikeDelete(el)) return false;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        return r.width > 0 || r.height > 0 || style.opacity !== '0';
      }) || null
    );
  }

  function buttonLabel(el) {
    return (
      (el.getAttribute('aria-label') || '') +
      ' ' +
      (el.innerText || el.textContent || '')
    )
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** Diálogo "Excluir o notebook de todos os lugares?" (não o menu ⋮). */
  function findDeleteConfirmDialog() {
    const nodes = Array.from(
      document.querySelectorAll(
        'mat-dialog-container, [role="dialog"], .mat-mdc-dialog-container'
      )
    );
    for (const pane of document.querySelectorAll('.cdk-overlay-pane')) {
      if (pane.querySelector('mat-dialog-container, [role="dialog"], .mat-mdc-dialog-container')) {
        continue;
      }
      const t = (pane.innerText || '').toLowerCase();
      if (
        (/exclu|delete/.test(t) && /notebook/.test(t)) ||
        /de todos os lugares|from all/.test(t)
      ) {
        nodes.push(pane);
      }
    }

    for (const dlg of nodes) {
      if (!visible(dlg) && (dlg.getBoundingClientRect?.().width || 0) <= 0) continue;
      const t = (dlg.innerText || '').toLowerCase();
      if (!t) continue;
      if (
        /exclu(ir)? o notebook|delete (the )?notebook|de todos os lugares|permanentemente exclu|permanently delete|from all (places|locations)/.test(
          t
        )
      ) {
        return dlg;
      }
      const labels = Array.from(dlg.querySelectorAll('button, [role="button"]')).map((b) =>
        buttonLabel(b).toLowerCase()
      );
      if (
        labels.some((l) => /^cancel(ar)?$/.test(l.trim())) &&
        labels.some((l) => /^(delete|excluir)$/.test(l.trim()))
      ) {
        return dlg;
      }
    }
    return null;
  }

  function findDeleteConfirmButton() {
    const dlg = findDeleteConfirmDialog();
    if (!dlg) return null;

    const btns = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter((b) => {
      if (b.getAttribute('role') === 'menuitem') return false;
      if (b.classList.contains('mat-mdc-menu-item')) return false;
      if (b.closest('[role="menu"], .mat-mdc-menu-panel')) return false;
      const r = b.getBoundingClientRect();
      return r.width > 0 || r.height > 0 || visible(b);
    });

    const textOf = (b) =>
      (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();

    const exact = btns.find((b) => {
      const t = textOf(b);
      return t === 'delete' || t === 'excluir';
    });
    if (exact) return exact;

    const actions = dlg.querySelector(
      'mat-dialog-actions, .mat-mdc-dialog-actions, [class*="dialog-actions"]'
    );
    if (actions) {
      const actionBtns = Array.from(actions.querySelectorAll('button, [role="button"]'));
      const primary = actionBtns.find((b) => {
        const t = textOf(b);
        return /delete|exclu|apagar/.test(t) && !/cancel|cancelar/.test(t);
      });
      if (primary) return primary;
      if (actionBtns.length) return actionBtns[actionBtns.length - 1];
    }

    return (
      btns.find((b) => {
        const t = textOf(b);
        if (/cancel|cancelar|fechar|close|manter|keep/.test(t)) return false;
        return /delete|exclu|apagar/.test(t);
      }) || null
    );
  }

  function robustClick(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
    } catch {
      // ignore
    }
    try {
      el.focus?.();
    } catch {
      // ignore
    }
    const opts = { bubbles: true, cancelable: true, view: window };
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
    } catch {
      try {
        el.dispatchEvent(new MouseEvent('mousedown', opts));
        el.dispatchEvent(new MouseEvent('mouseup', opts));
      } catch {
        // ignore
      }
    }
    el.click();
    return true;
  }

  async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 120 } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!state.deletingNotebooks) return null;
      const value = predicate();
      if (value) return value;
      await sleep(intervalMs);
    }
    return null;
  }

  /**
   * Fecha menu/tooltip sem Escape: Escape quebra tooltips do Google
   * (removeListeners) e trava exclusões seguintes.
   */
  function dismissOpenMenus() {
    try {
      const backdrop = document.querySelector(
        '.cdk-overlay-backdrop, .mat-drawer-backdrop, .cdk-overlay-transparent-backdrop'
      );
      if (backdrop) {
        backdrop.click();
        return;
      }
      // Clique neutro fora dos cards (não no painel da extensão).
      const root = document.getElementById('cca-root');
      const target = document.querySelector('main, [role="main"], body');
      if (target && (!root || !root.contains(target))) {
        target.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window })
        );
      }
    } catch {
      // ignore
    }
  }

  /** Se um modal de exclusão ficou aberto, confirma antes de seguir. */
  async function confirmPendingDeleteDialog() {
    const btn = findDeleteConfirmButton();
    if (!btn) return false;
    dlog('confirmando modal de exclusão pendente', buttonLabel(btn));
    robustClick(btn);
    await waitFor(() => !findDeleteConfirmDialog(), { timeoutMs: 8000, intervalMs: 150 });
    await sleep(600);
    return !findDeleteConfirmDialog();
  }

  /** Após exclusão, a lista some por um instante no re-render — espera estabilizar. */
  async function waitForDeletableList(protectList, skipTitles, { timeoutMs = 5000 } = {}) {
    const start = Date.now();
    let emptyStreak = 0;
    while (Date.now() - start < timeoutMs) {
      if (!state.deletingNotebooks) return [];
      const list = findDeletableNotebooks(protectList, skipTitles);
      if (list.length) return list;
      emptyStreak += 1;
      // Rola a grade para forçar cards virtuais a montarem.
      if (emptyStreak === 3 || emptyStreak === 8) {
        try {
          window.scrollBy(0, 400);
        } catch {
          // ignore
        }
      }
      if (emptyStreak === 12) {
        try {
          window.scrollTo(0, 0);
        } catch {
          // ignore
        }
      }
      await sleep(250);
    }
    return findDeletableNotebooks(protectList, skipTitles);
  }

  async function deleteOneNotebook(card) {
    const title = notebookTitle(card);

    // ── Camada 1 de proteção: Verificação prévia no card ──
    if (isNotebookPinned(card)) {
      dlog('ABORTADO: Notebook fixado detectado antes de abrir menu:', title);
      card.dataset.ccaSkipDelete = '1';
      card.dataset.ccaIsPinned = '1';
      return { ok: false, title, reason: 'notebook fixado' };
    }

    if (findDeleteConfirmDialog()) {
      const confirmed = await confirmPendingDeleteDialog();
      if (confirmed) return { ok: true, title, reason: 'modal pendente confirmado' };
    }

    const more = findNotebookMoreButton(card);
    if (!more) return { ok: false, title, reason: 'menu não encontrado' };

    try {
      more.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
    } catch {
      // ignore
    }
    await sleep(250);
    dismissOpenMenus();
    await sleep(150);
    robustClick(more);
    await sleep(300);

    // ── Camada 2 de proteção: Inspeção de todos os itens do menu aberto ──
    // Se o menu contiver a opção "Desafixar" / "Unpin", este notebook É DEFINITIVAMENTE FIXADO.
    const allOpenMenuItems = Array.from(
      document.querySelectorAll(
        '[role="menuitem"], button.mat-mdc-menu-item, .mat-mdc-menu-item, .mat-menu-item'
      )
    );

    const isPinnedFromMenu = allOpenMenuItems.some((item) => {
      const t = (
        (item.getAttribute('aria-label') || '') +
        ' ' +
        (item.getAttribute('title') || '') +
        ' ' +
        (item.innerText || item.textContent || '')
      )
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

      if (/desafix|unpin|desfij|désépingl|loslös/.test(t)) {
        return true;
      }
      return false;
    });

    if (isPinnedFromMenu) {
      dlog('ABORTADO: Notebook está FIXADO (detectado no menu ⋮ aberto):', title);
      card.dataset.ccaSkipDelete = '1';
      card.dataset.ccaIsPinned = '1';
      dismissOpenMenus();
      await sleep(200);
      return { ok: false, title, reason: 'notebook fixado (detectado no menu ⋮)' };
    }

    const menuItem = await waitFor(findOpenDeleteMenuItem, {
      timeoutMs: 5000,
      intervalMs: 120,
    });
    if (!menuItem) {
      dismissOpenMenus();
      return { ok: false, title, reason: 'opção Excluir não apareceu' };
    }
    robustClick(menuItem);

    const confirmBtn = await waitFor(findDeleteConfirmButton, {
      timeoutMs: 10000,
      intervalMs: 150,
    });
    if (!confirmBtn) {
      dismissOpenMenus();
      return { ok: false, title, reason: 'modal Delete não apareceu' };
    }
    dlog('clicando confirmar exclusão', buttonLabel(confirmBtn));
    robustClick(confirmBtn);

    let closed = await waitFor(() => !findDeleteConfirmDialog(), {
      timeoutMs: 8000,
      intervalMs: 150,
    });
    if (!closed && findDeleteConfirmDialog()) {
      const retry = findDeleteConfirmButton();
      if (retry) {
        dlog('reintento Delete no modal');
        robustClick(retry);
      }
      closed = await waitFor(() => !findDeleteConfirmDialog(), {
        timeoutMs: 6000,
        intervalMs: 150,
      });
    }

    if (findDeleteConfirmDialog()) {
      return { ok: false, title, reason: 'modal Delete ainda aberto' };
    }

    // Espera o card sumir / título sair da lista (re-render Angular).
    await waitFor(
      () => {
        if (!document.contains(card)) return true;
        const still = Array.from(
          document.querySelectorAll('project-button, .project-button, [class*="project-button"]')
        ).some((el) => notebookTitle(el) === title);
        return !still;
      },
      { timeoutMs: 4000, intervalMs: 200 }
    );
    await sleep(700);
    return { ok: true, title };
  }

  function updateDeleteButtons() {
    const deleteBtn = rootEl?.querySelector('#cca-delete-notebooks');
    const stopBtn = rootEl?.querySelector('#cca-stop-delete-notebooks');
    if (deleteBtn) deleteBtn.disabled = !!state.deletingNotebooks;
    if (stopBtn) stopBtn.disabled = !state.deletingNotebooks;
  }

  function stopDeleteNotebooks() {
    if (!state.deletingNotebooks) {
      setStatus('Nenhuma limpeza em andamento.');
      return;
    }
    state.deletingNotebooks = false;
    updateDeleteButtons();
    disconnectArmedKeepalive();
    dismissOpenMenus();
    setStatus('Limpeza interrompida.');
    dlog('limpeza: parada pelo usuário');
  }

  async function deleteUnpinnedNotebooks() {
    if (!isNotebookLM()) {
      setStatus('Esta opção só funciona na página inicial do NotebookLM.');
      return;
    }
    if (state.deletingNotebooks) {
      setStatus('Exclusão já em andamento…');
      return;
    }
    if (state.armed) {
      setStatus('Pare a execução automática antes de excluir notebooks.');
      return;
    }

    persistUiFields();
    const protectList = parseProtectTitles();
    const skipTitles = new Set();

    const allCards = findNotebookCards();
    const pinnedCards = allCards.filter(isNotebookPinned);
    const preview = findDeletableNotebooks(protectList, skipTitles);

    dlog('NotebookLM limpeza:', {
      totalCards: allCards.length,
      pinnedCount: pinnedCards.length,
      eligibleCount: preview.length,
      protectedTitles: protectList,
    });

    if (!preview.length) {
      if (allCards.length === 0) {
        setStatus(
          'Nenhum card de notebook encontrado na página. Certifique-se de estar na página inicial do NotebookLM.'
        );
      } else if (pinnedCards.length === allCards.length) {
        setStatus(
          `Nenhum notebook elegível: todos os <strong>${allCards.length}</strong> notebooks estão fixados.`
        );
      } else {
        setStatus(
          `Nenhum notebook elegível (${allCards.length} no total: ${pinnedCards.length} fixado(s), demais protegidos pelo texto do título).`
        );
      }
      return;
    }

    const sample = preview
      .slice(0, 5)
      .map((c) => notebookTitle(c))
      .join(' · ');
    const ok = window.confirm(
      `Excluir ${preview.length} notebook(s) NÃO FIXADO(S)?\n\n` +
        `Notebooks fixados e os protegidos por título serão preservados.\n\n` +
        (protectList.length
          ? `Protegidos (título contém): ${protectList.join(', ')}\n\n`
          : '') +
        `Exemplos: ${sample}${preview.length > 5 ? '…' : ''}`
    );
    if (!ok) {
      setStatus('Exclusão cancelada.');
      return;
    }

    state.deletingNotebooks = true;
    setRunningTabVisual();
    // Keepalive do SW evita throttle de timers com a aba/navegador sem foco.
    connectArmedKeepalive();
    setNlmSectionOpen(true);
    updateDeleteButtons();
    updateFab();

    let deleted = 0;
    let failed = 0;
    const failCounts = new Map(); // title -> tentativas
    const maxPasses = Math.max(preview.length * 4, 100);
    let passes = 0;
    let consecutiveEmpty = 0;
    let stoppedByUser = false;

    try {
      while (state.deletingNotebooks && passes < maxPasses) {
        passes += 1;

        try {
          if (findDeleteConfirmDialog()) {
            setStatus('Confirmando modal <strong>Delete</strong>…');
            const confirmed = await confirmPendingDeleteDialog();
            if (!state.deletingNotebooks) {
              stoppedByUser = true;
              break;
            }
            if (confirmed) {
              deleted += 1;
              consecutiveEmpty = 0;
              await sleep(700);
              continue;
            }
          }

          if (!state.deletingNotebooks) {
            stoppedByUser = true;
            break;
          }

          const list = await waitForDeletableList(protectList, skipTitles, {
            timeoutMs: consecutiveEmpty > 0 ? 4500 : 1200,
          });
          if (!state.deletingNotebooks) {
            stoppedByUser = true;
            break;
          }
          if (!list.length) {
            consecutiveEmpty += 1;
            // Só encerra após várias checagens vazias (evita parar no re-render).
            if (consecutiveEmpty >= 3) {
              dlog('lista vazia após estabilizar — fim', { deleted, failed, passes });
              break;
            }
            setStatus('Aguardando a lista de notebooks atualizar…');
            await sleep(800);
            continue;
          }
          consecutiveEmpty = 0;

          const card = list[0];
          const title = notebookTitle(card);
          setStatus(
            `Excluindo <strong>${deleted + 1}</strong>… ` +
              `"${escapeHtml(title.slice(0, 60))}"` +
              ` · restam ~${list.length}`
          );

          const result = await deleteOneNotebook(card);
          if (!state.deletingNotebooks) {
            stoppedByUser = true;
            break;
          }
          if (result.ok) {
            deleted += 1;
            failCounts.delete(title.toLowerCase());
            dlog('notebook excluído', result.title);
          } else if (result.reason?.includes('fixado')) {
            const key = title.toLowerCase();
            skipTitles.add(key);
            card.dataset.ccaSkipDelete = '1';
            card.dataset.ccaIsPinned = '1';
            dlog('notebook fixado preservado:', result.title);
            setStatus(`Preservando notebook fixado: "${escapeHtml(title.slice(0, 50))}"`);
            await sleep(300);
          } else {
            const key = title.toLowerCase();
            const n = (failCounts.get(key) || 0) + 1;
            failCounts.set(key, n);
            dlog('falha ao excluir notebook', result, `tentativa ${n}`);
            if (n >= 3) {
              failed += 1;
              skipTitles.add(key);
              card.dataset.ccaSkipDelete = '1';
              setStatus(
                `Pulando após 3 falhas: "${escapeHtml(title.slice(0, 50))}" (${escapeHtml(result.reason || '')})`
              );
            } else {
              // Não marca skip permanente — tenta de novo depois.
              dismissOpenMenus();
              await sleep(600);
            }
          }
          await sleep(600);
        } catch (err) {
          dlog('erro no loop de exclusão (continua)', err);
          dismissOpenMenus();
          await sleep(800);
        }
      }
      if (!state.deletingNotebooks) stoppedByUser = true;
    } finally {
      state.deletingNotebooks = false;
      updateDeleteButtons();
      disconnectArmedKeepalive();
      updateFab();
    }

    const left = findDeletableNotebooks(protectList, skipTitles).length;
    if (stoppedByUser) {
      setStatus(
        `Limpeza interrompida: <strong>${deleted}</strong> excluído(s)` +
          (failed ? `, ${failed} falha(s)` : '') +
          (left ? `, ${left} ainda elegível(is)` : '') +
          '.'
      );
    } else {
      setStatus(
        `Exclusão concluída: <strong>${deleted}</strong> excluído(s)` +
          (failed ? `, ${failed} falha(s)` : '') +
          (left ? `, ${left} ainda elegível(is)` : '') +
          (passes >= maxPasses ? ' · limite de tentativas' : '') +
          '.'
      );
      setFinishedTabVisual('Exclusão de notebooks concluída');
    }
  }

  // ─── NotebookLM: adição de fontes locais ──────────────────────────

  function isNotebookLMNotebookPage() {
    return isNotebookLM() && /\/notebook\/[a-zA-Z0-9_-]+/i.test(window.location.pathname);
  }

  function openRootFolderPicker() {
    chrome.runtime.sendMessage({ type: 'cca-open-picker' });
  }

  function updateConnectedFolderStatus() {
    try {
      chrome.runtime.sendMessage({ type: 'cca-get-connected-folder' }, (res) => {
        const nameEl = rootEl?.querySelector('#cca-folder-name');
        if (!nameEl) return;
        if (res?.ok && res.name) {
          nameEl.textContent = res.name;
          nameEl.style.color = '#7ee787';
        } else {
          nameEl.textContent = 'Não conectada';
          nameEl.style.color = '#f85149';
        }
      });
    } catch {
      // background não respondeu
    }
  }

  function extractBatchCode(path) {
    if (!path) return '';
    const resolved = resolveClipboardTarget(path);
    if (resolved?.batchCode) return resolved.batchCode;
    const token = extractBatchCodeToken(String(path));
    if (token) return token;
    const clean = stripTrailingFilename(String(path).trim().replace(/^[\\/"']+|[\\/"']+$/g, ''));
    const parts = clean.split(/[/\\]/).filter(Boolean);
    return parts[parts.length - 1] || '';
  }

  function syncNlmDataset() {
    try {
      const isPathValid = isValidSourceTarget(state.nlmSourcesPath);
      const batchCode = isPathValid ? extractBatchCode(state.nlmSourcesPath || '') : '';
      if (document.documentElement.dataset) {
        document.documentElement.dataset.ccaNlmBatchCode = batchCode;
        document.documentElement.dataset.ccaNlmSourcesPath = isPathValid ? (state.nlmSourcesPath || '') : '';
        document.documentElement.dataset.ccaAutoUploadFiles = state.autoUploadFiles ? '1' : '0';
        document.documentElement.dataset.ccaNlmCancelled = userCancelledModalUpload ? '1' : '0';
      }
    } catch (_) {}
  }

  function highlightSendButton(highlight = true, path = '') {
    const pasteBtn = rootEl?.querySelector('#cca-paste-and-add-sources');
    const addonBtn = rootEl?.querySelector('#cca-add-sources-manual');
    const panelBatchCode = rootEl?.querySelector('#cca-panel-batch-code');
    const targetPath = (path || state.nlmSourcesPath || '').trim();
    const isPathValid = isValidSourceTarget(targetPath);
    const batchCode = isPathValid ? extractBatchCode(targetPath) : '';
    const destLabel = isGemini() ? 'ao Gemini' : 'ao NotebookLM';
    syncNlmDataset();

    if (panelBatchCode) {
      panelBatchCode.textContent = isPathValid ? (batchCode || 'Nenhum') : 'Nenhuma';
    }
    updateGeminiAttachButtonState(isPathValid ? batchCode : '', isPathValid ? targetPath : '');
    if (isPathValid && extractBatchCodeToken(batchCode)) {
      setDetectedBatchExternal(extractBatchCodeToken(batchCode));
    }

    if (highlight && isPathValid) {
      pasteBtn?.classList.add('cca-btn-highlighted');
      addonBtn?.classList.add('cca-btn-highlighted');
      if (pasteBtn) {
        pasteBtn.innerHTML = `📁 Enviar Arquivos: <strong>${escapeHtml(batchCode || targetPath)}</strong> ⬆️`;
        pasteBtn.title = `Clique aqui para enviar os arquivos do lote "${batchCode || targetPath}" ${destLabel}`;
      }
      if (addonBtn) {
        addonBtn.title = `Enviar arquivos da pasta "${targetPath}" ${destLabel}`;
      }
      if (!state.armed && (isNotebookLM() || !isGemini())) {
        setStatus(
          `Pasta detectada:<br>` +
          `<strong style="word-break: break-all; color: #58a6ff;">${escapeHtml(targetPath)}</strong><br>` +
          `Lote: <strong style="color: #7ee787;">${escapeHtml(batchCode || targetPath)}</strong><br>` +
          `Clique em <strong>"Enviar Arquivos"</strong> para adicionar.`
        );
      }
    } else {
      pasteBtn?.classList.remove('cca-btn-highlighted');
      addonBtn?.classList.remove('cca-btn-highlighted');
      if (pasteBtn) {
        pasteBtn.innerHTML = isGemini()
          ? '📁 Colar da Área de Transf. & Anexar'
          : '📁 Colar da Área de Transf. & Enviar Arquivos';
        pasteBtn.title = isGemini()
          ? 'Lê o caminho ou link copiado na área de transferência e anexa os arquivos diretamente no Gemini'
          : 'Lê o caminho copiado na área de transferência e envia como ARQUIVOS no NotebookLM';
      }
      if (!isPathValid && isNotebookLM() && !state.armed) {
        setStatus('Nenhuma pasta identificada.');
      }
    }
  }

  function getNotebookLMOpenDialog() {
    try {
      const candidates = Array.from(
        document.querySelectorAll('mat-dialog-container, [role="dialog"], div[aria-modal="true"]')
      );
      for (const d of candidates) {
        if (d.closest('#cca-root') || d.id?.startsWith('cca-')) continue;
        if (d.offsetParent === null && d.offsetWidth === 0 && d.offsetHeight === 0) continue;
        const txt = (d.textContent || '').replace(/\s+/g, ' ').toLowerCase();
        if (
          txt.includes('solte seus arquivos') ||
          txt.includes('drop your files') ||
          txt.includes('adicionar fontes') ||
          txt.includes('add sources') ||
          txt.includes('pesquise novas fontes') ||
          txt.includes('enviar arquivos') ||
          txt.includes('fazer upload') ||
          txt.includes('upload files') ||
          txt.includes('selecionar arquivos') ||
          txt.includes('selecionar arquivo')
        ) {
          return d;
        }
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  function isNotebookLMModalButtonHighlighted() {
    try {
      const dialog = getNotebookLMOpenDialog() || document.querySelector('.cdk-overlay-container');
      if (dialog && dialog.querySelector('.cca-nlm-modal-upload-highlighted, .cca-nlm-highlighted-btn')) {
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  let isAutoArming = false;
  let lastAutoArmedPath = '';
  let lastUploadedPath = '';
  let userDismissedModal = false;
  let userCancelledModalUpload = false;

  async function autoArmAndHighlightModalUpload(targetPath, force = false) {
    if (!targetPath || !isValidSourceTarget(targetPath) || !isNotebookLM() || !isNotebookLMNotebookPage()) return;
    if (isAutoArming) return;
    if (!force && lastUploadedPath === targetPath) return;

    // CRUCIAL: Só executa preparação se o modal de fontes do NotebookLM estiver REALMENTE aberto na tela!
    const dialog = getNotebookLMOpenDialog();
    if (!dialog) return;

    // O modal está aberto na tela, portanto não está descartado
    userDismissedModal = false;

    // Evita chamadas repetidas desnecessárias se o bridge já estiver preparado com os arquivos do caminho solicitado
    const isBridgeArmed = document.documentElement.dataset?.ccaNlmArmed === '1';
    if (!force && lastAutoArmedPath === targetPath && isBridgeArmed) return;

    isAutoArming = true;
    lastAutoArmedPath = targetPath;
    const batchCode = extractBatchCode(targetPath);
    dlog('autoArmAndHighlightModalUpload: preparando card do lote no modal:', targetPath, 'Lote:', batchCode);

    try {
      chrome.runtime.sendMessage({ type: 'cca-read-folder-files', path: targetPath }, async (res) => {
        isAutoArming = false;
        if (!res?.ok) {
          const errMsg = res?.message || res?.error || 'Erro ao ler pasta';
          console.warn('[CCA] autoArmAndHighlightModalUpload falha:', errMsg);
          if (res?.error === 'no_handle') {
            setStatus('Clique em "Conectar pasta" para selecionar a pasta raiz dos arquivos.');
          } else {
            setStatus(`Pasta "${escapeHtml(targetPath)}":<br>${escapeHtml(errMsg)}`);
          }
          return;
        }

        const files = res.files;
        if (!files || !files.length) {
          setStatus(`Nenhum arquivo encontrado em "${escapeHtml(res.folderName || targetPath)}".`);
          return;
        }

        const resolvedBatchCode = extractBatchCode(res.folderName || batchCode) || res.folderName || batchCode;
        callMainWorldBridge('update_batch_info', {
          batchCode: resolvedBatchCode,
          folderName: res.folderName || resolvedBatchCode,
          path: targetPath,
          count: files.length
        });

        checkAndUpdateInputWithFiles(files, targetPath, true);
        if (extractBatchCodeToken(resolvedBatchCode)) {
          setDetectedBatchExternal(extractBatchCodeToken(resolvedBatchCode));
        }

        try {
          const result = await uploadFilesToNotebookLM(files, 'file', {
            batchCode: resolvedBatchCode,
            folderName: res.folderName || resolvedBatchCode,
            path: targetPath
          });
          if (result?.waitingManualClick) {
            setStatus(
              `📦 Lote <strong style="color:#7ee787;">${escapeHtml(resolvedBatchCode)}</strong> (${result.count} arquivo(s)) pronto.<br>` +
              `Clique no card <strong>"Lote a enviar"</strong> no modal para anexar sem abrir janela, ou em <strong>"Enviar arquivos"</strong> para escolher manualmente.`
            );
          }
        } catch (uErr) {
          console.warn('[CCA] Erro ao preparar card do modal:', uErr);
        }
      });
    } catch (err) {
      isAutoArming = false;
      console.warn('[CCA] autoArmAndHighlightModalUpload erro:', err);
    }
  }

  let isPreloadingNlm = false;
  let lastPreloadedNlmPath = '';

  function preloadNotebookLMFiles(targetPath) {
    if (!targetPath || !isValidSourceTarget(targetPath) || !isNotebookLM() || !isNotebookLMNotebookPage()) return;
    const isBridgeArmed = document.documentElement.dataset?.ccaNlmArmed === '1';
    if (isPreloadingNlm) return;
    if (lastPreloadedNlmPath === targetPath && isBridgeArmed) return;

    isPreloadingNlm = true;
    lastPreloadedNlmPath = targetPath;
    const batchCode = extractBatchCode(targetPath);

    try {
      chrome.runtime.sendMessage({ type: 'cca-read-folder-files', path: targetPath }, async (res) => {
        isPreloadingNlm = false;
        if (!res?.ok || !Array.isArray(res.files) || !res.files.length) return;
        const resolvedBatchCode = extractBatchCode(res.folderName || batchCode) || res.folderName || batchCode;
        callMainWorldBridge('update_batch_info', {
          batchCode: resolvedBatchCode,
          folderName: res.folderName || resolvedBatchCode,
          path: targetPath,
          count: res.files.length
        });
        await uploadFilesToNotebookLM(res.files, 'file', {
          batchCode: resolvedBatchCode,
          folderName: res.folderName || resolvedBatchCode,
          path: targetPath,
          immediate: false
        });
      });
    } catch (_) {
      isPreloadingNlm = false;
    }
  }

  async function autoCaptureClipboardPath() {
    if (!isNotebookLM() && !isGemini()) return;
    try {
      const clipText = (await navigator.clipboard.readText()) || '';
      const resolved = resolveClipboardTarget(clipText);

      // Se o que está na área de transferência NÃO for uma pasta/link/lote válido:
      if (!resolved) {
        // Se o valor salvo anteriormente no state também não for válido, limpa imediatamente
        if (state.nlmSourcesPath && !isValidSourceTarget(state.nlmSourcesPath)) {
          state.nlmSourcesPath = '';
          const inputEl = rootEl?.querySelector('#cca-sources-path');
          if (inputEl) inputEl.value = '';
          persistUiFields();
        }

        if (isValidSourceTarget(state.nlmSourcesPath)) {
          if (!userDismissedModal) highlightSendButton(true, state.nlmSourcesPath);
          const isBridgeArmed = document.documentElement.dataset?.ccaNlmArmed === '1';
          if (
            isNotebookLM() &&
            isNotebookLMNotebookPage() &&
            !userDismissedModal &&
            !isBridgeArmed &&
            getNotebookLMOpenDialog()
          ) {
            void autoArmAndHighlightModalUpload(state.nlmSourcesPath, true);
          }
        } else {
          highlightSendButton(false);
          if (isNotebookLM() && !state.armed) {
            setStatus('Nenhuma pasta identificada.');
          }
        }
        return;
      }

      const clean = resolved.targetPath;
      // Aqui, clean É um caminho/lote válido!
      const inputEl = rootEl?.querySelector('#cca-sources-path');
      if (inputEl && inputEl.value !== clean) {
        inputEl.value = clean;
      }
      const isNewPath = state.nlmSourcesPath !== clean;
      if (isNewPath) {
        lastUploadedPath = '';
        userDismissedModal = false;
      }
      state.nlmSourcesPath = clean;
      persistUiFields();

      if (!userDismissedModal || isNewPath) {
        highlightSendButton(true, clean);
      }
      dlog('autoCaptureClipboardPath: alvo válido capturado da área de transferência:', clean, 'lote:', resolved.batchCode);

      if (isNewPath) {
        checkAndUpdateInputForPath(clean, true);
      }

      if (isNotebookLM() && isNotebookLMNotebookPage()) {
        preloadNotebookLMFiles(clean);
      }

      // Só prepara/destaca o botão no modal do NotebookLM se o modal de fontes já estiver aberto!
      const isBridgeArmed = document.documentElement.dataset?.ccaNlmArmed === '1';
      if (
        isNotebookLM() &&
        isNotebookLMNotebookPage() &&
        (!isBridgeArmed || isNewPath) &&
        !userDismissedModal &&
        getNotebookLMOpenDialog()
      ) {
        void autoArmAndHighlightModalUpload(clean, true);
      }
    } catch (e) {
      dlog('autoCaptureClipboardPath: aguardando foco da página:', e);
      if (isValidSourceTarget(state.nlmSourcesPath) && (isNotebookLM() || isGemini()) && !userDismissedModal) {
        highlightSendButton(true, state.nlmSourcesPath);
        const isBridgeArmed = document.documentElement.dataset?.ccaNlmArmed === '1';
        if (
          isNotebookLM() &&
          isNotebookLMNotebookPage() &&
          !isBridgeArmed &&
          getNotebookLMOpenDialog()
        ) {
          void autoArmAndHighlightModalUpload(state.nlmSourcesPath, true);
        }
      } else {
        highlightSendButton(false);
      }
    }
  }

  async function pasteAndAddSourcesToNotebookLM(mode = 'file') {
    let clipText = '';
    try {
      clipText = (await navigator.clipboard.readText()) || '';
    } catch (e) {
      console.warn('[CCA] Leitura do clipboard via API falhou:', e);
    }

    const clipResolved = resolveClipboardTarget(clipText);
    const inputEl = rootEl?.querySelector('#cca-sources-path');
    const savedPath = (inputEl?.value.trim() || state.nlmSourcesPath || '').trim();
    const savedResolved = resolveClipboardTarget(savedPath);

    let path = '';
    if (clipResolved) {
      path = clipResolved.targetPath;
    } else if (savedResolved) {
      path = savedResolved.targetPath;
    }

    if (!path) {
      highlightSendButton(false);
      setStatus('Nenhuma pasta ou link de lote identificado. Copie o caminho ou link na área de transferência.');
      return;
    }

    if (inputEl) {
      inputEl.value = path;
    }
    state.nlmSourcesPath = path;
    persistUiFields();
    checkAndUpdateInputForPath(path, true);

    await executeAddSources(path, mode);
  }

  async function addSourcesFromPathInput(mode = 'file') {
    const inputEl = rootEl?.querySelector('#cca-sources-path');
    const rawSaved = (inputEl?.value.trim() || state.nlmSourcesPath || '').trim();
    let resolved = resolveClipboardTarget(rawSaved);
    if (!resolved) {
      try {
        const clip = (await navigator.clipboard.readText()) || '';
        resolved = resolveClipboardTarget(clip);
      } catch (_) {}
    }
    if (!resolved) {
      highlightSendButton(false);
      setStatus('Nenhuma pasta ou link de lote identificado. Digite ou copie o caminho/link.');
      return;
    }
    const path = resolved.targetPath;
    if (inputEl) inputEl.value = path;
    state.nlmSourcesPath = path;
    persistUiFields();
    checkAndUpdateInputForPath(path, true);
    await executeAddSources(path, mode);
  }

  function base64ToArrayBufferContent(base64) {
    const bin = atob(base64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes.buffer;
  }

  function buildWebFilesFromFolderPayload(filesData) {
    return (filesData || []).map((f) => {
      let content;
      if (typeof f.text === 'string' && f.text.length > 0) {
        content = f.text;
      } else if (f.base64) {
        content = base64ToArrayBufferContent(f.base64);
      } else if (f.buffer instanceof ArrayBuffer && f.buffer.byteLength > 0) {
        content = f.buffer;
      } else if (Array.isArray(f.buffer) && f.buffer.length > 0) {
        content = new Uint8Array(f.buffer).buffer;
      } else if (typeof f.text === 'string') {
        content = f.text;
      } else {
        content = '';
      }
      const mime = f.type || (f.name.endsWith('.md') ? 'text/markdown' : 'text/plain');
      return new File([content], f.name, {
        type: mime,
        lastModified: f.lastModified || Date.now()
      });
    });
  }

  function findGeminiFileInput() {
    const selectors = [
      'images-files-uploader input[type="file"].hidden-file-input',
      'uploader input[type="file"].hidden-file-input[accept*=".txt"]',
      'images-files-uploader input[type="file"][name="Filedata"]',
      '.input-area-container input[type="file"]',
      'input[type="file"].hidden-file-input'
    ];
    for (const sel of selectors) {
      const inp = document.querySelector(sel);
      if (inp && !inp.closest('#cca-root')) return inp;
    }
    return null;
  }

  async function attachFilesToGemini(filesData) {
    const webFiles = buildWebFilesFromFolderPayload(filesData);
    if (!webFiles.length) {
      throw new Error('Nenhum arquivo válido para anexar no Gemini.');
    }

    const dt = new DataTransfer();
    for (const wf of webFiles) dt.items.add(wf);

    const fileInput = findGeminiFileInput();
    if (fileInput) {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
      if (nativeSetter) {
        try {
          nativeSetter.call(fileInput, dt.files);
        } catch (_) {
          fileInput.files = dt.files;
        }
      } else {
        fileInput.files = dt.files;
      }
      fileInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return {
        success: true,
        count: webFiles.length,
        method: 'file_input',
        fileNames: webFiles.map((f) => f.name)
      };
    }

    const dropzone = document.querySelector('.xap-uploader-dropzone, xap-uploader-dropzone, .chat-container');
    if (dropzone) {
      const rect = dropzone.getBoundingClientRect();
      const dragOpts = {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dt,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2
      };
      dropzone.dispatchEvent(new DragEvent('dragenter', dragOpts));
      dropzone.dispatchEvent(new DragEvent('dragover', dragOpts));
      dropzone.dispatchEvent(new DragEvent('drop', dragOpts));
      return {
        success: true,
        count: webFiles.length,
        method: 'drag_and_drop',
        fileNames: webFiles.map((f) => f.name)
      };
    }

    throw new Error('Campo de upload de arquivos do Gemini não encontrado.');
  }

  let geminiAttachFeedbackTimer = null;
  let geminiAttachBusy = false;

  function setGeminiAttachButtonVisual(mode, labelText, tooltipText = '') {
    const btn = document.getElementById('cca-gemini-attach-btn');
    if (!btn) return;
    btn.classList.remove(
      'cca-gemini-attach-has-batch',
      'cca-gemini-attach-loading',
      'cca-gemini-attach-success',
      'cca-gemini-attach-error'
    );
    if (mode === 'batch') btn.classList.add('cca-gemini-attach-has-batch');
    else if (mode === 'loading') btn.classList.add('cca-gemini-attach-loading');
    else if (mode === 'success') btn.classList.add('cca-gemini-attach-success');
    else if (mode === 'error') btn.classList.add('cca-gemini-attach-error');

    const labelEl = btn.querySelector('.cca-gemini-attach-label');
    if (labelEl) labelEl.textContent = labelText;
    if (tooltipText) btn.title = tooltipText;
  }

  function updateGeminiAttachButtonState(batchCode = '', targetPath = '') {
    const btn = document.getElementById('cca-gemini-attach-btn');
    if (!btn || geminiAttachBusy) return;
    if (btn.dataset.feedbackLock === '1') return;

    const code = (batchCode || extractBatchCode(state.nlmSourcesPath) || '').trim();
    const path = (targetPath || state.nlmSourcesPath || '').trim();
    if (code && isValidSourceTarget(path)) {
      setGeminiAttachButtonVisual(
        'batch',
        code,
        `Anexar arquivos do lote "${code}" (${path}) sem abrir janela`
      );
    } else {
      setGeminiAttachButtonVisual(
        'idle',
        'Anexar lote',
        'Ler caminho ou link da área de transferência e anexar arquivos sem abrir janela'
      );
    }
  }

  function flashGeminiAttachFeedback(mode, labelText, tooltipText = '', durationMs = 2600) {
    const btn = document.getElementById('cca-gemini-attach-btn');
    if (!btn) return;
    clearTimeout(geminiAttachFeedbackTimer);
    btn.dataset.feedbackLock = '1';
    setGeminiAttachButtonVisual(mode, labelText, tooltipText);
    geminiAttachFeedbackTimer = setTimeout(() => {
      if (btn) btn.dataset.feedbackLock = '0';
      updateGeminiAttachButtonState();
    }, durationMs);
  }

  async function handleGeminiAttachFromClipboard() {
    if (geminiAttachBusy) return;
    // Se o bridge MAIN world já assumiu o clique síncrono com os arquivos pré-carregados, evita duplicar o envio
    const handledAt = Number(document.documentElement.dataset?.ccaNlmFloatingHandled || 0);
    if (isNotebookLM() && handledAt && Date.now() - handledAt < 1200) {
      return;
    }
    geminiAttachBusy = true;
    clearTimeout(geminiAttachFeedbackTimer);
    const btn = document.getElementById('cca-gemini-attach-btn');
    if (btn) btn.dataset.feedbackLock = '0';
    setGeminiAttachButtonVisual('loading', 'Lendo…', 'Lendo área de transferência e buscando arquivos do lote…');

    try {
      let clipText = '';
      try {
        clipText = (await navigator.clipboard.readText()) || '';
      } catch (e) {
        console.warn('[CCA] Leitura do clipboard ao clicar falhou:', e);
      }

      const clipResolved = resolveClipboardTarget(clipText);
      const savedResolved = resolveClipboardTarget(state.nlmSourcesPath);
      const resolved = clipResolved || savedResolved;

      if (!resolved) {
        geminiAttachBusy = false;
        flashGeminiAttachFeedback(
          'error',
          'Sem lote',
          'Nenhum caminho ou link de lote encontrado na área de transferência.',
          3000
        );
        setStatus('Nenhum caminho ou link de lote identificado na área de transferência.');
        return;
      }

      const targetPath = resolved.targetPath;
      const batchCode = resolved.batchCode || extractBatchCode(targetPath);
      state.nlmSourcesPath = targetPath;
      const inputEl = rootEl?.querySelector('#cca-sources-path');
      if (inputEl) inputEl.value = targetPath;
      persistUiFields();
      highlightSendButton(true, targetPath);

      if (isNotebookLM() && !isNotebookLMNotebookPage()) {
        geminiAttachBusy = false;
        setStatus('Abra ou crie um caderno do NotebookLM antes de anexar fontes.');
        flashGeminiAttachFeedback('error', 'Abra um caderno', 'Abra um caderno do NotebookLM primeiro.', 3000);
        return;
      }

      setGeminiAttachButtonVisual('loading', batchCode || 'Anexando…', `Lendo arquivos de "${batchCode || targetPath}"…`);
      setStatus(`Lendo arquivos do lote <strong>${escapeHtml(batchCode || targetPath)}</strong>…`);

      chrome.runtime.sendMessage({ type: 'cca-read-folder-files', path: targetPath }, async (res) => {
        try {
          if (!res?.ok) {
            const errMsg = res?.message || res?.error || 'Erro ao ler pasta';
            setStatus(`Falha ao anexar lote: ${escapeHtml(errMsg)}`);
            if (res?.error === 'no_handle' || /permiss|conectar pasta/i.test(errMsg)) {
              openRootFolderPicker();
              flashGeminiAttachFeedback('error', 'Conectar pasta', errMsg, 3500);
            } else {
              flashGeminiAttachFeedback('error', 'Não encontrado', errMsg, 3500);
            }
            return;
          }

          const files = res.files;
          if (!files || !files.length) {
            setStatus(`Nenhum arquivo encontrado em "${escapeHtml(res.folderName || batchCode)}".`);
            flashGeminiAttachFeedback('error', 'Pasta vazia', 'Nenhum arquivo encontrado na pasta.', 3000);
            return;
          }

          const resolvedCode = extractBatchCode(res.folderName || batchCode) || res.folderName || batchCode;
          const result = isNotebookLM()
            ? await uploadFilesToNotebookLM(files, 'file', {
                batchCode: resolvedCode,
                folderName: res.folderName || resolvedCode,
                path: targetPath,
                immediate: true
              })
            : await attachFilesToGemini(files);

          checkAndUpdateInputWithFiles(files, targetPath, true);
          for (const f of files) {
            processTextForClassInfo(f.name);
          }
          setDetectedBatchExternal(resolvedCode, { lockFromUpload: true });

          const namesPreview = (result.fileNames || []).slice(0, 3).join(', ') + ((result.fileNames?.length || 0) > 3 ? '…' : '');
          const destName = isNotebookLM() ? 'NotebookLM' : 'Gemini';
          setStatus(
            `✓ <strong>${result.count}</strong> arquivo(s) do lote <strong>${escapeHtml(resolvedCode)}</strong> anexado(s) no ${destName}!<br>` +
            `<small>[${escapeHtml(namesPreview)}]</small>`
          );
          flashGeminiAttachFeedback(
            'success',
            `✓ ${result.count} (${resolvedCode})`,
            `${result.count} arquivo(s) anexado(s): ${(result.fileNames || []).join(', ')}`,
            2800
          );
        } catch (err) {
          console.error('[CCA] Erro ao anexar arquivos:', err);
          setStatus(`Falha ao anexar arquivos: ${escapeHtml(err?.message || String(err))}`);
          flashGeminiAttachFeedback('error', 'Erro ao anexar', err?.message || String(err), 3500);
        } finally {
          geminiAttachBusy = false;
        }
      });
    } catch (outerErr) {
      geminiAttachBusy = false;
      console.error('[CCA] handleGeminiAttachFromClipboard erro:', outerErr);
      flashGeminiAttachFeedback('error', 'Erro', outerErr?.message || String(outerErr), 3000);
    }
  }

  function findFloatingAttachContainer() {
    if (isGeminiApp()) {
      const plusBtn = document.querySelector('button[aria-label="Envio e ferramentas"], simplified-input-menu button[aria-haspopup="menu"]');
      const hostEl = plusBtn?.closest('.input-area-container') || document.querySelector('.input-area-container');
      if (hostEl && plusBtn) return { hostEl, isNlm: false };
      return null;
    }
    if (isNotebookLM() && isNotebookLMNotebookPage()) {
      const hostEl = document.querySelector('.query-box-container') || document.querySelector('query-box .input-group');
      const inputEl = hostEl?.querySelector('textarea[aria-label="Caixa de consulta"], textarea.query-box-input');
      if (hostEl && inputEl) return { hostEl, isNlm: true };
      return null;
    }
    return null;
  }

  function ensureGeminiAttachButton() {
    const target = findFloatingAttachContainer();
    if (!target) return;
    const { hostEl, isNlm } = target;

    hostEl.classList.add('cca-floating-attach-host');

    let wrap = hostEl.querySelector('#cca-gemini-attach-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'cca-gemini-attach-wrap';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'cca-gemini-attach-btn';
      btn.setAttribute('aria-label', 'Anexar arquivos do lote da área de transferência');

      const iconSpan = document.createElement('span');
      iconSpan.className = 'cca-gemini-attach-icon';
      iconSpan.setAttribute('aria-hidden', 'true');
      iconSpan.textContent = '📎';

      const labelSpan = document.createElement('span');
      labelSpan.className = 'cca-gemini-attach-label';
      labelSpan.textContent = 'Anexar lote';

      btn.appendChild(iconSpan);
      btn.appendChild(labelSpan);

      btn.addEventListener('pointerenter', () => {
        if (isNotebookLM() || isGemini()) {
          void autoCaptureClipboardPath();
        }
      });

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void handleGeminiAttachFromClipboard();
      });

      wrap.appendChild(btn);
      hostEl.insertBefore(wrap, hostEl.firstChild);
      updateGeminiAttachButtonState();
    }

    wrap.classList.toggle('cca-floating-attach-nlm', isNlm);

    // Posiciona acima se a janela/painel estiver estreito e não houver espaço à esquerda
    try {
      const rect = hostEl.getBoundingClientRect();
      const boundaryEl = isNlm
        ? hostEl.closest('chat-panel, section.chat-panel, .panel-container')
        : hostEl.parentElement;
      const boundaryRect = boundaryEl?.getBoundingClientRect();
      const leftSpace = boundaryRect ? (rect.left - boundaryRect.left) : rect.left;
      wrap.classList.toggle('cca-gemini-attach-compact-top', leftSpace < 155);
    } catch (_) {}
  }

  async function executeAddSources(targetPath, mode = 'file') {
    const resolved = resolveClipboardTarget(targetPath);
    const cleanTarget = resolved ? resolved.targetPath : '';
    if (!cleanTarget) {
      highlightSendButton(false);
      setStatus('Nenhuma pasta ou link de lote identificado.');
      return;
    }
    userDismissedModal = false;
    lastUploadedPath = '';
    highlightSendButton(true, cleanTarget);
    if (isGemini()) {
      setStatus(`Lendo arquivos da pasta no disco…`);
      chrome.runtime.sendMessage({ type: 'cca-read-folder-files', path: cleanTarget }, async (res) => {
        if (!res?.ok) {
          const errMsg = res?.message || res?.error || 'Erro ao ler pasta';
          setStatus(`Falha: ${escapeHtml(errMsg)}`);
          if (res?.error === 'no_handle' || /permiss|conectar pasta/i.test(errMsg)) {
            openRootFolderPicker();
          }
          return;
        }
        const files = res.files;
        if (!files || !files.length) {
          setStatus(`Nenhum arquivo encontrado em "${escapeHtml(res.folderName || cleanTarget)}".`);
          return;
        }
        try {
          const resolvedBatchCode = extractBatchCode(res.folderName || cleanTarget) || res.folderName || extractBatchCode(cleanTarget);
          const result = await attachFilesToGemini(files);
          checkAndUpdateInputWithFiles(files, cleanTarget, true);
          for (const f of files) {
            processTextForClassInfo(f.name);
          }
          setDetectedBatchExternal(resolvedBatchCode, { lockFromUpload: true });
          const namesPreview = (result.fileNames || []).slice(0, 3).join(', ') + ((result.fileNames?.length || 0) > 3 ? '…' : '');
          setStatus(`✓ <strong>${result.count}</strong> arquivo(s) do lote <strong>${escapeHtml(resolvedBatchCode)}</strong> anexado(s) no Gemini [${escapeHtml(namesPreview)}]!`);
          flashGeminiAttachFeedback('success', `✓ ${result.count} (${resolvedBatchCode})`, `${result.count} arquivo(s) anexado(s)`, 2800);
        } catch (err) {
          setStatus(`Falha ao anexar no Gemini: ${escapeHtml(err?.message || String(err))}`);
        }
      });
      return;
    }
    if (!isNotebookLM()) {
      setStatus('Esta opção funciona no NotebookLM ou no Gemini.');
      return;
    }
    if (!isNotebookLMNotebookPage()) {
      setStatus('Abra ou crie um caderno do NotebookLM antes de adicionar fontes.');
      return;
    }

    const actionDesc = mode === 'text' ? 'como texto copiado' : 'como arquivos';
    console.log(`[CCA] Adicionar fontes (${actionDesc}) — caminho solicitado:`, cleanTarget);
    setStatus(`Lendo arquivos da pasta no disco…`);

    chrome.runtime.sendMessage({ type: 'cca-read-folder-files', path: cleanTarget }, async (res) => {
      console.log('[CCA] Resposta recebida do background:', res);
      if (!res?.ok) {
        const errMsg = res?.message || res?.error || 'Erro ao ler pasta';
        console.warn('[CCA] Falha na leitura da pasta:', errMsg);
        setStatus(`Falha: ${errMsg}`);
        if (res?.error === 'no_handle') {
          openRootFolderPicker();
        }
        return;
      }

      const files = res.files;
      if (!files || !files.length) {
        setStatus(`Nenhum arquivo encontrado em "${res.folderName}".`);
        return;
      }

      checkAndUpdateInputWithFiles(files, cleanTarget, true);

      const resolvedBatchCode = extractBatchCode(res.folderName || cleanTarget) || res.folderName || extractBatchCode(cleanTarget);
      callMainWorldBridge('update_batch_info', {
        batchCode: resolvedBatchCode,
        folderName: res.folderName || resolvedBatchCode,
        path: cleanTarget,
        count: files.length
      });

      setStatus(`Encontrados <strong>${files.length}</strong> arquivo(s) em "${escapeHtml(resolvedBatchCode)}". Anexando ${actionDesc}…`);

      try {
        const result = await uploadFilesToNotebookLM(files, mode, {
          batchCode: resolvedBatchCode,
          folderName: res.folderName || resolvedBatchCode,
          path: cleanTarget,
          immediate: mode !== 'text'
        });
        if (result.waitingManualClick) {
          setStatus(
            `📦 Lote <strong style="color:#7ee787;">${escapeHtml(resolvedBatchCode)}</strong> (${result.count} arquivo${result.count > 1 ? 's' : ''}) pronto.<br>` +
            `Clique no botão <strong>"Lote a enviar"</strong> no modal para anexar diretamente.`
          );
          return;
        }

        setDetectedBatchExternal(resolvedBatchCode, { lockFromUpload: true });
        const namesPreview = (result.fileNames || []).slice(0, 3).join(', ') + ((result.fileNames?.length || 0) > 3 ? '…' : '');
        let methodDesc = ' (upload de arquivos)';
        if (result.method === 'copied_text') methodDesc = ' (texto copiado)';
        else if (result.method === 'drag_and_drop') methodDesc = ' (arrastar e soltar)';
        else if (result.method === 'file_picker_api') methodDesc = ' (File Picker API)';
        setStatus(`✓ <strong>${result.count}</strong> fonte(s) enviada(s) ao NotebookLM${methodDesc} [${namesPreview}]!`);
        flashGeminiAttachFeedback('success', `✓ ${result.count} (${resolvedBatchCode})`, `${result.count} fonte(s) enviada(s)`, 2800);
      } catch (err) {
        console.error('[CCA] uploadFilesToNotebookLM erro:', err);
        setStatus(`Falha ao adicionar fontes: ${err.message || String(err)}`);
      }
    });
  }

  // Listener para confirmação de upload e clique no botão de lote no modal
  window.addEventListener('message', (ev) => {
    if (ev.data?.type === 'CCA_NLM_BATCH_CARD_CLICK') {
      void handleGeminiAttachFromClipboard();
      return;
    }

    if (ev.data?.type === 'CCA_NLM_UPLOAD_CONFIRMED') {
      lastUploadedPath = state.nlmSourcesPath || '';
      userDismissedModal = true;
      userCancelledModalUpload = false;
      syncNlmDataset();
      const uploadedBatch = extractBatchCode(state.nlmSourcesPath);
      if (uploadedBatch && extractBatchCodeToken(uploadedBatch)) {
        setDetectedBatchExternal(extractBatchCodeToken(uploadedBatch), { lockFromUpload: true });
      }
      highlightSendButton(false);
      const names = (ev.data.fileNames || []).slice(0, 3).join(', ') + ((ev.data.fileNames?.length || 0) > 3 ? '…' : '');
      setStatus(`✓ <strong>${ev.data.count}</strong> fonte(s) enviada(s) ao NotebookLM!<br>[${escapeHtml(names)}]`);
      if (Array.isArray(ev.data.fileNames) && ev.data.fileNames.length > 0) {
        checkAndUpdateInputWithFiles(ev.data.fileNames, 'nlm-upload-confirmed', true);
        for (const fn of ev.data.fileNames) {
          processTextForClassInfo(fn);
        }
      }
    }

    if (ev.data?.type === 'CCA_NLM_REQUEST_BATCH_INFO') {
      syncNlmDataset();
      const bCode = extractBatchCode(state.nlmSourcesPath);
      callMainWorldBridge('update_batch_info', {
        batchCode: bCode,
        folderName: bCode,
        path: state.nlmSourcesPath || ''
      });
    }

    if (ev.data?.type === 'CCA_NLM_MODAL_OPENED') {
      userCancelledModalUpload = false;
      userDismissedModal = false;
      lastAutoArmedPath = '';
      lastUploadedPath = '';
      syncNlmDataset();
      const bCode = extractBatchCode(state.nlmSourcesPath);
      callMainWorldBridge('update_batch_info', {
        batchCode: bCode,
        folderName: bCode,
        path: state.nlmSourcesPath || ''
      });
      if (isNotebookLMNotebookPage() && state.nlmSourcesPath) {
        void autoArmAndHighlightModalUpload(state.nlmSourcesPath, true);
      }
    }

    if (ev.data?.type === 'CCA_NLM_MODAL_CLOSED_BY_USER') {
      userDismissedModal = true;
      userCancelledModalUpload = false;
      syncNlmDataset();
      if (state.nlmSourcesPath && isValidSourceTarget(state.nlmSourcesPath)) {
        highlightSendButton(true, state.nlmSourcesPath);
        if (!state.armed) {
          setStatus(
            `Modal de fontes fechado.<br>` +
            `Pasta detectada: <strong style="word-break: break-all; color: #58a6ff;">${escapeHtml(state.nlmSourcesPath)}</strong><br>` +
            `Lote: <strong style="color: #7ee787;">${escapeHtml(extractBatchCode(state.nlmSourcesPath))}</strong>`
          );
        }
      } else {
        highlightSendButton(false);
        if (!state.armed) {
          setStatus('Modal de fontes fechado. Nenhuma pasta identificada.');
        }
      }
    }
  });

  function callMainWorldBridge(action, payload, timeoutMs = 25000) {
    return new Promise((resolve) => {
      const reqId = 'cca_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMsg);
        resolve({ ok: false, error: 'timeout', message: 'Bridge no MAIN world não respondeu a tempo.' });
      }, timeoutMs);

      function onMsg(ev) {
        if (ev.data?.type === 'CCA_NLM_BRIDGE_RES' && ev.data?.reqId === reqId) {
          clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          resolve(ev.data);
        }
      }

      window.addEventListener('message', onMsg);
      window.postMessage({ type: 'CCA_NLM_BRIDGE_REQ', reqId, action, payload }, '*');
    });
  }

  async function ensureMainWorldBridge() {
    const ping = await callMainWorldBridge('ping', {}, 200);
    if (ping?.ok && ping?.pong) return true;

    if (!document.getElementById('cca-nlm-bridge-script')) {
      try {
        const s = document.createElement('script');
        s.id = 'cca-nlm-bridge-script';
        s.src = chrome.runtime.getURL('notebooklm-bridge.js');
        (document.head || document.documentElement).appendChild(s);
        await new Promise((r) => setTimeout(r, 200));
        const retry = await callMainWorldBridge('ping', {}, 300);
        if (retry?.ok && retry?.pong) return true;
      } catch (e) {
        console.warn('[CCA] Injeção dinâmica de notebooklm-bridge.js via script tag falhou:', e);
      }
    }
    return false;
  }

  async function uploadFilesToNotebookLM(filesData, mode = 'file', batchInfo = {}) {
    console.log(`[CCA] Iniciando uploadFilesToNotebookLM (${mode}) com`, filesData.length, 'arquivos...');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const bridgeAction = mode === 'text' ? 'upload_text_sources' : 'upload_files';

    // 1. Tenta executar via Main World Bridge (mais poderoso, contorna restrições de sandbox)
    const bridgeReady = await ensureMainWorldBridge();
    if (bridgeReady) {
      console.log('[CCA] Main World Bridge pronto. Enviando requisição:', bridgeAction);
      setStatus(`Enviando ${filesData.length} fontes pelo Main World Bridge…`);
      const payloadData = {
        files: filesData,
        batchCode: batchInfo.batchCode || extractBatchCode(batchInfo.path || state.nlmSourcesPath),
        folderName: batchInfo.folderName || '',
        path: batchInfo.path || state.nlmSourcesPath || '',
        count: filesData.length,
        immediate: Boolean(batchInfo.immediate)
      };
      const bridgeRes = await callMainWorldBridge(bridgeAction, payloadData);
      console.log('[CCA] Resposta do Main World Bridge:', bridgeRes);
      if (bridgeRes?.ok) {
        return {
          success: true,
          count: bridgeRes.count || filesData.length,
          method: bridgeRes.method || (mode === 'text' ? 'copied_text' : 'file_input'),
          fileNames: bridgeRes.fileNames || filesData.map((f) => f.name),
          waitingManualClick: Boolean(bridgeRes.waitingManualClick)
        };
      }
      if (bridgeRes?.error && !bridgeRes.error.includes('timeout')) {
        throw new Error(bridgeRes.error);
      }
    }

    // 2. Fallback de injeção direta pelo Content Script no Isolated World
    console.log('[CCA] Bridge indisponível ou em timeout. Executando fallback do Content Script...');
    const webFiles = filesData.map((f) => {
      let buf = f.buffer;
      if (Array.isArray(buf) || (buf && !(buf instanceof ArrayBuffer))) {
        buf = new Uint8Array(buf).buffer;
      }
      const mime = f.type || (f.name.endsWith('.md') ? 'text/markdown' : 'text/plain');
      return new File([buf], f.name, {
        type: mime,
        lastModified: f.lastModified || Date.now()
      });
    });

    // Localiza ou abre o modal
    let dialog = document.querySelector('[role="dialog"], mat-dialog-container, .cdk-overlay-pane, div[aria-modal="true"]');
    if (!dialog) {
      const addBtn = Array.from(document.querySelectorAll('button, [role="button"], a')).find((b) => {
        if (b.offsetParent === null && b.offsetWidth === 0) return false;
        const text = (b.textContent + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
        return (
          text.includes('adicionar fonte') ||
          text.includes('adicionar fontes') ||
          text.includes('add source') ||
          text.includes('add sources') ||
          text.includes('nova fonte') ||
          text.includes('new source')
        );
      }) || document.querySelector('button[aria-label*="fonte" i], button[aria-label*="source" i]');

      if (addBtn) {
        addBtn.click();
        for (let i = 0; i < 12; i++) {
          await sleep(100);
          dialog = document.querySelector('[role="dialog"], mat-dialog-container, .cdk-overlay-pane, div[aria-modal="true"]');
          if (dialog) break;
        }
      }
    }

    if (!dialog) {
      throw new Error('Não foi possível encontrar ou abrir o modal de fontes do NotebookLM.');
    }

    // Procura input[type="file"]
    let fileInput = dialog.querySelector('input[type="file"]') || document.querySelector('input[type="file"]');

    if (!fileInput) {
      // Clica especificamente no botão "Enviar arquivos" (e NÃO em divs de texto)
      const uploadBtn = Array.from(dialog.querySelectorAll('button, [role="button"], a.mat-button')).find((b) => {
        if (b.offsetParent === null && b.offsetWidth === 0) return false;
        const t = (b.textContent || '').trim().toLowerCase();
        const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
        if (t.includes('sites') || t.includes('drive') || t.includes('livros') || t.includes('copiado')) return false;
        return (
          t.includes('enviar') ||
          t.includes('upload') ||
          t.includes('selecionar') ||
          a.includes('enviar') ||
          a.includes('upload') ||
          a.includes('selecionar')
        );
      });

      if (uploadBtn) {
        uploadBtn.click();
        await sleep(300);
        fileInput = dialog.querySelector('input[type="file"]') || document.querySelector('input[type="file"]');
      }
    }

    // Se encontrou input, injeta
    if (fileInput) {
      const dt = new DataTransfer();
      for (const wf of webFiles) dt.items.add(wf);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      await sleep(1000);
      return { success: true, count: webFiles.length, method: 'file_input', fileNames: webFiles.map((f) => f.name) };
    }

    // Fallback: Drag & drop na dropzone tracejada
    const candidates = Array.from(dialog.querySelectorAll('*')).filter((el) => {
      const t = (el.textContent || '').toLowerCase();
      return t.includes('solte seus arquivos') || t.includes('drop your files');
    });

    let dropZone = null;
    for (const c of candidates) {
      let cur = c;
      while (cur && cur !== dialog && cur !== document.body) {
        const border = (window.getComputedStyle(cur).borderStyle || '').toLowerCase();
        const cls = (cur.className || '').toString().toLowerCase();
        if (border.includes('dashed') || border.includes('dotted') || cls.includes('dashed') || cls.includes('drop')) {
          dropZone = cur;
          break;
        }
        cur = cur.parentElement;
      }
      if (dropZone) break;
    }
    dropZone = dropZone || candidates[0]?.parentElement || dialog;

    const dt = new DataTransfer();
    for (const wf of webFiles) dt.items.add(wf);

    dropZone.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, composed: true, dataTransfer: dt }));
    dropZone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, composed: true, dataTransfer: dt }));
    dropZone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, dataTransfer: dt }));

    await sleep(1000);

    // Verifica se o diálogo fechou ou iniciou upload
    const stillOpen = dialog.isConnected && dialog.offsetParent !== null;
    const txt = (dialog.textContent || '').toLowerCase();
    const isUploading = txt.includes('upload') || txt.includes('enviando') || txt.includes('processando');

    if (!stillOpen || isUploading) {
      return { success: true, count: webFiles.length, method: 'drag_and_drop', fileNames: webFiles.map((f) => f.name) };
    }

    throw new Error('O modal do NotebookLM não iniciou o upload automaticamente. Recarregue a extensão em chrome://extensions e dê F5 na página.');
  }

  // ─── UI ──────────────────────────────────────────────────────────

  function setStatus(html) {
    if (statusEl) statusEl.innerHTML = html;
  }

  /** Sufixo de status: "restam N" ou, na última resposta, "última resposta". */
  function restHtml() {
    return state.finishing
      ? '<strong>última resposta</strong>'
      : `restam <strong>${state.remaining}</strong>`;
  }

  /** Encerra a execução após a IA terminar a resposta da última inserção. */
  function finishRun(reason) {
    state.armed = false;
    state.finishing = false;
    state.phase = 'idle';
    state.pendingSend = false;
    state.pendingSendSince = 0;
    state.retrySend = false;
    state.stopTextBaseline = null;
    disconnectArmedKeepalive();
    stopTimer();
    updateFab();
    setStatus(`Concluído. IA terminou a última resposta (${reason}).`);
    setFinishedTabVisual(`Concluído (${reason})`);
  }

  // ─── Temporizador ────────────────────────────────────────────────

  /** Zera e inicia a contagem (chamado no Iniciar). */
  function startTimer() {
    state.timerStart = Date.now();
    state.timerStop = 0;
    state.timerRunning = true;
    updateTimerLine();
  }

  /** Congela a contagem no valor atual (chamado ao concluir/parar). */
  function stopTimer() {
    if (!state.timerRunning) return;
    state.timerStop = Date.now();
    state.timerRunning = false;
    updateTimerLine();
  }

  /** ms → "mm:ss" ou "h:mm:ss". */
  function formatClock(ms) {
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  /**
   * Linha do temporizador: tempo total (ao vivo enquanto roda) e tempo médio
   * por string = tempo total ÷ total de ocorrências da string na página.
   */
  function updateTimerLine() {
    if (!rootEl) return;
    const el = rootEl.querySelector('#cca-timer');
    if (!el) return;
    if (!state.timerStart) {
      el.style.display = 'none';
      return;
    }

    const end = state.timerRunning ? Date.now() : state.timerStop;
    const elapsed = Math.max(0, end - state.timerStart);
    let html = `⏱ Tempo: <strong>${formatClock(elapsed)}</strong>`;
    html += state.timerRunning ? '' : ' · concluído';

    // Média por string. countMarker() força layout da página, então só
    // recalcula com o painel aberto (mesma regra da linha de contagem).
    if (state.panelOpen) {
      // "Total de strings na página": ocorrências do marcador quando em modo
      // contagem; senão, número de inserções já enviadas.
      const strings = markerActive() ? countMarker() : state.times - state.remaining;
      if (strings >= 1) {
        const avgSec = elapsed / strings / 1000;
        html += ` · média/string: <strong>${avgSec.toFixed(1)}s</strong>`;
      }
    }

    el.style.display = '';
    el.innerHTML = html;
  }

  /** Linha de contagem sempre visível no painel — segue ativa após concluir. */
  function updateCountLine() {
    if (!rootEl) return;
    const el = rootEl.querySelector('#cca-count');
    if (!el) return;
    if (!markerActive()) {
      el.style.display = 'none';
      return;
    }
    // Painel fechado: não recalcula (countMarker força layout da página).
    if (!state.panelOpen) return;
    const details = countMarkerDetails();
    let txt = details.items
      .map((item) => {
        const max = getMarkerMax(item.marker);
        return max >= 1 ? `${item.marker}: ${item.count}/${max}` : `${item.marker}: ${item.count}`;
      })
      .join(' · ');
    if (state.armed && state.markerBaseline !== null) {
      txt += ` · novas: ${Math.max(0, state.markerLast - state.markerBaseline)}`;
    }
    el.style.display = '';
    el.textContent = txt;
  }

  function updateFab() {
    if (!fabEl) return;
    fabEl.dataset.active = state.armed || state.deletingNotebooks ? '1' : '0';
    fabEl.title = state.deletingNotebooks
      ? 'Limpeza de notebooks em andamento'
      : state.armed
        ? state.finishing
          ? 'Ativo — aguardando última resposta'
          : `Ativo — restam ${state.remaining}`
        : 'Chat Continue Auto';
  }

  function persistUiFields() {
    if (!isSettingsLoaded) return;
    const textEl = rootEl?.querySelector('#cca-text');
    const timesEl = rootEl?.querySelector('#cca-times');
    const markerEl = rootEl?.querySelector('#cca-marker');
    const minEl = rootEl?.querySelector('#cca-min');
    const stopEl = rootEl?.querySelector('#cca-stop-text');
    const protectEl = rootEl?.querySelector('#cca-protect-titles');
    const sourcesPathEl = rootEl?.querySelector('#cca-sources-path');
    if (textEl) state.text = textEl.value;
    if (timesEl) state.times = Math.max(1, parseInt(timesEl.value, 10) || 1);
    if (markerEl) state.marker = markerEl.value;
    if (minEl) state.minNew = Math.max(1, parseInt(minEl.value, 10) || 1);
    if (stopEl) state.stopText = stopEl.value;
    if (protectEl) state.protectTitles = protectEl.value;
    if (sourcesPathEl) state.nlmSourcesPath = sourcesPathEl.value;

    if (rootEl) {
      const maxInputs = rootEl.querySelectorAll('.cca-marker-max-input');
      for (const input of maxInputs) {
        const key = input.dataset.markerKey;
        if (key) {
          state.markerMax[key] = Math.max(0, parseInt(input.value, 10) || 0);
        }
      }
    }

    const autoUploadEl = rootEl?.querySelector('#cca-auto-upload-files') || rootEl?.querySelector('#cca-auto-upload-files-section');
    if (autoUploadEl) state.autoUploadFiles = autoUploadEl.checked;

    try {
      chrome.storage.local.set({
        [STORAGE_KEY]: {
          savedTextsVersion: CURRENT_SAVED_TEXTS_VERSION,
          text: state.text,
          savedTexts: state.savedTexts,
          times: state.times,
          marker: state.marker,
          minNew: state.minNew,
          markerMax: state.markerMax,
          stopText: state.stopText,
          protectTitles: state.protectTitles,
          nlmSectionOpen: state.nlmSectionOpen,
          nlmSourcesSectionOpen: state.nlmSourcesSectionOpen,
          nlmSourcesPath: state.nlmSourcesPath,
          configSectionOpen: state.configSectionOpen,
          visible: state.visible,
          theme: state.theme,
          invertPage: state.invertPage,
          invertPanel: state.invertPanel,
          autoUploadFiles: state.autoUploadFiles,
        },
      });
    } catch {
      // storage indisponível
    }
    syncNlmDataset();
  }

  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    if (rootEl) {
      rootEl.dataset.theme = state.theme;
    }
    const darkBtn = rootEl?.querySelector('#cca-theme-dark');
    const lightBtn = rootEl?.querySelector('#cca-theme-light');
    if (darkBtn && lightBtn) {
      darkBtn.classList.toggle('active', state.theme === 'dark');
      lightBtn.classList.toggle('active', state.theme === 'light');
    }
  }

  function setTheme(theme) {
    applyTheme(theme);
    persistUiFields();
  }

  function applyInversion() {
    if (state.invertPage) {
      document.documentElement.dataset.ccaInvert = '1';
    } else {
      delete document.documentElement.dataset.ccaInvert;
    }
    if (rootEl) {
      rootEl.dataset.invert = state.invertPanel ? '1' : '0';
      const panelBtn = rootEl.querySelector('#cca-invert-panel');
      const pageBtn = rootEl.querySelector('#cca-invert-page');
      if (panelBtn) {
        panelBtn.classList.toggle('active', !!state.invertPanel);
        panelBtn.textContent = state.invertPanel ? '✓ Extensão Invertida' : '🌓 Inverter Extensão';
      }
      if (pageBtn) {
        pageBtn.classList.toggle('active', !!state.invertPage);
        pageBtn.textContent = state.invertPage ? '✓ Página Invertida' : '🌐 Inverter Página';
      }
    }
  }

  function toggleInvertPage() {
    state.invertPage = !state.invertPage;
    applyInversion();
    persistUiFields();
  }

  function toggleInvertPanel() {
    state.invertPanel = !state.invertPanel;
    applyInversion();
    persistUiFields();
  }

  function isSavedText(text) {
    if (!text) return false;
    return state.savedTexts.some((item) => {
      const itemText = typeof item === 'string' ? item : item.text;
      return itemText === text;
    });
  }

  function updateSaveTextButton() {
    const textEl = rootEl?.querySelector('#cca-text');
    const saveBtn = rootEl?.querySelector('#cca-save-text');
    const tagWrap = rootEl?.querySelector('#cca-save-tag-wrap');
    const tagInput = rootEl?.querySelector('#cca-save-tag');
    if (!textEl || !saveBtn) return;
    const text = textEl.value.trim();
    const alreadySaved = isSavedText(text);

    if (alreadySaved || !text) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Já salvo';
      saveBtn.title = !text
        ? 'Digite um texto antes de salvar.'
        : 'Este texto já está salvo.';
      if (tagWrap) tagWrap.style.display = 'none';
    } else {
      saveBtn.textContent = 'Salvar texto atual';
      if (tagWrap) tagWrap.style.display = 'block';

      const tag = tagInput ? tagInput.value.trim() : '';
      const hasTag = tag.length > 0;
      saveBtn.disabled = !hasTag;
      saveBtn.title = !hasTag
        ? 'Preencha o campo de tag para salvar.'
        : 'Adicionar o texto atual à lista de textos salvos.';
    }
  }

  let editingSavedTextIndex = null;

  function renderSavedTexts() {
    const listEl = rootEl?.querySelector('#cca-saved-text-list');
    if (!listEl) return;
    listEl.replaceChildren();

    state.savedTexts = sortSavedTexts(state.savedTexts);

    if (state.savedTexts.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'cca-saved-empty';
      empty.textContent = 'Nenhum texto salvo.';
      listEl.appendChild(empty);
      updateSaveTextButton();
      return;
    }

    state.savedTexts.forEach((item, index) => {
      const text = typeof item === 'string' ? item : item.text;
      const tag = (typeof item === 'object' && item?.tag ? item.tag : '').trim() || 'Geral';
      const keywords = (typeof item === 'object' && item?.keywords ? item.keywords : '').trim();

      const row = document.createElement('div');
      row.className = 'cca-saved-row';
      row.dataset.savedRowIndex = String(index);
      row.setAttribute('role', 'listitem');

      if (editingSavedTextIndex === index) {
        row.classList.add('cca-saved-row-editing');

        const editForm = document.createElement('div');
        editForm.className = 'cca-saved-edit-form';

        const tagField = document.createElement('div');
        tagField.className = 'cca-saved-edit-field';
        const tagLabel = document.createElement('label');
        tagLabel.className = 'cca-saved-edit-label';
        tagLabel.textContent = 'Tag:';
        const tagInput = document.createElement('input');
        tagInput.type = 'text';
        tagInput.className = 'cca-saved-edit-tag';
        tagInput.value = tag;
        tagInput.placeholder = 'Nome da tag (obrigatório)';
        tagInput.spellcheck = false;
        tagInput.autocomplete = 'off';
        tagField.append(tagLabel, tagInput);

        const kwField = document.createElement('div');
        kwField.className = 'cca-saved-edit-field';
        const kwLabel = document.createElement('label');
        kwLabel.className = 'cca-saved-edit-label';
        kwLabel.textContent = 'Palavras nos arquivos:';
        const kwInput = document.createElement('input');
        kwInput.type = 'text';
        kwInput.className = 'cca-saved-edit-keywords';
        kwInput.value = keywords;
        kwInput.placeholder = 'Ex: QIA- INGLÊS, resumo (espaço = e, vírgula = ou)';
        kwInput.title = 'Termos separados por espaço são verificados em conjunto (E). Separe alternativas por vírgula (OU).';
        kwInput.spellcheck = false;
        kwInput.autocomplete = 'off';
        kwField.append(kwLabel, kwInput);

        const textField = document.createElement('div');
        textField.className = 'cca-saved-edit-field';
        const textLabel = document.createElement('label');
        textLabel.className = 'cca-saved-edit-label';
        textLabel.textContent = 'Texto:';
        const textTextarea = document.createElement('textarea');
        textTextarea.className = 'cca-saved-edit-text';
        textTextarea.rows = 3;
        textTextarea.value = text;
        textTextarea.placeholder = 'Texto salvo (obrigatório)';
        textTextarea.spellcheck = false;
        textField.append(textLabel, textTextarea);

        const actions = document.createElement('div');
        actions.className = 'cca-saved-edit-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'cca-saved-edit-btn cca-saved-edit-cancel';
        cancelBtn.dataset.cancelEditSavedTextIndex = String(index);
        cancelBtn.textContent = 'Cancelar';

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'cca-saved-edit-btn cca-saved-edit-save';
        saveBtn.dataset.saveEditSavedTextIndex = String(index);
        saveBtn.textContent = 'Salvar';

        actions.append(cancelBtn, saveBtn);
        editForm.append(tagField, kwField, textField, actions);
        row.appendChild(editForm);
        listEl.appendChild(row);

        setTimeout(() => tagInput.focus(), 0);
        return;
      }

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'cca-saved-select';
      selectBtn.dataset.savedTextIndex = String(index);
      selectBtn.title = `Usar este texto [${tag}]`;

      const rowHeader = document.createElement('div');
      rowHeader.className = 'cca-saved-row-header';

      const tagBadge = document.createElement('span');
      tagBadge.className = 'cca-saved-tag-badge';
      const isGeral = tag.toLowerCase() === 'geral';
      if (isGeral) {
        tagBadge.classList.add('cca-saved-tag-badge-geral');
        tagBadge.title = 'Tag Geral (Principal / Padrão)';
        tagBadge.textContent = '★ Geral';
      } else {
        tagBadge.textContent = tag;
      }
      rowHeader.appendChild(tagBadge);

      if (keywords) {
        const kwBadge = document.createElement('span');
        kwBadge.className = 'cca-saved-keywords-badge';
        kwBadge.title = `Palavras buscadas nos títulos dos arquivos: ${keywords}`;
        kwBadge.textContent = `📁 ${keywords}`;
        rowHeader.appendChild(kwBadge);
      }

      const textBody = document.createElement('span');
      textBody.className = 'cca-saved-text-body';
      textBody.textContent = text;

      selectBtn.append(rowHeader, textBody);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'cca-saved-edit';
      editBtn.dataset.editSavedTextIndex = String(index);
      editBtn.setAttribute('aria-label', `Editar texto salvo ${index + 1}`);
      editBtn.title = 'Editar texto, tag e palavras';
      editBtn.innerHTML =
        '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M11.013 1.427a1.75 1.75 0 0 1 2.474 0l1.086 1.086a1.75 1.75 0 0 1 0 2.474l-8.61 8.61c-.21.21-.47.364-.756.445l-3.251.93a.75.75 0 0 1-.927-.928l.929-3.25c.081-.286.235-.547.445-.758l8.61-8.61Zm1.414 1.06a.25.25 0 0 0-.354 0L10.811 3.75l1.439 1.44 1.263-1.263a.25.25 0 0 0 0-.354l-1.086-1.086ZM11.189 6.25 9.75 4.81l-6.286 6.287a.253.253 0 0 0-.064.108l-.558 1.953 1.953-.558a.253.253 0 0 0 .108-.064l6.286-6.286Z"/></svg>';

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'cca-saved-delete';
      deleteBtn.dataset.deleteSavedTextIndex = String(index);
      deleteBtn.setAttribute('aria-label', `Excluir texto salvo ${index + 1}`);
      deleteBtn.title = 'Excluir este texto salvo';
      deleteBtn.textContent = '×';

      row.append(selectBtn, editBtn, deleteBtn);
      listEl.appendChild(row);
    });
    updateSaveTextButton();
  }

  function setSavedTextsOpen(open) {
    const dropdown = rootEl?.querySelector('#cca-saved-dropdown');
    const textEl = rootEl?.querySelector('#cca-text');
    if (!dropdown || !textEl) return;
    if (!open) editingSavedTextIndex = null;
    if (open) renderSavedTexts();
    dropdown.dataset.open = open ? '1' : '0';
    textEl.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function saveCurrentText() {
    const textEl = rootEl?.querySelector('#cca-text');
    const tagInput = rootEl?.querySelector('#cca-save-tag');
    const kwInput = rootEl?.querySelector('#cca-save-keywords');
    if (!textEl) return;
    const text = textEl.value.trim();
    if (!text || isSavedText(text)) {
      updateSaveTextButton();
      return;
    }

    const tag = tagInput ? tagInput.value.trim() : '';
    if (!tag) {
      if (tagInput) tagInput.focus();
      updateSaveTextButton();
      return;
    }

    const keywords = kwInput ? kwInput.value.trim() : '';

    textEl.value = text;
    state.text = text;
    state.savedTexts.push({ text, tag, keywords });
    state.savedTexts = sortSavedTexts(state.savedTexts);
    if (tagInput) tagInput.value = '';
    if (kwInput) kwInput.value = '';
    persistUiFields();
    renderSavedTexts();
  }

  function selectSavedText(index) {
    const item = state.savedTexts[index];
    const text = typeof item === 'string' ? item : item?.text;
    const textEl = rootEl?.querySelector('#cca-text');
    if (typeof text !== 'string' || !textEl) return;
    textEl.value = text;
    state.text = text;
    persistUiFields();
    updateSaveTextButton();
    textEl.focus();
    textEl.setSelectionRange(text.length, text.length);
    setSavedTextsOpen(false);
  }

  function deleteSavedText(index) {
    if (!Number.isInteger(index) || index < 0 || index >= state.savedTexts.length) return;
    state.savedTexts.splice(index, 1);
    if (editingSavedTextIndex === index) {
      editingSavedTextIndex = null;
    } else if (editingSavedTextIndex !== null && editingSavedTextIndex > index) {
      editingSavedTextIndex -= 1;
    }
    persistUiFields();
    renderSavedTexts();
  }

  function startEditSavedText(index) {
    if (!Number.isInteger(index) || index < 0 || index >= state.savedTexts.length) return;
    editingSavedTextIndex = index;
    renderSavedTexts();
  }

  function cancelEditSavedText() {
    editingSavedTextIndex = null;
    renderSavedTexts();
  }

  function saveEditedSavedText(index) {
    if (!Number.isInteger(index) || index < 0 || index >= state.savedTexts.length) return;
    const listEl = rootEl?.querySelector('#cca-saved-text-list');
    if (!listEl) return;

    const row = listEl.querySelector(`[data-saved-row-index="${index}"]`);
    if (!row) return;

    const tagInput = row.querySelector('.cca-saved-edit-tag');
    const kwInput = row.querySelector('.cca-saved-edit-keywords');
    const textInput = row.querySelector('.cca-saved-edit-text');
    if (!tagInput || !textInput) return;

    const newTag = tagInput.value.trim();
    const newKeywords = kwInput ? kwInput.value.trim() : '';
    const newText = textInput.value.trim();

    if (!newTag) {
      tagInput.focus();
      tagInput.style.borderColor = '#f85149';
      return;
    }
    if (!newText) {
      textInput.focus();
      textInput.style.borderColor = '#f85149';
      return;
    }

    const duplicateIndex = state.savedTexts.findIndex(
      (item, i) => i !== index && (typeof item === 'string' ? item : item.text) === newText
    );
    if (duplicateIndex !== -1) {
      alert('Já existe outro texto salvo idêntico a este.');
      textInput.focus();
      return;
    }

    const oldItem = state.savedTexts[index];
    const oldText = typeof oldItem === 'string' ? oldItem : oldItem.text;

    state.savedTexts[index] = { text: newText, tag: newTag, keywords: newKeywords };
    state.savedTexts = sortSavedTexts(state.savedTexts);
    editingSavedTextIndex = null;

    if (state.text === oldText) {
      state.text = newText;
      const textEl = rootEl?.querySelector('#cca-text');
      if (textEl) textEl.value = newText;
    }

    persistUiFields();
    renderSavedTexts();
    updateSaveTextButton();
  }

  function renderMarkerMaxInputs() {
    const listEl = rootEl?.querySelector('#cca-marker-max-list');
    if (!listEl) return;
    const markerEl = rootEl?.querySelector('#cca-marker');
    const markers = parseMarkerStrings(markerEl ? markerEl.value : state.marker);

    listEl.replaceChildren();

    if (markers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cca-marker-max-empty';
      empty.textContent = 'Nenhuma string informada acima.';
      listEl.appendChild(empty);
      return;
    }

    for (const marker of markers) {
      const key = markerKey(marker);
      const row = document.createElement('div');
      row.className = 'cca-marker-max-row';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'cca-marker-max-name';
      nameSpan.title = marker;
      nameSpan.textContent = marker;

      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = '9999';
      input.step = '1';
      input.className = 'cca-marker-max-input';
      input.dataset.markerKey = key;
      input.value = String(getMarkerMax(marker));
      input.title = `Limite máximo para "${marker}" (0 = sem limite)`;

      const handleMaxChange = () => {
        state.markerMax[key] = Math.max(0, parseInt(input.value, 10) || 0);
        persistUiFields();
        updateCountLine();
      };
      input.addEventListener('input', handleMaxChange);
      input.addEventListener('change', handleMaxChange);

      row.append(nameSpan, input);
      listEl.appendChild(row);
    }
  }

  function setNlmSectionOpen(open) {
    state.nlmSectionOpen = !!open;
    const section = rootEl?.querySelector('#cca-nlm-section');
    if (section) section.dataset.open = state.nlmSectionOpen ? '1' : '0';
    const toggle = rootEl?.querySelector('#cca-nlm-toggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', state.nlmSectionOpen ? 'true' : 'false');
    }
    persistUiFields();
  }

  function toggleNlmSection() {
    setNlmSectionOpen(!state.nlmSectionOpen);
  }

  function setNlmSourcesSectionOpen(open) {
    state.nlmSourcesSectionOpen = !!open;
    const section = rootEl?.querySelector('#cca-nlm-sources-section');
    if (section) section.dataset.open = state.nlmSourcesSectionOpen ? '1' : '0';
    const toggle = rootEl?.querySelector('#cca-nlm-sources-toggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', state.nlmSourcesSectionOpen ? 'true' : 'false');
    }
    persistUiFields();
  }

  function toggleNlmSourcesSection() {
    setNlmSourcesSectionOpen(!state.nlmSourcesSectionOpen);
  }

  function setConfigSectionOpen(open) {
    state.configSectionOpen = !!open;
    const section = rootEl?.querySelector('#cca-config-section');
    if (section) section.dataset.open = state.configSectionOpen ? '1' : '0';
    const toggle = rootEl?.querySelector('#cca-config-toggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', state.configSectionOpen ? 'true' : 'false');
    }
    persistUiFields();
  }

  function toggleConfigSection() {
    setConfigSectionOpen(!state.configSectionOpen);
  }

  async function copyEntirePage() {
    const copyBtn = rootEl?.querySelector('#cca-copy-page');
    try {
      const selection = window.getSelection();
      if (!selection) return;

      selection.removeAllRanges();
      const range = document.createRange();

      const body = document.body;
      if (!body) return;

      // Se rootEl for filho do body, configura o range para excluir rootEl
      if (rootEl && rootEl.parentNode === body) {
        const rootIdx = Array.prototype.indexOf.call(body.childNodes, rootEl);
        if (rootIdx === body.childNodes.length - 1 && rootIdx > 0) {
          range.setStart(body, 0);
          range.setEnd(body, rootIdx);
        } else if (rootIdx === 0 && body.childNodes.length > 1) {
          range.setStart(body, 1);
          range.setEnd(body, body.childNodes.length);
        } else {
          range.selectNodeContents(body);
        }
      } else {
        range.selectNodeContents(body);
      }

      selection.addRange(range);

      let copied = false;
      try {
        copied = document.execCommand('copy');
      } catch {
        // execCommand pode falhar em alguns contextos
      }

      if (!copied && navigator.clipboard?.writeText) {
        try {
          const selectedText = selection.toString();
          if (selectedText) {
            await navigator.clipboard.writeText(selectedText);
            copied = true;
          }
        } catch (err) {
          dlog('copyEntirePage: erro no clipboard.writeText', err);
        }
      }

      if (copyBtn) {
        copyBtn.classList.add('cca-copied');
        copyBtn.innerHTML = '<span class="cca-copy-icon">✓</span> Página copiada!';
        setTimeout(() => {
          if (copyBtn) {
            copyBtn.classList.remove('cca-copied');
            copyBtn.innerHTML = '<span class="cca-copy-icon">📋</span> Copiar Página';
          }
        }, 2000);
      }

      setStatus('Página inteira selecionada e copiada para a área de transferência!');
    } catch (err) {
      dlog('copyEntirePage falhou:', err);
      setStatus('Falha ao selecionar ou copiar a página.');
    }
  }

  async function sendFirstNow(total) {
    state.pendingSend = true;
    state.pendingSendSince = Date.now();
    state.retrySend = false;
    state.lastSendAttemptAt = Date.now();
    setStatus(`Chat parado — enviando agora… (restam <strong>${total}</strong>)`);
    try {
      const sendResult = await sendMessage(state.text);
      if (sendResult) {
        state.remaining -= 1;
        if (state.remaining <= 0) {
          state.finishing = true;
          armWatchAfterSend(sendResult);
          setStatus('Última inserção enviada. Aguardando a IA terminar a resposta…');
        } else {
          armWatchAfterSend(sendResult);
          setStatus(`Enviado. Aguardando a IA terminar… (${restHtml()})`);
        }
      } else {
        dlog('sendFirstNow: falhou — reagendando', { hidden: pageLikelyBackgrounded() });
        state.retrySend = true;
        state.phase = 'watch';
        state.sawStreaming = true;
        state.lastSendAt = Date.now() - 5000;
        resetMarkerCounters();
        setStatus(
          pageLikelyBackgrounded()
            ? `Falha ao enviar (navegador em segundo plano). Continuando a tentar… (restam <strong>${total}</strong>)`
            : `IA ainda gerando ou envio bloqueado. Continuando a tentar… (restam <strong>${total}</strong>)`
        );
      }
    } catch (err) {
      dlog('sendFirstNow erro', err);
      state.retrySend = true;
      state.phase = 'watch';
      state.sawStreaming = true;
    } finally {
      state.pendingSend = false;
      state.pendingSendSince = 0;
      updateFab();
    }
  }

  function start() {
    setRunningTabVisual();
    if (state.deletingNotebooks) {
      setStatus('Pare a limpeza de notebooks antes de iniciar.');
      return;
    }
    persistUiFields();
    const timesEl = rootEl.querySelector('#cca-times');
    const n = Math.max(1, parseInt(timesEl.value, 10) || 1);
    state.times = n;
    state.remaining = n;
    state.armed = true;
    state.finishing = false;
    state.pendingSend = false;
    state.retrySend = false;
    state.stableTicks = 0;
    state.replyStableSince = 0;
    state.sawStreaming = false;
    state.sawHardStreaming = false;
    state.lastSendAttemptAt = 0;
    lastAlertedReplyKey = '';
    state.stopTextBaseline = stopTextActive() ? countStopText() : null;
    connectArmedKeepalive();
    startTimer();
    updateFab();

    // O detector de término continua automático; a lista, quando preenchida,
    // valida o conteúdo da resposta somente depois que esse término é detectado.
    state.phase = 'watch';
    state.lastSendAt = Date.now() - 5000;
    const reply = getLastReplySnapshot();
    state.lastReplySig = reply.signature;
    state.lastReplyEl = reply.element;
    state.lastReplyCount = reply.count;
    state.lastReplySource = reply.source;
    resetMarkerCounters(markerActive() ? countMarkerDetails() : null);

    const hardGenerating = hasHardStreamingSignal();
    if (hardGenerating || isGenerating()) {
      state.phase = 'streaming';
      state.sawStreaming = true;
      state.sawHardStreaming = hardGenerating;
      setStatus(`Ativo. Aguardando a IA terminar… (restam <strong>${n}</strong>)`);
    } else {
      // Chat parado: inserir texto + Enter imediatamente.
      state.phase = 'idle';
      void sendFirstNow(n);
    }
  }

  function stop() {
    clearTabVisuals();
    state.armed = false;
    state.finishing = false;
    state.remaining = 0;
    state.pendingSend = false;
    state.pendingSendSince = 0;
    state.retrySend = false;
    state.phase = 'idle';
    state.sawStreaming = false;
    state.sawHardStreaming = false;
    lastAlertedReplyKey = '';
    state.stopTextBaseline = null;
    disconnectArmedKeepalive();
    stopTimer();
    setStatus('Parado.');
    updateFab();
  }

  function setUiVisible(visible) {
    state.visible = !!visible;
    if (rootEl) {
      rootEl.dataset.hidden = state.visible ? '0' : '1';
    }
    if (!state.visible) {
      setPanelOpen(false);
    }
    persistUiFields();
  }

  function toggleUiVisible() {
    setUiVisible(!state.visible);
  }

  function setPanelOpen(open) {
    if (!rootEl) buildUi();
    state.panelOpen = !!open;
    const panel = rootEl.querySelector('#cca-panel');
    if (panel) panel.dataset.open = state.panelOpen ? '1' : '0';
    if (!state.panelOpen) setSavedTextsOpen(false);
  }

  function togglePanel() {
    setPanelOpen(!state.panelOpen);
  }

  function openPanel() {
    if (!state.visible) setUiVisible(true);
    setPanelOpen(true);
  }

  function buildUi() {
    const existing = document.getElementById('cca-root');
    if (existing) {
      rootEl = existing;
      statusEl = rootEl.querySelector('#cca-status');
      fabEl = rootEl.querySelector('#cca-fab');
      rootEl.dataset.hidden = state.visible ? '0' : '1';
      rootEl.dataset.theme = state.theme || 'dark';
      rootEl.dataset.invert = state.invertPanel ? '1' : '0';
      applyTheme(state.theme);
      applyInversion();
      return;
    }

    rootEl = document.createElement('div');
    rootEl.id = 'cca-root';
    rootEl.dataset.hidden = state.visible ? '0' : '1';
    rootEl.dataset.theme = state.theme || 'dark';
    rootEl.dataset.invert = state.invertPanel ? '1' : '0';
    rootEl.innerHTML = `
      <div id="cca-panel" data-open="${state.panelOpen ? '1' : '0'}">
        <div class="cca-header-row">
          <h2>Chat Continue Auto <small style="font-weight:normal;opacity:.6">v${extVersion}</small></h2>
          <button type="button" id="cca-settings-btn" class="cca-settings-icon-btn" title="Configurações (tema e ajuda)">⚙️</button>
        </div>

        <div id="cca-settings-menu" class="cca-settings-menu" style="display:none;">
          <div class="cca-settings-menu-header">
            <strong>Configurações</strong>
            <button type="button" id="cca-close-settings" class="cca-btn-mini" style="padding:1px 5px;">✕</button>
          </div>
          
          <div class="cca-settings-row">
            <span class="cca-settings-label">Tema da extensão:</span>
            <div class="cca-theme-toggle-wrap">
              <button type="button" id="cca-theme-dark" class="cca-theme-btn ${state.theme === 'dark' ? 'active' : ''}" title="Tema Escuro">🌙 Escuro</button>
              <button type="button" id="cca-theme-light" class="cca-theme-btn ${state.theme === 'light' ? 'active' : ''}" title="Tema Claro">☀️ Claro</button>
            </div>
          </div>

          <div class="cca-settings-row" style="margin-top:8px;">
            <span class="cca-settings-label">Inversão de cores:</span>
            <div class="cca-theme-toggle-wrap">
              <button type="button" id="cca-invert-panel" class="cca-theme-btn ${state.invertPanel ? 'active' : ''}" title="Inverter todas as cores dos botões, ícones e elementos da extensão">
                ${state.invertPanel ? '✓ Extensão Invertida' : '🌓 Inverter Extensão'}
              </button>
              <button type="button" id="cca-invert-page" class="cca-theme-btn ${state.invertPage ? 'active' : ''}" title="Inverter cores da página do navegador (NotebookLM/chats)">
                ${state.invertPage ? '✓ Página Invertida' : '🌐 Inverter Página'}
              </button>
            </div>
          </div>

          <div class="cca-settings-row" style="margin-top:10px; padding-top:8px; border-top:1px solid rgba(255,255,255,0.08);">
            <label class="cca-settings-checkbox-label" style="display:flex; align-items:center; gap:8px; cursor:pointer; font-size:12px; user-select:none;" title="Quando ativado, envia automaticamente os arquivos da pasta detectada ao abrir o modal do NotebookLM">
              <input type="checkbox" id="cca-auto-upload-files" ${state.autoUploadFiles ? 'checked' : ''} style="cursor:pointer; width:15px; height:15px; margin:0;" />
              <span>Envio automático de arquivos</span>
            </label>
          </div>

          <div class="cca-settings-row" style="margin-top:8px;">
            <button type="button" id="cca-linux-help-btn" class="cca-btn-secondary" style="width:100%; justify-content:center; display:flex; gap:6px; align-items:center;">
              <span>🐧</span> Ajuda Linux (Flatpak, Brave, Flatseal)
            </button>
          </div>

          <div id="cca-linux-help-box" class="cca-linux-help-box" style="display:none; margin-top:8px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <strong style="color:#60a5fa; font-size:11px;">🐧 Ajuda Linux (Flatpak, Flatseal, Brave)</strong>
              <button type="button" id="cca-close-linux-help" class="cca-btn-mini" style="padding:1px 5px;">✕</button>
            </div>

            <div style="font-size:10px; color:#fbbf24; font-weight:600; margin-top:4px;">1. SE A API ESTIVER DESATIVADA NO BRAVE:</div>
            <div style="font-size:10px; color:#8b949e; margin:2px 0;">Cole no Brave, marque Enabled e reinicie:</div>
            <div class="cca-cmd-row">
              <code>brave://flags/#file-system-access-api</code>
              <button type="button" class="cca-btn-copy" data-cca-copy="brave://flags/#file-system-access-api">Copiar</button>
            </div>

            <div style="font-size:10px; color:#fbbf24; font-weight:600; margin-top:6px;">2. LINUX FLATPAK (BAZZITE, FEDORA, ETC.):</div>
            <div style="font-size:10px; color:#8b949e; margin:2px 0;">Libere acesso às pastas locais no terminal:</div>
            <div class="cca-cmd-row">
              <code>flatpak override --user --filesystem=home com.google.Chrome</code>
              <button type="button" class="cca-btn-copy" data-cca-copy="flatpak override --user --filesystem=home com.google.Chrome">Chrome</button>
            </div>
            <div class="cca-cmd-row">
              <code>flatpak override --user --filesystem=home com.brave.Browser</code>
              <button type="button" class="cca-btn-copy" data-cca-copy="flatpak override --user --filesystem=home com.brave.Browser">Brave</button>
            </div>
            <div class="cca-cmd-row">
              <code>flatpak override --user --filesystem=home org.chromium.Chromium</code>
              <button type="button" class="cca-btn-copy" data-cca-copy="flatpak override --user --filesystem=home org.chromium.Chromium">Chromium</button>
            </div>

            <div style="font-size:10px; color:#fbbf24; font-weight:600; margin-top:6px;">3. MODO GRÁFICO (FLATSEAL):</div>
            <div style="font-size:10px; color:#8b949e; margin:2px 0;">
              Abra o Flatseal → selecione o navegador → em <b>Filesystem</b>, marque <b>All user files</b>.
            </div>
          </div>
        </div>

        <label for="cca-text" title="Texto que será digitado e enviado automaticamente no chat a cada repetição após a IA concluir a resposta.">Texto a inserir após a IA terminar <span class="cca-info" title="Texto que será digitado e enviado automaticamente no chat a cada repetição após a IA concluir a resposta.">ⓘ</span></label>
        <div id="cca-text-picker">
          <textarea id="cca-text" spellcheck="false"
            aria-haspopup="dialog" aria-expanded="false" aria-controls="cca-saved-dropdown"
            title="Clique para escolher um texto salvo ou digite um novo."></textarea>
          <div id="cca-saved-dropdown" data-open="0" role="dialog" aria-label="Textos salvos">
            <div class="cca-saved-header">
              <div class="cca-saved-header-row">
                <strong>Textos salvos</strong>
                <button type="button" id="cca-save-text">Salvar texto atual</button>
              </div>
              <div id="cca-save-tag-wrap" class="cca-save-tag-wrap" style="display:none;">
                <input type="text" id="cca-save-tag" placeholder="Nome da tag (obrigatório)" spellcheck="false" autocomplete="off" />
                <input type="text" id="cca-save-keywords" placeholder="Palavras nos títulos dos arquivos (ex: QIA- INGLÊS, resumo)" spellcheck="false" autocomplete="off" title="Termos separados por espaço são verificados em conjunto (E). Separe alternativas por vírgula (OU)." />
              </div>
            </div>
            <div id="cca-saved-text-list" role="list"></div>
          </div>
        </div>
        <div id="cca-config-section" data-open="0">
          <button type="button" id="cca-config-toggle" class="cca-collapse-toggle" aria-expanded="false" aria-controls="cca-config-body" title="Mostrar ou ocultar preferências">
            <span class="cca-collapse-chevron" aria-hidden="true">▸</span>
            <span>Preferências</span>
          </button>
          <div id="cca-config-body" class="cca-collapse-body" role="region" aria-labelledby="cca-config-toggle">
            <label for="cca-marker" title="Alternativas aceitas na resposta, separadas por ponto e vírgula. Basta a resposta conter qualquer uma delas. Deixe vazio para não exigir string.">Strings aceitas na resposta (separe com ;) <span class="cca-info" title="Alternativas aceitas na resposta, separadas por ponto e vírgula. Basta a resposta conter qualquer uma delas. Deixe vazio para não exigir string.">ⓘ</span></label>
            <input id="cca-marker" type="text" spellcheck="false"
              placeholder="=ff=; Assunto:; outra string"
              title="Exemplo: =ff=; Assunto:. A comparação ignora maiúsculas/minúsculas." />
            <div id="cca-marker-max-container">
              <label title="Limite máximo de ocorrências na página para cada string (0 = sem limite). Ao atingir o limite de qualquer uma delas, a execução é interrompida.">Máx. total das strings na página (0 = sem limite) <span class="cca-info" title="Limite máximo de ocorrências na página para cada string (0 = sem limite). Ao atingir o limite de qualquer uma delas, a execução é interrompida.">ⓘ</span></label>
              <div id="cca-marker-max-list" class="cca-marker-max-list"></div>
            </div>
            <div id="cca-row">
              <div>
                <label for="cca-times" title="Quantidade total de vezes que a mensagem será inserida e enviada no chat (padrão: 100).">Quantas vezes <span class="cca-info" title="Quantidade total de vezes que a mensagem será inserida e enviada no chat (padrão: 100).">ⓘ</span></label>
                <input id="cca-times" type="number" min="1" max="9999" step="1" title="Quantidade total de vezes que a mensagem será inserida e enviada no chat (padrão: 100)." />
              </div>
              <div>
                <label for="cca-min" title="Quantidade mínima de ocorrências de pelo menos uma das strings aceitas na última resposta.">Mín. ocorrências aceitas <span class="cca-info" title="Quantidade mínima de ocorrências de pelo menos uma das strings aceitas na última resposta.">ⓘ</span></label>
                <input id="cca-min" type="number" min="1" max="999" step="1" title="Quantidade mínima de ocorrências de pelo menos uma das strings aceitas na última resposta." />
              </div>
            </div>
            <label for="cca-stop-text" title="Texto de parada verificado após a IA terminar a resposta. Se presente, encerra o ciclo de envios.">Texto de parada (verificado após a resposta terminar) <span class="cca-info" title="Texto de parada verificado após a IA terminar a resposta. Se presente, encerra o ciclo de envios.">ⓘ</span></label>
            <input id="cca-stop-text" type="text" spellcheck="false"
              placeholder="ex.: COMANDO FINALIZADO"
              title="Texto de parada verificado após a IA terminar a resposta. Se presente, encerra o ciclo de envios." />
          </div>
        </div>
        <div id="cca-nlm-sources-section" style="display:none" data-open="1">
          <hr class="cca-sep" />
          <button type="button" id="cca-nlm-sources-toggle" class="cca-collapse-toggle" aria-expanded="true" aria-controls="cca-nlm-sources-body" title="Adicionar fontes locais ao NotebookLM">
            <span class="cca-collapse-chevron" aria-hidden="true">▸</span>
            <span>NotebookLM — adicionar fontes</span>
          </button>
          <div id="cca-nlm-sources-body" class="cca-collapse-body" role="region" aria-labelledby="cca-nlm-sources-toggle">
            <div class="cca-folder-status-row">
              <span id="cca-folder-status-text">Pasta raiz: <strong id="cca-folder-name">Verificando...</strong></span>
              <button type="button" id="cca-connect-folder-btn" class="cca-btn-mini" title="Conectar pasta raiz dos concursos via seletor">Conectar pasta</button>
            </div>

            <label for="cca-sources-path" title="Caminho completo ou relativo da pasta contendo as fontes (ex: C:\...\mapas\MAP-T8MW4U ou mapas/MAP-T8MW4U)">
              Caminho da pasta com as fontes:
            </label>
            <div class="cca-path-input-group">
              <input id="cca-sources-path" type="text" spellcheck="false"
                placeholder="ex.: mapas/MAP-T8MW4U ou C:\...\MAP-T8MW4U"
                title="Cole ou digite o caminho da pasta onde estão os arquivos de fontes" />
              <button type="button" id="cca-add-sources-manual" class="cca-btn-path-addon" title="Enviar arquivos da pasta digitada ao lado">
                ⬆️
              </button>
            </div>

            <div id="cca-panel-batch-row" style="margin-top:6px; display:flex; align-items:center; justify-content:space-between; gap:6px; font-size:11px; background:rgba(34,197,94,0.08); border:1px solid rgba(34,197,94,0.3); border-radius:6px; padding:4px 8px;">
              <span>📦 Lote: <strong id="cca-panel-batch-code" style="color:#7ee787;">${escapeHtml(extractBatchCode(state.nlmSourcesPath) || 'Nenhum')}</strong></span>
              <button type="button" id="cca-panel-cancel-batch" class="cca-btn-mini" style="color:#f87171; border-color:#f87171; background:transparent; padding:2px 6px; font-size:10px; cursor:pointer;" title="Cancela o envio automático deste lote no momento para que você possa clicar em 'Enviar arquivos' e selecionar os arquivos manualmente pelo computador.">
                ✕ Cancelar envio
              </button>
            </div>

            <div style="margin-top:6px;">
              <label style="display:flex; align-items:center; gap:7px; font-size:11px; cursor:pointer; user-select:none; color:inherit; opacity:0.9;" title="Habilita ou desabilita o envio automático dos arquivos ao abrir o modal">
                <input type="checkbox" id="cca-auto-upload-files-section" ${state.autoUploadFiles ? 'checked' : ''} style="cursor:pointer; width:14px; height:14px; margin:0;" />
                <span>Envio automático de arquivos</span>
              </label>
            </div>

            <div class="cca-nlm-actions" style="margin-top:8px; flex-direction:column; gap:6px;">
              <button type="button" id="cca-paste-and-add-sources" class="cca-btn-primary" title="Lê o caminho copiado na área de transferência e envia como ARQUIVOS no NotebookLM">
                📁 Colar da Área de Transf. & Enviar Arquivos
              </button>
              <button type="button" id="cca-paste-text-sources" class="cca-btn-secondary" title="Envia como Texto Copiado (para notas markdown ou de texto puro)">
                📋 Como Texto Copiado
              </button>
            </div>

            <p class="cca-nlm-hint">
              Conecte a pasta raiz uma vez. Depois, copie o caminho da pasta (ex.: MAP-T8MW4U) e clique no botão acima para carregar automaticamente todas as fontes no NotebookLM.
            </p>
          </div>
        </div>
        <div id="cca-nlm-section" style="display:none" data-open="0">
          <hr class="cca-sep" />
          <button type="button" id="cca-nlm-toggle" class="cca-collapse-toggle" aria-expanded="false" aria-controls="cca-nlm-body" title="Mostrar ou ocultar opções de limpeza do NotebookLM">
            <span class="cca-collapse-chevron" aria-hidden="true">▸</span>
            <span>NotebookLM — limpeza</span>
          </button>
          <div id="cca-nlm-body" class="cca-collapse-body" role="region" aria-labelledby="cca-nlm-toggle">
            <label for="cca-protect-titles" title="Textos separados por vírgula. Se o título do notebook contiver qualquer um deles, ele não será excluído.">Não excluir se o título contiver (vírgula) <span class="cca-info" title="Textos separados por vírgula. Se o título do notebook contiver qualquer um deles, ele não será excluído.">ⓘ</span></label>
            <input id="cca-protect-titles" type="text" spellcheck="false"
              placeholder="ex.: PETRO, RES-, Guia Mestre"
              title="Textos separados por vírgula. Se o título do notebook contiver qualquer um deles, ele não será excluído." />
            <div class="cca-nlm-actions">
              <button type="button" id="cca-delete-notebooks" title="Abre o menu ⋮ de cada notebook não fixado e exclui. Notebooks fixados e os que contêm os textos acima no título são preservados.">Excluir notebooks não fixados</button>
              <button type="button" id="cca-stop-delete-notebooks" disabled title="Interrompe a limpeza em andamento.">Parar limpeza</button>
            </div>
            <p class="cca-nlm-hint">
              Preserva rigorosamente notebooks fixados (ícone de alfinete, seção fixados e opção de desafixar)
              e os cujo título contenha qualquer texto do campo acima. Use na página inicial do NotebookLM.
            </p>
          </div>
        </div>
        <div id="cca-model-alert" class="cca-model-alert" style="display:none;" role="alert">
          <div class="cca-model-alert-header">
            <span class="cca-model-alert-title">⚠️ Seleção manual de modelo necessária</span>
            <button type="button" id="cca-model-alert-close" class="cca-btn-mini" title="Fechar alerta">✕</button>
          </div>
          <div id="cca-model-alert-body" class="cca-model-alert-body"></div>
          <div class="cca-model-alert-actions">
            <button type="button" id="cca-model-alert-retry" class="cca-btn-mini">↻ Tentar novamente</button>
          </div>
        </div>
        <div id="cca-status">Configure e clique em Iniciar.</div>
        <div id="cca-count"></div>
        <div id="cca-timer" style="display:none"></div>
        <div id="cca-actions">
          <button type="button" id="cca-start">Iniciar</button>
          <button type="button" id="cca-stop">Parar</button>
        </div>
        <div id="cca-copy-wrap">
          <button type="button" id="cca-copy-page" title="Selecionar a página inteira e copiar para a área de transferência">
            <span class="cca-copy-icon">📋</span> Copiar Página
          </button>
        </div>
        <p id="cca-hint">
          A extensão sempre aguarda a IA terminar. Com a lista preenchida, o
          próximo envio só é liberado se a resposta concluída contiver pelo menos
          uma das strings (ex.: “=ff=” ou “Assunto:”), respeitando o mínimo.
          Separe alternativas com ponto e vírgula; deixe vazio para não exigir
          string. O texto de parada também só é verificado após a resposta terminar.
        </p>
      </div>
      <div id="cca-fab-wrap">
        <button type="button" id="cca-fab" title="Chat Continue Auto">↻</button>
      </div>
    `;
    (document.body || document.documentElement).appendChild(rootEl);

    statusEl = rootEl.querySelector('#cca-status');
    fabEl = rootEl.querySelector('#cca-fab');
    const textEl = rootEl.querySelector('#cca-text');
    const timesEl = rootEl.querySelector('#cca-times');
    const markerEl = rootEl.querySelector('#cca-marker');
    const minEl = rootEl.querySelector('#cca-min');
    const stopEl = rootEl.querySelector('#cca-stop-text');
    const protectEl = rootEl.querySelector('#cca-protect-titles');
    const nlmSection = rootEl.querySelector('#cca-nlm-section');
    const nlmSourcesSection = rootEl.querySelector('#cca-nlm-sources-section');
    const sourcesPathEl = rootEl.querySelector('#cca-sources-path');

    textEl.value = state.text;
    timesEl.value = String(state.times);
    markerEl.value = state.marker;
    minEl.value = String(state.minNew);
    stopEl.value = state.stopText;
    if (protectEl) protectEl.value = state.protectTitles;
    if (sourcesPathEl) sourcesPathEl.value = state.nlmSourcesPath || '';
    if (nlmSection) {
      nlmSection.style.display = isNotebookLM() ? '' : 'none';
      nlmSection.dataset.open = state.nlmSectionOpen ? '1' : '0';
    }
    if (nlmSourcesSection) {
      const showSources = isNotebookLM() || isGemini();
      nlmSourcesSection.style.display = showSources ? '' : 'none';
      nlmSourcesSection.dataset.open = state.nlmSourcesSectionOpen ? '1' : '0';
      const sourcesToggleLabel = nlmSourcesSection.querySelector('#cca-nlm-sources-toggle span:last-child');
      if (sourcesToggleLabel && isGemini()) {
        sourcesToggleLabel.textContent = 'Gemini — anexar arquivos de lote';
      }
      const pasteTextBtn = nlmSourcesSection.querySelector('#cca-paste-text-sources');
      if (pasteTextBtn) {
        pasteTextBtn.style.display = isNotebookLM() ? '' : 'none';
      }
    }
    updateConnectedFolderStatus();
    const configSection = rootEl.querySelector('#cca-config-section');
    if (configSection) {
      configSection.dataset.open = state.configSectionOpen ? '1' : '0';
    }
    renderSavedTexts();
    renderMarkerMaxInputs();

    markerEl.addEventListener('input', () => {
      state.marker = markerEl.value;
      renderMarkerMaxInputs();
      persistUiFields();
      updateCountLine();
    });

    textEl.addEventListener('focus', () => setSavedTextsOpen(true));
    textEl.addEventListener('click', () => setSavedTextsOpen(true));
    textEl.addEventListener('input', () => {
      updateSaveTextButton();
      const dropdown = rootEl?.querySelector('#cca-saved-dropdown');
      if (dropdown?.dataset.open !== '1') setSavedTextsOpen(true);
    });
    textEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setSavedTextsOpen(false);
    });

    const saveTagInput = rootEl.querySelector('#cca-save-tag');
    if (saveTagInput) {
      saveTagInput.addEventListener('input', () => {
        updateSaveTextButton();
      });
      saveTagInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveCurrentText();
        }
      });
      saveTagInput.addEventListener('click', (e) => {
        e.stopPropagation();
      });
    }

    const saveKeywordsInput = rootEl.querySelector('#cca-save-keywords');
    if (saveKeywordsInput) {
      saveKeywordsInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveCurrentText();
        }
      });
      saveKeywordsInput.addEventListener('click', (e) => {
        e.stopPropagation();
      });
    }

    rootEl.querySelector('#cca-save-text').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      saveCurrentText();
    });
    const savedListEl = rootEl.querySelector('#cca-saved-text-list');
    savedListEl.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const saveEditBtn = target?.closest('[data-save-edit-saved-text-index]');
      if (saveEditBtn) {
        e.preventDefault();
        e.stopPropagation();
        saveEditedSavedText(Number(saveEditBtn.dataset.saveEditSavedTextIndex));
        return;
      }
      const cancelEditBtn = target?.closest('[data-cancel-edit-saved-text-index]');
      if (cancelEditBtn) {
        e.preventDefault();
        e.stopPropagation();
        cancelEditSavedText();
        return;
      }
      const editBtn = target?.closest('[data-edit-saved-text-index]');
      if (editBtn) {
        e.preventDefault();
        e.stopPropagation();
        startEditSavedText(Number(editBtn.dataset.editSavedTextIndex));
        return;
      }
      const deleteBtn = target?.closest('[data-delete-saved-text-index]');
      if (deleteBtn) {
        e.preventDefault();
        e.stopPropagation();
        deleteSavedText(Number(deleteBtn.dataset.deleteSavedTextIndex));
        return;
      }
      const selectBtn = target?.closest('[data-saved-text-index]');
      if (!selectBtn) return;
      e.preventDefault();
      e.stopPropagation();
      selectSavedText(Number(selectBtn.dataset.savedTextIndex));
    });
    savedListEl.addEventListener('keydown', (e) => {
      if (editingSavedTextIndex === null) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelEditSavedText();
        return;
      }
      if (e.key === 'Enter') {
        const target = e.target instanceof Element ? e.target : null;
        if (target?.classList.contains('cca-saved-edit-tag')) {
          e.preventDefault();
          e.stopPropagation();
          saveEditedSavedText(editingSavedTextIndex);
        } else if (target?.classList.contains('cca-saved-edit-text') && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          e.stopPropagation();
          saveEditedSavedText(editingSavedTextIndex);
        }
      }
    });
    savedListEl.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
    });
    document.addEventListener('pointerdown', (e) => {
      const picker = rootEl?.querySelector('#cca-text-picker');
      if (picker && !picker.contains(e.target)) setSavedTextsOpen(false);
    });

    fabEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePanel();
    });
    rootEl.querySelector('#cca-start').addEventListener('click', start);
    rootEl.querySelector('#cca-stop').addEventListener('click', stop);
    const copyPageBtn = rootEl.querySelector('#cca-copy-page');
    if (copyPageBtn) {
      copyPageBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void copyEntirePage();
      });
    }
    const configToggle = rootEl.querySelector('#cca-config-toggle');
    if (configToggle) {
      configToggle.setAttribute('aria-expanded', state.configSectionOpen ? 'true' : 'false');
      configToggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleConfigSection();
      });
    }
    const nlmToggle = rootEl.querySelector('#cca-nlm-toggle');
    if (nlmToggle) {
      nlmToggle.setAttribute('aria-expanded', state.nlmSectionOpen ? 'true' : 'false');
      nlmToggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleNlmSection();
      });
    }
    const deleteNotebooksBtn = rootEl.querySelector('#cca-delete-notebooks');
    if (deleteNotebooksBtn) {
      deleteNotebooksBtn.addEventListener('click', () => {
        void deleteUnpinnedNotebooks();
      });
    }
    const stopDeleteBtn = rootEl.querySelector('#cca-stop-delete-notebooks');
    if (stopDeleteBtn) {
      stopDeleteBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        stopDeleteNotebooks();
      });
    }
    updateDeleteButtons();

    // Listeners do menu de configurações e tema
    const settingsBtn = rootEl.querySelector('#cca-settings-btn');
    const settingsMenu = rootEl.querySelector('#cca-settings-menu');
    const closeSettingsBtn = rootEl.querySelector('#cca-close-settings');
    if (settingsBtn && settingsMenu) {
      settingsBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const isVis = settingsMenu.style.display === 'block';
        settingsMenu.style.display = isVis ? 'none' : 'block';
      });
    }
    if (closeSettingsBtn && settingsMenu) {
      closeSettingsBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        settingsMenu.style.display = 'none';
      });
    }

    const darkBtn = rootEl.querySelector('#cca-theme-dark');
    const lightBtn = rootEl.querySelector('#cca-theme-light');
    if (darkBtn) {
      darkBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setTheme('dark');
      });
    }
    if (lightBtn) {
      lightBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setTheme('light');
      });
    }

    const invertPageBtn = rootEl.querySelector('#cca-invert-page');
    const invertPanelBtn = rootEl.querySelector('#cca-invert-panel');
    if (invertPageBtn) {
      invertPageBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleInvertPage();
      });
    }
    if (invertPanelBtn) {
      invertPanelBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleInvertPanel();
      });
    }

    // Listeners do checkbox de envio automático de arquivos
    const autoUploadCheck = rootEl.querySelector('#cca-auto-upload-files');
    const autoUploadSectionCheck = rootEl.querySelector('#cca-auto-upload-files-section');
    function setAutoUploadFiles(enabled) {
      state.autoUploadFiles = !!enabled;
      if (autoUploadCheck) autoUploadCheck.checked = state.autoUploadFiles;
      if (autoUploadSectionCheck) autoUploadSectionCheck.checked = state.autoUploadFiles;
      persistUiFields();
      if (!state.autoUploadFiles) {
        setStatus('Envio automático de arquivos desabilitado.');
      } else {
        setStatus('Envio automático de arquivos habilitado.');
        if (state.nlmSourcesPath && isNotebookLMNotebookPage() && getNotebookLMOpenDialog()) {
          void autoArmAndHighlightModalUpload(state.nlmSourcesPath, true);
        }
      }
    }
    if (autoUploadCheck) {
      autoUploadCheck.addEventListener('change', () => {
        setAutoUploadFiles(autoUploadCheck.checked);
      });
    }
    if (autoUploadSectionCheck) {
      autoUploadSectionCheck.addEventListener('change', () => {
        setAutoUploadFiles(autoUploadSectionCheck.checked);
      });
    }

    // Listeners da seção de fontes do NotebookLM
    const nlmSourcesToggle = rootEl.querySelector('#cca-nlm-sources-toggle');
    if (nlmSourcesToggle) {
      nlmSourcesToggle.setAttribute('aria-expanded', state.nlmSourcesSectionOpen ? 'true' : 'false');
      nlmSourcesToggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleNlmSourcesSection();
      });
    }

    const modelAlertCloseBtn = rootEl.querySelector('#cca-model-alert-close');
    if (modelAlertCloseBtn) {
      modelAlertCloseBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        clearModelSelectionAlert();
      });
    }
    const modelAlertRetryBtn = rootEl.querySelector('#cca-model-alert-retry');
    if (modelAlertRetryBtn) {
      modelAlertRetryBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const platform = getModelPlatformKey();
        if (!platform) return;
        const allPrefs = await getSavedModelPrefs();
        const pref = allPrefs[platform];
        if (pref) void applySavedModelPreference(pref);
      });
    }
    if (lastModelAlertInfo) {
      showModelSelectionAlert(lastModelAlertInfo.message, lastModelAlertInfo.prefs);
    }

    const connectFolderBtn = rootEl.querySelector('#cca-connect-folder-btn');
    if (connectFolderBtn) {
      connectFolderBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openRootFolderPicker();
      });
    }

    const pasteAddSourcesBtn = rootEl.querySelector('#cca-paste-and-add-sources');
    if (pasteAddSourcesBtn) {
      pasteAddSourcesBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void pasteAndAddSourcesToNotebookLM('file');
      });
    }

    const pasteTextSourcesBtn = rootEl.querySelector('#cca-paste-text-sources');
    if (pasteTextSourcesBtn) {
      pasteTextSourcesBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void pasteAndAddSourcesToNotebookLM('text');
      });
    }

    const addSourcesManualBtn = rootEl.querySelector('#cca-add-sources-manual');
    if (addSourcesManualBtn) {
      addSourcesManualBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void addSourcesFromPathInput('file');
      });
    }

    const panelCancelBatchBtn = rootEl.querySelector('#cca-panel-cancel-batch');
    if (panelCancelBatchBtn) {
      panelCancelBatchBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        userCancelledModalUpload = true;
        callMainWorldBridge('cancel_batch', {});
        setStatus('Envio automático do lote cancelado no momento. Seleção manual ativa.');
      });
    }

    const linuxHelpBtn = rootEl.querySelector('#cca-linux-help-btn');
    const linuxHelpBox = rootEl.querySelector('#cca-linux-help-box');
    const closeLinuxHelpBtn = rootEl.querySelector('#cca-close-linux-help');
    if (linuxHelpBtn && linuxHelpBox) {
      linuxHelpBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const isVis = linuxHelpBox.style.display === 'block';
        linuxHelpBox.style.display = isVis ? 'none' : 'block';
      });
    }
    if (closeLinuxHelpBtn && linuxHelpBox) {
      closeLinuxHelpBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        linuxHelpBox.style.display = 'none';
      });
    }

    rootEl.querySelectorAll('.cca-btn-copy[data-cca-copy]').forEach((btnCopy) => {
      btnCopy.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const textToCopy = btnCopy.getAttribute('data-cca-copy');
        if (!textToCopy) return;
        try {
          await navigator.clipboard.writeText(textToCopy);
          const originalText = btnCopy.textContent;
          btnCopy.textContent = '✓ Copiado!';
          btnCopy.classList.add('copied');
          setTimeout(() => {
            btnCopy.textContent = originalText;
            btnCopy.classList.remove('copied');
          }, 1500);
        } catch (cErr) {
          console.warn('[CCA] Falha ao copiar texto:', cErr);
        }
      });
    });

    const persistEls = [textEl, timesEl, markerEl, minEl, stopEl];
    if (protectEl) persistEls.push(protectEl);
    if (sourcesPathEl) persistEls.push(sourcesPathEl);
    for (const el of persistEls) {
      el.addEventListener('input', persistUiFields);
      el.addEventListener('change', persistUiFields);
    }

    if (sourcesPathEl) {
      sourcesPathEl.addEventListener('input', () => {
        const rawVal = sourcesPathEl.value.trim();
        const resolved = resolveClipboardTarget(rawVal);
        state.nlmSourcesPath = resolved ? resolved.targetPath : rawVal;
        if (resolved) {
          highlightSendButton(true, resolved.targetPath);
          checkAndUpdateInputForPath(resolved.targetPath, true);
        } else {
          highlightSendButton(false);
          if (rawVal && !state.armed) {
            setStatus('Nenhuma pasta ou link de lote válido identificado.');
          } else if (!state.armed) {
            setStatus('Nenhuma pasta identificada.');
          }
        }
      });
      sourcesPathEl.addEventListener('change', () => {
        const rawVal = sourcesPathEl.value.trim();
        const resolved = resolveClipboardTarget(rawVal);
        if (resolved) {
          if (sourcesPathEl.value !== resolved.targetPath) {
            sourcesPathEl.value = resolved.targetPath;
            state.nlmSourcesPath = resolved.targetPath;
            persistUiFields();
          }
          checkAndUpdateInputForPath(resolved.targetPath, true);
        }
      });
    }

    applyTheme(state.theme);
    applyInversion();

    if (state.visible) {
      setPanelOpen(true);
    }

    if (isNotebookLM() || isGemini()) {
      if (isValidSourceTarget(state.nlmSourcesPath)) {
        highlightSendButton(true, state.nlmSourcesPath);
        checkAndUpdateInputForPath(state.nlmSourcesPath, true);
      } else {
        highlightSendButton(false);
      }
      if (isGeminiApp() || isNotebookLM()) {
        ensureGeminiAttachButton();
      }
      if (isNotebookLM() && isNotebookLMNotebookPage() && isValidSourceTarget(state.nlmSourcesPath)) {
        preloadNotebookLMFiles(state.nlmSourcesPath);
      }
      void autoCaptureClipboardPath();
    }
  }

  function loadSettings(cb) {
    try {
      chrome.storage.local.get(STORAGE_KEY, (data) => {
        isSettingsLoaded = true;
        try {
          const s = data?.[STORAGE_KEY] || {};
          const savedTextsVersion = Number(s.savedTextsVersion || 0);

          if (savedTextsVersion < CURRENT_SAVED_TEXTS_VERSION) {
            // Migra todos os usuários para o novo conjunto de textos padrão
            state.savedTexts = sortSavedTexts(DEFAULT_SAVED_TEXTS.map((item) => ({ ...item })));
            const saved = typeof s.text === 'string' ? s.text : '';
            if (saved && !LEGACY_DEFAULT_TEXTS.has(saved.toLowerCase()) && saved !== 'Faça a classificação.') {
              state.text = saved;
            } else {
              state.text = DEFAULTS.text;
            }
            try {
              chrome.storage.local.set({
                [STORAGE_KEY]: {
                  ...s,
                  savedTextsVersion: CURRENT_SAVED_TEXTS_VERSION,
                  savedTexts: state.savedTexts,
                  text: state.text,
                },
              });
            } catch {
              // ignore
            }
          } else {
            // Versão atualizada: respeita totalmente adições, edições ou exclusões feitas pelo usuário
            const saved = typeof s.text === 'string' ? s.text : '';
            if (saved && !LEGACY_DEFAULT_TEXTS.has(saved.toLowerCase())) state.text = saved;
            else state.text = DEFAULTS.text;

            if (!Array.isArray(s.savedTexts)) {
              state.savedTexts = sortSavedTexts(DEFAULT_SAVED_TEXTS.map((item) => ({ ...item })));
            } else {
              const loadedSaved = normalizeSavedTexts(s.savedTexts).filter(
                (item) => !LEGACY_DEFAULT_SAVED_TEXTS.has(item.text)
              );
              state.savedTexts = sortSavedTexts(loadedSaved);
              const missingKeywords =
                s.savedTexts.some((it) => typeof it === 'object' && !('keywords' in it));
              const changed =
                missingKeywords ||
                s.savedTexts.length !== state.savedTexts.length;
              if (changed) {
                try {
                  chrome.storage.local.set({
                    [STORAGE_KEY]: {
                      ...s,
                      savedTextsVersion: CURRENT_SAVED_TEXTS_VERSION,
                      savedTexts: state.savedTexts,
                    },
                  });
                } catch {
                  // ignore
                }
              }
            }
          }
          state.times =
            Number.isFinite(s.times) && s.times !== LEGACY_DEFAULT_TIMES && s.times >= 1
              ? s.times
              : DEFAULTS.times;
          state.marker =
            typeof s.marker === 'string'
              ? LEGACY_DEFAULT_MARKERS.has(s.marker)
                ? DEFAULTS.marker
                : s.marker
              : DEFAULTS.marker;
          state.minNew =
            Number.isFinite(s.minNew) && s.minNew >= 1 ? s.minNew : DEFAULTS.minNew;
          state.markerMax = { ...DEFAULTS.markerMax };
          if (s.markerMax && typeof s.markerMax === 'object' && !Array.isArray(s.markerMax)) {
            for (const [k, v] of Object.entries(s.markerMax)) {
              if (Number.isFinite(v) && v >= 0) {
                state.markerMax[markerKey(k)] = v;
              }
            }
          } else if (
            Number.isFinite(s.maxTotal) &&
            s.maxTotal > 0 &&
            s.maxTotal !== LEGACY_DEFAULT_MAX_TOTAL
          ) {
            state.markerMax['=ff='] = s.maxTotal;
          }
          state.stopText =
            typeof s.stopText === 'string' ? s.stopText : DEFAULTS.stopText;
          state.protectTitles =
            typeof s.protectTitles === 'string' ? s.protectTitles : DEFAULTS.protectTitles;
          state.nlmSectionOpen =
            typeof s.nlmSectionOpen === 'boolean' ? s.nlmSectionOpen : DEFAULTS.nlmSectionOpen;
          state.nlmSourcesSectionOpen =
            typeof s.nlmSourcesSectionOpen === 'boolean' ? s.nlmSourcesSectionOpen : DEFAULTS.nlmSourcesSectionOpen;
          const resolvedSavedPath = typeof s.nlmSourcesPath === 'string' ? resolveClipboardTarget(s.nlmSourcesPath) : null;
          state.nlmSourcesPath = resolvedSavedPath ? resolvedSavedPath.targetPath : '';
          state.configSectionOpen =
            typeof s.configSectionOpen === 'boolean'
              ? s.configSectionOpen
              : (typeof s.markerMaxOpen === 'boolean' ? s.markerMaxOpen : DEFAULTS.configSectionOpen);
          state.visible =
            typeof s.visible === 'boolean' ? s.visible : DEFAULTS.visible;
          state.panelOpen = state.visible ? true : false;
          state.theme = s.theme === 'light' ? 'light' : 'dark';
          state.invertPage = typeof s.invertPage === 'boolean' ? s.invertPage : DEFAULTS.invertPage;
          state.invertPanel = typeof s.invertPanel === 'boolean' ? s.invertPanel : DEFAULTS.invertPanel;
          state.autoUploadFiles = typeof s.autoUploadFiles === 'boolean' ? s.autoUploadFiles : DEFAULTS.autoUploadFiles;
          applyInversion();
          if (rootEl) {
            rootEl.dataset.hidden = state.visible ? '0' : '1';
            if (state.visible) setPanelOpen(true);
            applyTheme(state.theme);
            const autoUploadEl = rootEl.querySelector('#cca-auto-upload-files');
            if (autoUploadEl) autoUploadEl.checked = state.autoUploadFiles;
            const autoUploadSectionEl = rootEl.querySelector('#cca-auto-upload-files-section');
            if (autoUploadSectionEl) autoUploadSectionEl.checked = state.autoUploadFiles;
          }
          syncNlmDataset();
          cb();
        } catch (innerErr) {
          console.error('[CCA] Erro ao carregar configurações:', innerErr);
          cb();
        }
      });
    } catch (outerErr) {
      isSettingsLoaded = true;
      console.error('[CCA] Falha ao ler chrome.storage.local:', outerErr);
      cb();
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'cca-folder-connected') {
      updateConnectedFolderStatus();
      sendResponse?.({ ok: true });
      return true;
    }
    if (msg?.type === 'cca-ping') {
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.type === 'cca-read-model-state') {
      const platform = getModelPlatformKey();
      if (!platform || (msg.platform && msg.platform !== platform)) {
        sendResponse?.({ ok: false });
        return true;
      }
      const cur = readCurrentModelAndReasoning();
      sendResponse?.({
        ok: !!(cur.modelLabel || cur.reasoningLabel),
        modelLabel: cur.modelLabel || '',
        reasoningLabel: cur.reasoningLabel || '',
      });
      return true;
    }
    if (msg?.type === 'cca-tick') {
      // Compatibilidade com versões anteriores do service worker durante reload.
      runHeartbeat(msg.now);
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.type === 'cca-toggle-icon' || msg?.type === 'cca-toggle-visibility') {
      if (!rootEl) buildUi();
      toggleUiVisible();
      sendResponse({ ok: true, visible: state.visible });
      return true;
    }
    if (msg?.type === 'cca-clear-notification' || msg?.type === 'cca-clear-tab-badge') {
      if (state.armed) {
        restoreRunningTabVisualIfNeeded();
        sendResponse({ ok: true });
        return true;
      }
      clearTabVisuals();
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.type === 'cca-open-panel' || msg?.type === 'cca-toggle-panel') {
      if (!rootEl) buildUi();
      if (msg.type === 'cca-open-panel') openPanel();
      else togglePanel();
      sendResponse({ ok: true, open: state.panelOpen });
      return true;
    }
    return false;
  });

  try {
    chrome.storage?.onChanged?.addListener((changes, areaName) => {
      if (areaName === 'local' && changes[STORAGE_KEY]?.newValue) {
        const newVal = changes[STORAGE_KEY].newValue;
        if (typeof newVal.visible === 'boolean' && newVal.visible !== state.visible) {
          state.visible = newVal.visible;
          if (rootEl) {
            rootEl.dataset.hidden = state.visible ? '0' : '1';
            if (!state.visible) setPanelOpen(false);
          }
        }
        if (typeof newVal.autoUploadFiles === 'boolean' && newVal.autoUploadFiles !== state.autoUploadFiles) {
          state.autoUploadFiles = newVal.autoUploadFiles;
          const autoUploadEl = rootEl?.querySelector('#cca-auto-upload-files');
          if (autoUploadEl) autoUploadEl.checked = state.autoUploadFiles;
          const autoUploadSectionEl = rootEl?.querySelector('#cca-auto-upload-files-section');
          if (autoUploadSectionEl) autoUploadSectionEl.checked = state.autoUploadFiles;
        }
        if (typeof newVal.theme === 'string' && newVal.theme !== state.theme) {
          applyTheme(newVal.theme);
        }
        if (typeof newVal.invertPage === 'boolean' && newVal.invertPage !== state.invertPage) {
          state.invertPage = newVal.invertPage;
          applyInversion();
        }
        if (typeof newVal.invertPanel === 'boolean' && newVal.invertPanel !== state.invertPanel) {
          state.invertPanel = newVal.invertPanel;
          applyInversion();
        }
      }
    });
  } catch {
    // storage listener indisponível
  }

  window.addEventListener('cca-reopen', () => openPanel());

  // Listeners para detectar inserção de arquivos do classificador/mapas
  window.addEventListener('drop', (e) => {
    try {
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        checkAndUpdateInputFromDroppedFiles(files);
        for (const file of files) {
          processTextForClassInfo(file.name);
        }
        setTimeout(scanForClassInfo, 500);
      }
    } catch {}
  }, true);

  window.addEventListener('change', (e) => {
    try {
      const files = e.target?.files;
      if (files && files.length > 0) {
        checkAndUpdateInputFromDroppedFiles(files);
        for (const file of files) {
          processTextForClassInfo(file.name);
        }
        setTimeout(scanForClassInfo, 500);
      }
    } catch {}
  }, true);

  window.addEventListener('paste', (e) => {
    try {
      const files = e.clipboardData?.files;
      if (files && files.length > 0) {
        checkAndUpdateInputFromDroppedFiles(files);
        for (const file of files) {
          processTextForClassInfo(file.name);
        }
      }
      const text = e.clipboardData?.getData('text');
      if (text) {
        processTextForClassInfo(text);
      }
      setTimeout(scanForClassInfo, 500);
    } catch {}
  }, true);

  window.addEventListener('input', (e) => {
    try {
      const val = e.target?.value || e.target?.innerText;
      if (val) {
        processTextForClassInfo(val);
      }
    } catch {}
  }, true);

  // Auto-captura o caminho/link da área de transferência ao focar a aba ou alternar janelas
  window.addEventListener('focus', () => {
    if (isNotebookLM() || isGemini()) {
      void autoCaptureClipboardPath();
    }
  });

  window.addEventListener('pointerdown', () => {
    if ((isNotebookLM() || isGemini()) && !isValidSourceTarget(state.nlmSourcesPath)) {
      void autoCaptureClipboardPath();
    }
  }, { once: true });

  // Observador de mudança de rota SPA no NotebookLM / Gemini
  lastObservedUrl = window.location.href;
  function checkUrlChange() {
    if (window.location.href !== lastObservedUrl) {
      lastObservedUrl = window.location.href;
      dlog('checkUrlChange: URL alterada para:', lastObservedUrl);
      if (isNotebookLM() || isGemini()) {
        void autoCaptureClipboardPath();
      }
      if (isGeminiApp() || isNotebookLM()) {
        ensureGeminiAttachButton();
      }
      if (isNotebookLM() && isNotebookLMNotebookPage() && isValidSourceTarget(state.nlmSourcesPath)) {
        preloadNotebookLMFiles(state.nlmSourcesPath);
      }
    }
  }

  try {
    const origPushState = history.pushState;
    history.pushState = function () {
      const res = origPushState.apply(this, arguments);
      checkUrlChange();
      return res;
    };
    const origReplaceState = history.replaceState;
    history.replaceState = function () {
      const res = origReplaceState.apply(this, arguments);
      checkUrlChange();
      return res;
    };
    window.addEventListener('popstate', checkUrlChange);
  } catch (_) {}

  // Ao voltar o foco/visibilidade, dispara um tick imediato e tenta auto-captura
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (isNotebookLM() || isGemini()) {
      void autoCaptureClipboardPath();
    }
    if (isGeminiApp() || isNotebookLM()) {
      ensureGeminiAttachButton();
    }
    syncModelIfChangedByUser();
    if (!state.armed && !state.deletingNotebooks) return;
    dlog('visibility: aba visível de novo — tick imediato');
    if (!armedPort) connectArmedKeepalive();
    runHeartbeat();
  });

  loadSettings(() => {
    buildUi();
    scanForClassInfo();
    setInterval(runHeartbeat, POLL_MS);
    void initModelSyncOnTabOpen();
    if (isNotebookLM() || isGemini()) {
      void autoCaptureClipboardPath();
    }
    if (isGeminiApp() || isNotebookLM()) {
      ensureGeminiAttachButton();
    }
    syncModelIfChangedByUser();
    console.log(`[CCA] Chat Continue Auto v${extVersion} carregado e ativo.`);
  });
})();
