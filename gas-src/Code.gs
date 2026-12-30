/**
 * ============================================================
 * 多班級段考讀卡成績個別寄信系統（獨立 GAS Web App 版）
 * 版本：V20261229
 * 架構特色：
 *   1. 不綁定任何試算表，全校各科老師共用同一個網頁網址
 *   2. EXECUTE_AS = USER_ACCESSING，每位老師以自己身分寄信
 *   3. 成績與名單僅於瀏覽器端解析，不存入任何雲端資料庫
 *   4. 僅使用 MailApp 最小寄信權限，不讀取老師雲端硬碟或收件匣
 * ============================================================
 */

const APP_LIMITS = {
  MAX_BATCH_SIZE: 30,
  DELAY_MS: 250,
  SOFT_TIME_LIMIT_MS: 270000, // 4.5 分鐘軟性止損（保留餘裕避開 GAS 6 分鐘上限）
  RETRY_DELAY_MS: 1000,
  MAX_ATTACHMENT_BYTES: 5 * 1024 * 1024, // 5 MB（避免 google.script.run 傳輸過大）
  MAX_SUBJECT_LEN: 200,
  MAX_SENDER_NAME_LEN: 60
};

const WEB_APP_META = {
  VERSION: 'V20261229',
  TITLE: '成績個別寄信系統',
  // 網頁頁籤圖示（必須是公開的 HTTPS .png / .ico 網址）
  // 備選圖示：
  //   信封寄信：https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/1f4e7.png
  //   成績評量：https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/1f4dd.png
  //   學校校徽（Google 雲端硬碟公開 PNG）：https://drive.google.com/uc?id=你的檔案ID&export=download&format=png
  FAVICON_URL: 'https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/1f4e7.png'
};

/**
 * Web App 入口
 */
function doGet() {
  const output = HtmlService.createHtmlOutputFromFile('Index')
    .setTitle(WEB_APP_META.TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');

  if (WEB_APP_META.FAVICON_URL) {
    try {
      output.setFaviconUrl(WEB_APP_META.FAVICON_URL);
    } catch (e) {
      // 若學校網路環境不支援外部圖示格式時，仍確保網頁正常開啟
    }
  }
  return output;
}

/**
 * 取得目前登入教師的 Email 與今日剩餘寄信額度
 */
function getUserContext() {
  let email = '';
  try {
    email = Session.getActiveUser().getEmail() || '';
  } catch (e) {
    email = '';
  }
  const remainingQuota = MailApp.getRemainingDailyQuota();
  return {
    email: email,
    remainingQuota: remainingQuota,
    version: WEB_APP_META.VERSION
  };
}

/**
 * 寄送單封測試預覽信給老師本人
 */
function sendTestEmail(payload) {
  const cleanSubject = validateCommonPayload_(payload);
  const testEmailList = parseEmailList_(payload.testEmail);
  if (testEmailList.length === 0) {
    throw new Error('請輸入有效的測試收件 Email。');
  }
  const testEmail = testEmailList[0];
  if (!payload.sampleStudent) {
    throw new Error('缺少預覽學生資料。');
  }

  const remainingQuota = MailApp.getRemainingDailyQuota();
  if (remainingQuota < 1) {
    throw new Error('您目前的 Gmail 寄信額度已用完（配額於首次寄信滿 24 小時後重置，請稍後再試）。');
  }

  const attachmentBlob = buildAttachmentBlob_(payload.attachment);
  const st = normalizeStudent_(payload.sampleStudent);
  const content = buildEmailContent_(st, payload.config);
  const subject = sanitizeHeaderText_(`[測試預覽 - ${st.className} ${st.name}] ${cleanSubject}`, APP_LIMITS.MAX_SUBJECT_LEN + 40);

  const options = buildMailOptions_(content.htmlBody, payload.config, attachmentBlob);
  MailApp.sendEmail(testEmail, subject, content.plainBody, options);

  return {
    ok: true,
    sentTo: testEmail,
    studentLabel: `${st.className} ${st.seatNo}號 ${st.name}`,
    remainingQuota: MailApp.getRemainingDailyQuota()
  };
}

/**
 * 分批寄送正式成績信（由前端控制每批人數，並搭配 4.5 分鐘軟性止損與暫時性錯誤重試）
 */
function sendEmailBatch(payload) {
  const cleanSubject = validateCommonPayload_(payload);
  const students = Array.isArray(payload.students) ? payload.students : [];
  if (students.length === 0) {
    return { results: [], unprocessedKeys: [], stoppedEarly: false, remainingQuota: MailApp.getRemainingDailyQuota() };
  }
  if (students.length > APP_LIMITS.MAX_BATCH_SIZE) {
    throw new Error(`單批寄送不可超過 ${APP_LIMITS.MAX_BATCH_SIZE} 位學生。`);
  }

  const normalized = students.map(normalizeStudent_);
  const totalRecipients = normalized.reduce((sum, st) => sum + st.validEmails.length, 0);
  if (totalRecipients > APP_LIMITS.MAX_BATCH_SIZE * 3) {
    throw new Error(`單批總收件信箱數不可超過 ${APP_LIMITS.MAX_BATCH_SIZE * 3} 封。`);
  }

  const remainingQuota = MailApp.getRemainingDailyQuota();
  if (remainingQuota < totalRecipients) {
    return {
      rejectedBeforeSend: true,
      error: `目前剩餘寄信額度僅 ${remainingQuota} 封，不足以寄送本批共 ${totalRecipients} 封信件（配額於首次寄信滿 24 小時後重置）。`,
      results: [],
      unprocessedKeys: [],
      stoppedEarly: false,
      remainingQuota: remainingQuota
    };
  }

  const attachmentBlob = buildAttachmentBlob_(payload.attachment);
  const batchStartMs = Date.now();
  const results = [];
  const unprocessedKeys = [];
  let stoppedEarly = false;

  for (let i = 0; i < normalized.length; i++) {
    const st = normalized[i];

    // 4.5 分鐘軟性止損：避免碰觸 GAS 6 分鐘執行上限造成前端狀態不明
    if (i > 0 && Date.now() - batchStartMs > APP_LIMITS.SOFT_TIME_LIMIT_MS) {
      stoppedEarly = true;
      for (let j = i; j < normalized.length; j++) {
        unprocessedKeys.push(normalized[j].key);
      }
      break;
    }

    const nowIso = new Date().toISOString();

    if (st.validEmails.length === 0) {
      results.push({
        key: st.key,
        className: st.className,
        seatNo: st.seatNo,
        name: st.name,
        email: st.email,
        score: st.score,
        scoreText: st.scoreText,
        sentEmails: [],
        failedEmails: [],
        sentCount: 0,
        failedCount: 0,
        status: '略過：Email 格式無效',
        ok: false,
        timestamp: nowIso
      });
      continue;
    }

    const content = buildEmailContent_(st, payload.config);
    const options = buildMailOptions_(content.htmlBody, payload.config, attachmentBlob);
    const sentEmails = [];
    const failedEmails = [];

    for (let eIdx = 0; eIdx < st.validEmails.length; eIdx++) {
      const addr = st.validEmails[eIdx];
      let sentThisAddr = false;
      let lastErrMsg = '';

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          MailApp.sendEmail(addr, cleanSubject, content.plainBody, options);
          sentThisAddr = true;
          break;
        } catch (err) {
          lastErrMsg = String((err && err.message) || err || '未知錯誤');
          if (attempt === 0 && isTransientMailError_(lastErrMsg)) {
            Utilities.sleep(APP_LIMITS.RETRY_DELAY_MS);
            continue;
          }
          break;
        }
      }

      if (sentThisAddr) {
        sentEmails.push(addr);
        if (i < normalized.length - 1 || eIdx < st.validEmails.length - 1) {
          Utilities.sleep(APP_LIMITS.DELAY_MS);
        }
      } else {
        failedEmails.push({ email: addr, error: lastErrMsg });
      }
    }

    let statusText = '成功';
    let isOk = false;
    if (failedEmails.length === 0) {
      isOk = true;
      statusText = sentEmails.length > 1 ? `成功 (共${sentEmails.length}封)` : '成功';
    } else if (sentEmails.length > 0) {
      isOk = false;
      const errSummary = failedEmails.map(f => `${f.email}: ${f.error}`).join('; ');
      statusText = `部分失敗 (${sentEmails.length}/${st.validEmails.length}成功)：${errSummary}`;
    } else {
      isOk = false;
      const errSummary = failedEmails.map(f => `${f.email}: ${f.error}`).join('; ');
      statusText = `失敗：${errSummary}`;
    }

    results.push({
      key: st.key,
      className: st.className,
      seatNo: st.seatNo,
      name: st.name,
      email: st.validEmails.join(', '),
      score: st.score,
      scoreText: st.scoreText,
      sentEmails: sentEmails,
      failedEmails: failedEmails,
      sentCount: sentEmails.length,
      failedCount: failedEmails.length,
      status: statusText,
      ok: isOk,
      timestamp: nowIso
    });
  }

  return {
    results: results,
    unprocessedKeys: unprocessedKeys,
    stoppedEarly: stoppedEarly,
    remainingQuota: MailApp.getRemainingDailyQuota()
  };
}

/* ==================== 內部輔助函式 ==================== */

function sanitizeHeaderText_(str, maxLen) {
  const cleaned = String(str || '').replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return maxLen && cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function isTransientMailError_(msg) {
  const s = String(msg || '');
  if (/invalid email|limit exceeded.*day|daily/i.test(s)) return false;
  return /rate|too many|temporar|timeout|timed out|unavailable|try again|backend|internal error|service invoked/i.test(s);
}

function validateCommonPayload_(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('請求格式錯誤。');
  }
  if (!payload.config || typeof payload.config !== 'object') {
    throw new Error('缺少信件設定。');
  }
  const cleanSubject = sanitizeHeaderText_(payload.config.subject, APP_LIMITS.MAX_SUBJECT_LEN);
  if (!cleanSubject) {
    throw new Error('請填寫信件主旨。');
  }
  const rawReplyTo = String(payload.config.replyTo || '').trim();
  if (rawReplyTo) {
    const parsedReply = parseEmailList_(rawReplyTo);
    if (parsedReply.length === 0) {
      throw new Error('回覆信箱（Reply-To）格式無效，請修正或留空。');
    }
  }
  return cleanSubject;
}

function formatScoreNum_(num) {
  if (num === null || num === undefined || !Number.isFinite(num)) return '-';
  const rounded = Math.round(num * 100) / 100;
  return String(rounded);
}

function normalizeStudent_(raw) {
  const blocks = Array.isArray(raw.blocks)
    ? raw.blocks.map(b => ({
        label: String(b.label || '').trim(),
        value: String(b.value || '').trim()
      }))
    : [];

  const extraScores = Array.isArray(raw.extraScores)
    ? raw.extraScores
        .filter(s => s && String(s.label || '').trim() !== '' && String(s.value !== undefined && s.value !== null ? s.value : '').trim() !== '')
        .map(s => ({
          label: String(s.label).trim(),
          value: String(s.value).trim()
        }))
    : [];

  const rawEmail = String(raw.email || '').trim();
  const validEmails = parseEmailList_(rawEmail);

  const hasRawScore = raw.score !== null && raw.score !== undefined && String(raw.score).trim() !== '';
  const parsedNum = hasRawScore ? Number(raw.score) : NaN;
  const isNumericScore = hasRawScore && Number.isFinite(parsedNum);
  const score = isNumericScore ? Math.round(parsedNum * 100) / 100 : null;
  const rawScoreText = raw.scoreText !== undefined && raw.scoreText !== null ? String(raw.scoreText).trim() : '';
  const scoreText = isNumericScore
    ? (rawScoreText || formatScoreNum_(score))
    : (rawScoreText || '缺考／未登錄');

  return {
    key: String(raw.key || `${raw.className}_${raw.seatNo}`),
    className: String(raw.className || '').trim(),
    seatNo: String(raw.seatNo || '').trim(),
    name: String(raw.name || '').trim(),
    email: rawEmail,
    validEmails: validEmails,
    score: score,
    isNumericScore: isNumericScore,
    scoreText: scoreText,
    blocks: blocks,
    extraScores: extraScores
  };
}

function normalizeEmailToken_(rawToken) {
  let s = String(rawToken || '').trim();
  if (!s) return '';
  // 全形符號轉半形（＠、．、。）
  s = s.replace(/＠/g, '@').replace(/[．。]/g, '.');
  // 移除 mailto: 前綴
  s = s.replace(/^mailto:/i, '').trim();
  // 若包含 <email@domain> 形式，擷取角括號內位址
  const angleMatch = s.match(/<([^<>]+)>/);
  if (angleMatch) {
    s = angleMatch[1].trim();
  }
  return s;
}

function parseEmailList_(raw) {
  const parts = String(raw || '').split(/[,，;；、\/\s]+/).map(normalizeEmailToken_).filter(Boolean);
  const unique = [];
  const seen = {};
  parts.forEach(addr => {
    const low = addr.toLowerCase();
    if (isValidEmail_(addr) && !seen[low]) {
      seen[low] = true;
      unique.push(addr);
    }
  });
  return unique;
}

function buildAttachmentBlob_(att) {
  if (!att) return null;
  if (!att.name) return null;
  if (!att.base64) {
    throw new Error('附加檔案為空檔案（0 位元組），請重新選擇或移除附件。');
  }
  const bytes = Utilities.base64Decode(att.base64);
  if (!bytes || bytes.length === 0) {
    throw new Error('附加檔案為空檔案（0 位元組），請重新選擇或移除附件。');
  }
  if (bytes.length > APP_LIMITS.MAX_ATTACHMENT_BYTES) {
    throw new Error('附加檔案大小超過 5MB 上限。');
  }
  return Utilities.newBlob(bytes, att.mimeType || 'application/octet-stream', String(att.name).trim());
}

function buildMailOptions_(htmlBody, config, attachmentBlob) {
  const options = {
    htmlBody: htmlBody
  };
  const senderName = sanitizeHeaderText_(config.senderName, APP_LIMITS.MAX_SENDER_NAME_LEN);
  if (senderName) {
    options.name = senderName;
  }
  const replyList = parseEmailList_(config.replyTo);
  if (replyList.length > 0) {
    options.replyTo = replyList[0];
  }
  if (attachmentBlob) {
    options.attachments = [attachmentBlob];
  }
  return options;
}

/**
 * 依分數與自訂規則判斷評語（非數值成績如缺考自動略過評語；空預設評語不補回預設文字）
 */
function resolveComment_(score, rules, defaultComment, isNumericScore) {
  const numericOk = isNumericScore !== undefined
    ? Boolean(isNumericScore && score !== null && Number.isFinite(score))
    : (score !== null && score !== undefined && Number.isFinite(Number(score)));

  if (!numericOk) {
    return { text: '', color: '#1a73e8' };
  }

  const numScore = Number(score);
  const list = Array.isArray(rules) ? rules : [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r || r.threshold === '' || r.threshold === null || r.threshold === undefined) continue;
    const threshold = Number(r.threshold);
    if (!Number.isFinite(threshold)) continue;
    if (r.op === 'gte' && numScore >= threshold) return { text: String(r.text || ''), color: r.color || '#1a73e8' };
    if (r.op === 'lte' && numScore <= threshold) return { text: String(r.text || ''), color: r.color || '#d93025' };
    if (r.op === 'gt' && numScore > threshold) return { text: String(r.text || ''), color: r.color || '#1a73e8' };
    if (r.op === 'lt' && numScore < threshold) return { text: String(r.text || ''), color: r.color || '#d93025' };
  }

  const fallbackText = defaultComment === undefined ? '你還可以再更好!' : String(defaultComment).trim();
  return { text: fallbackText, color: '#1a73e8' };
}

/**
 * 組合純文字與 HTML 信件內容（對所有動態欄位進行 HTML Escape 防護）
 */
function buildEmailContent_(st, config) {
  const isNum = st.isNumericScore !== undefined
    ? Boolean(st.isNumericScore)
    : (st.score !== null && st.score !== undefined && Number.isFinite(Number(st.score)));
  const scoreDisplay = isNum
    ? formatScoreNum_(Number(st.score))
    : (String(st.scoreText || '').trim() || '缺考／未登錄');

  const rawMax = config.maxScore;
  const hasMax = rawMax !== '' && rawMax !== null && rawMax !== undefined && Number.isFinite(Number(rawMax)) && Number(rawMax) > 0;
  const maxScore = hasMax ? Number(rawMax) : null;

  const scoreLabel = String(config.scoreLabel || '讀卡成績').trim() || '讀卡成績';
  const scoreNote = config.scoreNote !== undefined ? String(config.scoreNote).trim() : '僅選擇題分數';

  let scoreNoteParen = '';
  if (isNum) {
    if (scoreNote && maxScore !== null) {
      scoreNoteParen = `(${scoreNote}，滿分${maxScore})`;
    } else if (scoreNote) {
      scoreNoteParen = `(${scoreNote})`;
    } else if (maxScore !== null) {
      scoreNoteParen = `(滿分${maxScore})`;
    }
  }

  const greetingSuffix = String(config.greetingSuffix || '同學您好，').trim() || '同學您好，';
  const commentObj = resolveComment_(st.score, config.rules, config.defaultComment, isNum);

  const introLines = String(config.introText || '').split(/\r?\n/);
  const footerLines = String(config.footerText || '').split(/\r?\n/);
  const showLegend = config.showLegend !== false;
  const showComment = config.showComment !== false;
  const extraScores = Array.isArray(st.extraScores) ? st.extraScores : [];
  const blocks = Array.isArray(st.blocks) ? st.blocks : [];

  // 純文字版本
  const plainBlocks = blocks.map(b => `${padRight_(b.label, 7)}${b.value}`).join('\n');
  const plainSections = [
    `${st.name}${greetingSuffix}`,
    introLines.join('\n')
  ];
  if (blocks.length > 0) {
    plainSections.push(plainBlocks);
  }
  const plainMainLine = scoreNoteParen
    ? `${scoreLabel}: ${scoreDisplay} ${scoreNoteParen}`
    : `${scoreLabel}: ${scoreDisplay}`;
  const plainScoreLines = [plainMainLine];
  extraScores.forEach(es => {
    plainScoreLines.push(`${es.label}: ${es.value}`);
  });
  if (showComment && commentObj.text) {
    plainScoreLines.push(`教師評語: ${commentObj.text}`);
  }
  plainSections.push(plainScoreLines.join('\n'));
  if (showLegend && blocks.length > 0) {
    plainSections.push('讀卡記號說明\n.：答對\n=：未作答\n@：無法顯示答題選項\nABCD：該題同學畫記');
  }
  if (String(config.footerText || '').trim()) {
    plainSections.push(footerLines.join('\n'));
  }
  const plainBody = plainSections.join('\n\n');

  // HTML 版本
  const htmlIntro = String(config.introText || '').trim()
    ? introLines.map(line => escapeHtml_(line)).join('<br>')
    : '';
  const htmlFooter = String(config.footerText || '').trim()
    ? footerLines.map(line => escapeHtml_(line)).join('<br>')
    : '';
  const htmlBlocks = blocks.map(b => {
    const labelEsc = escapeHtml_(b.label);
    const padSpaces = '&nbsp;'.repeat(Math.max(1, 7 - b.label.length));
    return `<div>${labelEsc}${padSpaces}<strong>${escapeHtml_(b.value)}</strong></div>`;
  }).join('');

  const htmlExtraScores = extraScores.map(es =>
    `<br><strong>${escapeHtml_(es.label)}:</strong> <span style="color: #202124; font-weight: bold;">${escapeHtml_(es.value)}</span>`
  ).join('');

  const safeColor = /^#[0-9a-fA-F]{3,6}$/.test(commentObj.color) ? commentObj.color : '#1a73e8';

  const htmlBody = `
<div style="font-family: 'Microsoft JhengHei', 'PingFang TC', sans-serif; font-size: 15px; line-height: 1.7; color: #222;">
  <p><strong>${escapeHtml_(st.name)}</strong>${escapeHtml_(greetingSuffix)}</p>
  ${htmlIntro ? `<p>${htmlIntro}</p>` : ''}
  ${blocks.length > 0 ? `
  <div style="background-color: #f8f9fa; border: 1px solid #dee2e6; border-radius: 6px; padding: 12px 16px; margin: 10px 0; font-family: 'Courier New', Consolas, monospace; font-size: 15px; line-height: 1.6; letter-spacing: 1px;">
    ${htmlBlocks}
  </div>` : ''}
  <p>
    <strong>${escapeHtml_(scoreLabel)}:</strong> <span style="color: #d93025; font-size: 17px; font-weight: bold;">${escapeHtml_(String(scoreDisplay))}</span>${scoreNoteParen ? ` ${escapeHtml_(scoreNoteParen)}` : ''}${htmlExtraScores}
    ${showComment && commentObj.text ? `<br><strong>教師評語:</strong> <span style="color: ${safeColor}; font-weight: bold;">${escapeHtml_(commentObj.text)}</span>` : ''}
  </p>
  ${showLegend && blocks.length > 0 ? `
  <div style="background-color: #fff8e1; border-left: 4px solid #fbbc04; padding: 8px 12px; margin: 12px 0; font-size: 14px;">
    <strong>讀卡記號說明</strong><br>
    .：答對<br>
    =：未作答<br>
    @：無法顯示答題選項<br>
    ABCD：該題同學畫記
  </div>` : ''}
  ${htmlFooter ? `<p style="margin-top: 16px;">${htmlFooter}</p>` : ''}
</div>`;

  return { plainBody, htmlBody };
}

function escapeHtml_(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function padRight_(str, len) {
  const s = String(str);
  return s.length >= len ? s + ' ' : s + ' '.repeat(len - s.length);
}

function isValidEmail_(email) {
  const s = String(email || '').trim();
  if (!s || s.length > 254) return false;
  if (s.indexOf('..') !== -1) return false;
  const parts = s.split('@');
  if (parts.length !== 2) return false;
  const local = parts[0];
  const domain = parts[1];
  if (!local || local.length > 64 || local.startsWith('.') || local.endsWith('.')) return false;
  if (!domain || domain.length > 253 || domain.startsWith('.') || domain.endsWith('.')) return false;
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return false;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(domain)) return false;
  return true;
}
