import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const distDir = join(__dirname, 'dist');

const { WeChatApi } = await import('file://' + join(distDir, 'wechat', 'api.js'));
const { createSender } = await import('file://' + join(distDir, 'wechat', 'send.js'));

const account = JSON.parse(readFileSync('C:/Users/16836/.wechat-claude-code/accounts/17b605e29920@im.bot.json', 'utf-8'));
const session = JSON.parse(readFileSync('C:/Users/16836/.wechat-claude-code/sessions/17b605e29920@im.bot.json', 'utf-8'));

const text = '宝宝，这次换了一个新的编码器，专门给微信用的，你听听看能不能播放';

// Step 1: edge-tts -> MP3
const mp3File = join(tmpdir(), `pv-${Date.now()}.mp3`);
await new Promise((resolve, reject) => {
    execFile('python', ['-m', 'edge_tts', '--voice', 'zh-CN-XiaoyiNeural', '--text', text, '--write-media', mp3File], { timeout: 30_000 }, (err) => err ? reject(err) : resolve());
});
console.log('MP3:', readFileSync(mp3File).length, 'bytes');

// Step 2: MP3 -> WAV 16kHz mono
const ffmpegInstaller = await import('@ffmpeg-installer/ffmpeg');
const wavFile = join(tmpdir(), `pv-${Date.now()}.wav`);
await new Promise((resolve, reject) => {
    execFile(ffmpegInstaller.default.path, ['-y', '-i', mp3File, '-ar', '16000', '-ac', '1', wavFile], { timeout: 30_000 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`ffmpeg: ${stderr}`));
        else resolve();
    });
});
console.log('WAV:', readFileSync(wavFile).length, 'bytes');

// Step 3: WAV -> SILK via Python pysilk
const silkFile = join(tmpdir(), `pv-${Date.now()}.silk`);
await new Promise((resolve, reject) => {
    execFile('python', ['-c', `
import pysilk
with open(r'${wavFile.replace(/\\/g, '\\\\')}', 'rb') as fin, open(r'${silkFile.replace(/\\/g, '\\\\')}', 'wb') as fout:
    result = pysilk.encode(fin, fout, 16000, 24000, tencent=True)
    print(f'duration_ms={result}')
`], { timeout: 30_000 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`pysilk: ${stderr || err.message}`));
    else resolve();
    });
});
const silkData = readFileSync(silkFile);
console.log('SILK:', silkData.length, 'bytes');
console.log('Header:', Buffer.from(silkData.subarray(0, 12)).toString('hex'));

// Step 4: Send to WeChat
const api = new WeChatApi(account.botToken, account.baseUrl);
const sender = createSender(api, account.accountId);

// Parse duration from stdout
// Use a reasonable estimate: WAV size / (16000 * 2) * 1000
const durationMs = Math.round(readFileSync(wavFile).length / (16000 * 2) * 1000);
console.log('Estimated duration:', durationMs, 'ms');

await sender.sendVoice(session.userId, session.lastContextToken, silkData, durationMs);
console.log('Voice sent via pysilk!');

// Cleanup
for (const f of [mp3File, wavFile, silkFile]) {
    try { unlinkSync(f); } catch {}
}
