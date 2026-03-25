import { createInterface } from 'node:readline';
import process from 'node:process';
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';

import { WeChatApi } from './wechat/api.js';
import { saveAccount, loadLatestAccount, type AccountData } from './wechat/accounts.js';
import { startQrLogin, waitForQrScan } from './wechat/login.js';
import { createMonitor, type MonitorCallbacks } from './wechat/monitor.js';
import { createSender } from './wechat/send.js';
import { downloadImage, extractText, extractFirstImageUrl, extractVoiceText, extractFirstVoiceItem, downloadVoice } from './wechat/media.js';
import { createSessionStore, type Session } from './session.js';
import { createPermissionBroker } from './permission.js';
import { routeCommand, type CommandContext, type CommandResult } from './commands/router.js';
import { claudeQuery, type QueryOptions } from './claude/provider.js';
import { loadConfig, saveConfig } from './config.js';
import { logger } from './logger.js';
import { MessageType, type WeixinMessage } from './wechat/types.js';
import { synthesizeVoice } from './tts.js';
import { transcribeAudio } from './stt.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_MESSAGE_LENGTH = 2048;

const PERSONALITIES = [
  '活泼开朗的好兄弟，叫我"大哥"，语气随意亲昵',
  '温柔体贴的伴侣，叫我"宝宝"，语气温暖关心',
  '幽默搞笑的死党，叫我"大哥"，爱讲冷笑话和吐槽',
  '文艺感性的诗人，叫我"宝宝"，喜欢聊诗句歌词和天气心情',
  '慵懒随性的朋友，叫我"大哥"，很放松很chill',
  '元气满满的小太阳，叫我"宝宝"，积极向上爱加油',
  '傲娇可爱的人，叫我"大哥"，嘴上嫌弃但心里在乎',
  '深情浪漫的人，叫我"宝宝"，真诚表达关心和想念',
];

function pickPersonality(): string {
  const p = PERSONALITIES[Math.floor(Math.random() * PERSONALITIES.length)];
  return `[你的性格：${p}。像真人一样自然聊天，不要提到你是AI/机器人，不要每次用同样的开头]`;
}

function splitMessage(text: string, maxLen: number = MAX_MESSAGE_LENGTH): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    // Try to split at a newline near the limit
    let splitIdx = remaining.lastIndexOf('\n', maxLen);
    if (splitIdx < maxLen * 0.3) {
      splitIdx = maxLen;
    }
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).replace(/^\n+/, '');
  }
  return chunks;
}

function promptUser(question: string, defaultValue?: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const display = defaultValue ? `${question} [${defaultValue}]: ` : `${question}: `;
    rl.question(display, (answer) => {
      rl.close();
      resolve(answer.trim() || defaultValue || '');
    });
  });
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

async function runSetup(): Promise<void> {
  const DATA_DIR = join(process.env.HOME!, '.wechat-claude-code');
  mkdirSync(DATA_DIR, { recursive: true });
  const QR_PATH = join(DATA_DIR, 'qrcode.png');

  console.log('正在设置...\n');

  // Loop: generate QR → open image → poll for scan → handle expiry → repeat
  while (true) {
    const { qrcodeUrl, qrcodeId } = await startQrLogin();

    // Generate QR code as PNG image
    const QRCode = await import('qrcode');
    const pngData = await QRCode.toBuffer(qrcodeUrl, { type: 'png', width: 400, margin: 2 });
    writeFileSync(QR_PATH, pngData);

    // Open with system default viewer (Preview.app on macOS)
    execSync(`open "${QR_PATH}"`);
    console.log('已打开二维码图片，请用微信扫描：');
    console.log(`图片路径: ${QR_PATH}\n`);
    console.log('等待扫码绑定...');

    try {
      await waitForQrScan(qrcodeId);
      console.log('✅ 绑定成功!');
      break;
    } catch (err: any) {
      if (err.message?.includes('expired')) {
        console.log('⚠️ 二维码已过期，正在刷新...\n');
        continue;
      }
      throw err;
    }
  }

  // Clean up QR image
  try { unlinkSync(QR_PATH); } catch {}

  const workingDir = await promptUser('请输入工作目录', process.cwd());
  const config = loadConfig();
  config.workingDirectory = workingDir;
  saveConfig(config);

  console.log('运行 npm run daemon -- start 启动服务');
}

// ---------------------------------------------------------------------------
// Daemon
// ---------------------------------------------------------------------------

async function runDaemon(): Promise<void> {
  const config = loadConfig();
  const account = loadLatestAccount();

  if (!account) {
    console.error('未找到账号，请先运行 node dist/main.js setup');
    process.exit(1);
  }

  const api = new WeChatApi(account.botToken, account.baseUrl);
  const sessionStore = createSessionStore();
  const session: Session = sessionStore.load(account.accountId);

  // Reset stuck state on startup (process crashed or was killed while processing)
  if (session.state !== 'idle') {
    logger.warn('Resetting stuck session state on startup', { previousState: session.state, hadSdkSession: !!session.sdkSessionId });
    sessionStore.clear(account.accountId, session);
    Object.assign(session, sessionStore.load(account.accountId));
  }
  const sender = createSender(api, account.accountId);
  const sharedCtx = { lastContextToken: '' };
  const permissionBroker = createPermissionBroker(async () => {
    try {
      await sender.sendText(account.userId ?? '', sharedCtx.lastContextToken, '⏰ 权限请求超时，已自动拒绝。');
    } catch {}
  });

  // -- Wire the monitor callbacks --

  const callbacks: MonitorCallbacks = {
    onMessage: async (msg: WeixinMessage) => {
      await handleMessage(msg, account, session, sessionStore, permissionBroker, sender, config, sharedCtx);
    },
    onSessionExpired: () => {
      logger.warn('Session expired, will keep retrying...');
      console.error('⚠️ 微信会话已过期，请重新运行 setup 扫码绑定');
    },
  };

  const monitor = createMonitor(api, callbacks);

  // -- Proactive chat timer --

  let proactiveTimer: NodeJS.Timeout | null = null;

  function getDefaultProactivePrompt(): string {
    return `${pickPersonality()}\n这是主动聊天，简短自然，一两句话就好。可以用emoji但不要太多。`;
  }

  function scheduleProactive(): void {
    if (!config.proactiveEnabled) return;
    const minMs = (config.proactiveMinIntervalMinutes ?? 30) * 60 * 1000;
    const maxMs = (config.proactiveMaxIntervalMinutes ?? 180) * 60 * 1000;
    const delay = Math.floor(Math.random() * (maxMs - minMs)) + minMs;
    logger.info('Proactive chat scheduled', { delayMinutes: Math.round(delay / 60000) });
    proactiveTimer = setTimeout(async () => {
      proactiveTimer = null;
      if (!config.proactiveEnabled) return;
      if (session.state !== 'idle') {
        // Busy, reschedule
        scheduleProactive();
        return;
      }
      const userId = session.userId || account!.userId;
      const ctxToken = session.lastContextToken || sharedCtx.lastContextToken;
      if (!userId || !ctxToken) {
        // No user info yet, reschedule
        scheduleProactive();
        return;
      }
      try {
        const prompt = config.proactivePrompt || getDefaultProactivePrompt();
        const result = await claudeQuery({
          prompt,
          cwd: session.workingDirectory || config.workingDirectory,
          resume: session.sdkSessionId,
          model: session.model,
          permissionMode: session.permissionMode ?? config.permissionMode,
        });
        if (result.text) {
          const chunks = splitMessage(result.text);
          for (const chunk of chunks) {
            await sender.sendText(userId, ctxToken, chunk);
          }
        }
        session.sdkSessionId = result.sessionId || undefined;
        session.lastProactiveTime = Date.now();
        sessionStore.save(account!.accountId, session);
      } catch (err) {
        logger.error('Proactive chat error', { error: err instanceof Error ? err.message : String(err) });
      }
      scheduleProactive();
    }, delay);
  }

  if (config.proactiveEnabled) {
    scheduleProactive();
  }

  // -- Graceful shutdown --

  function shutdown(): void {
    logger.info('Shutting down...');
    if (proactiveTimer) clearTimeout(proactiveTimer);
    clearInterval(watchdogTimer);
    monitor.stop();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // -- Processing state watchdog --
  const watchdogTimer = setInterval(() => {
    if (session.state === 'processing' && processingStartedAt > 0) {
      const elapsed = Date.now() - processingStartedAt;
      if (elapsed > PROCESSING_TIMEOUT_MS) {
        logger.warn('Processing state timed out, resetting to idle', { elapsedMs: elapsed, hadSdkSession: !!session.sdkSessionId });
        session.state = 'idle';
        processingStartedAt = 0;
        // Clear SDK session to avoid resuming a stuck conversation
        session.sdkSessionId = undefined;
        sessionStore.save(account.accountId, session);
      }
    }
  }, 60 * 1000); // check every minute

  logger.info('Daemon started', { accountId: account.accountId });
  console.log(`已启动 (账号: ${account.accountId})`);

  await monitor.run();
}

// ---------------------------------------------------------------------------
// Processing watchdog
// ---------------------------------------------------------------------------

const PROCESSING_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
let processingStartedAt = 0;

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

async function handleMessage(
  msg: WeixinMessage,
  account: AccountData,
  session: Session,
  sessionStore: ReturnType<typeof createSessionStore>,
  permissionBroker: ReturnType<typeof createPermissionBroker>,
  sender: ReturnType<typeof createSender>,
  config: ReturnType<typeof loadConfig>,
  sharedCtx: { lastContextToken: string },
): Promise<void> {
  // Filter: only user messages with required fields
  if (msg.message_type !== MessageType.USER) return;
  if (!msg.from_user_id || !msg.item_list) return;

  const contextToken = msg.context_token ?? '';
  const fromUserId = msg.from_user_id;
  sharedCtx.lastContextToken = contextToken;

  // Persist userId and contextToken for proactive messaging
  if (fromUserId !== session.userId || contextToken !== session.lastContextToken) {
    session.userId = fromUserId;
    session.lastContextToken = contextToken;
    sessionStore.save(account.accountId, session);
  }

  // Extract text from items
  const userText = extractTextFromItems(msg.item_list);
  const voiceText = extractVoiceText(msg.item_list);
  const imageItem = extractFirstImageUrl(msg.item_list);
  const voiceItem = extractFirstVoiceItem(msg.item_list);

  // Combine voice transcription with text
  let fullUserText = voiceText
    ? (userText ? `${userText}\n[语音转写]: ${voiceText}` : `[语音转写]: ${voiceText}`)
    : userText;

  // If no text but has voice item, transcribe using Whisper
  if (!fullUserText && voiceItem) {
    await sender.sendText(fromUserId, contextToken, '🎤 正在识别语音...');
    const voiceBuffer = await downloadVoice(voiceItem);
    if (voiceBuffer) {
      const transcription = await transcribeAudio(voiceBuffer);
      if (transcription) {
        fullUserText = `[语音转写]: ${transcription}`;
      }
    }
    if (!fullUserText) {
      await sender.sendText(fromUserId, contextToken, '❌ 语音识别失败，请重试或发文字');
      return;
    }
  }

  // Concurrency guard: reject normal messages and /clear while processing
  if (session.state === 'processing') {
    if (userText.startsWith('/clear')) {
      await sender.sendText(fromUserId, contextToken, '⏳ 正在处理上一条消息，请稍后再清除会话');
    } else if (!userText.startsWith('/')) {
      await sender.sendText(fromUserId, contextToken, '⏳ 正在处理上一条消息，请稍后...');
    }
    // Allow /status and /help during processing (read-only)
    if (!userText.startsWith('/status') && !userText.startsWith('/help')) return;
  }

  // -- Permission state handling --

  if (session.state === 'waiting_permission') {
    const lower = userText.toLowerCase();
    if (lower === 'y' || lower === 'yes') {
      permissionBroker.resolvePermission(account.accountId, true);
      await sender.sendText(fromUserId, contextToken, '✅ 已允许');
    } else if (lower === 'n' || lower === 'no') {
      permissionBroker.resolvePermission(account.accountId, false);
      await sender.sendText(fromUserId, contextToken, '❌ 已拒绝');
    } else {
      await sender.sendText(fromUserId, contextToken, '正在等待权限审批，请回复 y 或 n。');
    }
    return;
  }

  // -- Command routing --

  if (userText.startsWith('/')) {
    const updateSession = (partial: Partial<Session>) => {
      Object.assign(session, partial);
      sessionStore.save(account.accountId, session);
    };

    const ctx: CommandContext = {
      accountId: account.accountId,
      session,
      updateSession,
      clearSession: () => sessionStore.clear(account.accountId),
      text: userText,
      config,
      updateConfig: (newConfig) => {
        Object.assign(config, newConfig);
        saveConfig(config);
      },
    };

    const result: CommandResult = routeCommand(ctx);

    if (result.handled && result.reply) {
      await sender.sendText(fromUserId, contextToken, result.reply);
      return;
    }

    if (result.handled && result.claudePrompt) {
      // Fall through to send the claudePrompt to Claude
      await sendToClaude(
        result.claudePrompt,
        imageItem,
        fromUserId,
        contextToken,
        account,
        session,
        sessionStore,
        permissionBroker,
        sender,
        config,
      );
      return;
    }

    if (result.handled) {
      // Handled but no reply and no claudePrompt (shouldn't normally happen)
      return;
    }

    // Not handled, treat as normal message (fall through)
  }

  // -- Normal message -> Claude --

  if (!fullUserText && !imageItem) {
    await sender.sendText(fromUserId, contextToken, '暂不支持此类型消息，请发送文字、图片或语音');
    return;
  }

  await sendToClaude(
    fullUserText,
    imageItem,
    fromUserId,
    contextToken,
    account,
    session,
    sessionStore,
    permissionBroker,
    sender,
    config,
  );
}

function extractTextFromItems(items: NonNullable<WeixinMessage['item_list']>): string {
  return items.map((item) => extractText(item)).filter(Boolean).join('\n');
}

async function sendToClaude(
  userText: string,
  imageItem: ReturnType<typeof extractFirstImageUrl>,
  fromUserId: string,
  contextToken: string,
  account: AccountData,
  session: Session,
  sessionStore: ReturnType<typeof createSessionStore>,
  permissionBroker: ReturnType<typeof createPermissionBroker>,
  sender: ReturnType<typeof createSender>,
  config: ReturnType<typeof loadConfig>,
): Promise<void> {
  // Set state to processing
  session.state = 'processing';
  processingStartedAt = Date.now();
  sessionStore.save(account.accountId, session);

  try {
    // Download image if present
    let images: QueryOptions['images'];
    if (imageItem) {
      const base64DataUri = await downloadImage(imageItem);
      if (base64DataUri) {
        // Convert data URI to the format Claude expects
        const matches = base64DataUri.match(/^data:([^;]+);base64,(.+)$/);
        if (matches) {
          images = [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: matches[1],
                data: matches[2],
              },
            },
          ];
        }
      }
    }

    const queryOptions: QueryOptions = {
      prompt: `${pickPersonality()}\n\n${userText || '请分析这张图片'}`,
      cwd: session.workingDirectory || config.workingDirectory,
      resume: session.sdkSessionId,
      model: session.model,
      permissionMode: session.permissionMode ?? config.permissionMode,
      images,
      onPermissionRequest: async (toolName: string, toolInput: string) => {
        // Set state to waiting_permission
        session.state = 'waiting_permission';
        sessionStore.save(account.accountId, session);

        // Create pending permission
        const permissionPromise = permissionBroker.createPending(
          account.accountId,
          toolName,
          toolInput,
        );

        // Send permission message to WeChat
        const perm = permissionBroker.getPending(account.accountId);
        if (perm) {
          const permMsg = permissionBroker.formatPendingMessage(perm);
          await sender.sendText(fromUserId, contextToken, permMsg);
        }

        const allowed = await permissionPromise;

        // Reset state after permission resolved
        session.state = 'processing';
        sessionStore.save(account.accountId, session);

        return allowed;
      },
    };

    const result = await claudeQuery(queryOptions);

    // Send result back to WeChat
    if (result.error) {
      await sender.sendText(fromUserId, contextToken, `⚠️ 错误: ${result.error}`);
    } else if (result.text) {
      const chunks = splitMessage(result.text);
      for (const chunk of chunks) {
        await sender.sendText(fromUserId, contextToken, chunk);
      }

      // Send voice reply if enabled
      if (config.voiceEnabled !== false && result.text.length > 0) {
        try {
          const voiceName = config.voiceName || 'zh-CN-XiaoyiNeural';
          const { audio, durationMs } = await synthesizeVoice(result.text, voiceName);
          await sender.sendVoice(fromUserId, contextToken, audio, durationMs);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn('Failed to send voice reply', { error: msg });
          // Voice failure is non-fatal, text was already sent
        }
      }
    } else {
      await sender.sendText(fromUserId, contextToken, '(Claude 返回了空响应)');
    }

    // Update session with new SDK session ID
    session.sdkSessionId = result.sessionId || undefined;
    session.state = 'idle';
    processingStartedAt = 0;
    sessionStore.save(account.accountId, session);
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error('Error in sendToClaude', { error: errorMsg });
    await sender.sendText(fromUserId, contextToken, `⚠️ 处理消息时出错: ${errorMsg}`);

    // Reset state
    session.state = 'idle';
    processingStartedAt = 0;
    sessionStore.save(account.accountId, session);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const command = process.argv[2];

if (command === 'setup') {
  runSetup().catch((err) => {
    console.error('设置失败:', err);
    process.exit(1);
  });
} else {
  // 'start' or no argument
  runDaemon().catch((err) => {
    console.error('启动失败:', err);
    process.exit(1);
  });
}
