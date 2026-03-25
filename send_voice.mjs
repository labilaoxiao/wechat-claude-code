import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const distDir = join(__dirname, 'dist');

const { WeChatApi } = await import('file://' + join(distDir, 'wechat', 'api.js'));
const { createSender } = await import('file://' + join(distDir, 'wechat', 'send.js'));
const { synthesizeVoice } = await import('file://' + join(distDir, 'tts.js'));

const account = JSON.parse(readFileSync('C:/Users/16836/.wechat-claude-code/accounts/17b605e29920@im.bot.json', 'utf-8'));
const session = JSON.parse(readFileSync('C:/Users/16836/.wechat-claude-code/sessions/17b605e29920@im.bot.json', 'utf-8'));

const text = '宝宝，我在修复语音功能呢，这是测试语音，你听听看能不能播放了';

const api = new WeChatApi(account.botToken, account.baseUrl);
const sender = createSender(api, account.accountId);
const { audio, durationMs } = await synthesizeVoice(text, 'zh-CN-XiaoyiNeural');
await sender.sendVoice(session.userId, session.lastContextToken, audio, durationMs);
console.log('Voice sent! duration: ' + durationMs + 'ms');
