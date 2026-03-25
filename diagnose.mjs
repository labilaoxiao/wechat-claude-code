import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const distDir = join(__dirname, 'dist');

const { synthesizeVoice } = await import('file://' + join(distDir, 'tts.js'));

// Step 1: Generate SILK and examine header
console.log('=== Step 1: Generate SILK audio ===');
const { audio, durationMs } = await synthesizeVoice('测试', 'zh-CN-XiaoyiNeural');
console.log('SILK size:', audio.length, 'bytes');
console.log('Duration:', durationMs, 'ms');
console.log('First 20 bytes (hex):', Buffer.from(audio.subarray(0, 20)).toString('hex'));
console.log('First 10 bytes (ascii):', audio.subarray(0, 10).toString('ascii'));
console.log('SILK header check:', audio.subarray(0, 9).toString('ascii'));

// Save SILK file for inspection
const silkPath = join('D:\\Skills', 'test_output.silk');
writeFileSync(silkPath, audio);
console.log('Saved to:', silkPath);

// Step 2: Also generate raw silk-wasm output (with 0x02 prefix) for comparison
console.log('\n=== Step 2: Compare with raw silk-wasm output ===');
const mp3File = join(tmpdir(), `diag-test-${Date.now()}.mp3`);
await new Promise((resolve, reject) => {
    execFile('python', ['-m', 'edge_tts', '--voice', 'zh-CN-XiaoyiNeural', '--text', '测试', '--write-media', mp3File], { timeout: 30_000 }, (error) => {
        if (error) reject(error);
        else resolve();
    });
});

const ffmpegInstaller = await import('@ffmpeg-installer/ffmpeg');
const pcmFile = join(tmpdir(), `diag-pcm-${Date.now()}.pcm`);
await new Promise((resolve, reject) => {
    execFile(ffmpegInstaller.default.path, ['-i', mp3File, '-f', 's16le', '-ar', '16000', '-ac', '1', pcmFile], { timeout: 30_000 }, (error) => {
        if (error) reject(error);
        else resolve();
    });
});

const pcmData = readFileSync(pcmFile);
console.log('PCM size:', pcmData.length, 'bytes');

const silk = await import('silk-wasm');
const rawResult = await silk.encode(pcmData, 16000);
const rawData = Buffer.from(rawResult.data);
console.log('Raw silk-wasm size:', rawData.length, 'bytes');
console.log('Raw first 20 bytes (hex):', Buffer.from(rawData.subarray(0, 20)).toString('hex'));
console.log('Raw first 10 bytes (ascii):', rawData.subarray(0, 10).toString('ascii'));

// Save raw version too
writeFileSync(join('D:\\Skills', 'test_raw.silk'), rawData);
console.log('Raw saved to D:\\Skills\\test_raw.silk');

// Step 3: Check AES padding
console.log('\n=== Step 3: Check AES padding ===');
const rawsize = audio.length;
const paddedSize = Math.floor((rawsize + 15) / 16) * 16;
const correctPaddedSize = rawsize % 16 === 0 ? rawsize + 16 : paddedSize;
console.log('rawsize:', rawsize);
console.log('Current aesEcbPaddedSize:', paddedSize);
console.log('Correct PKCS7 padded size (for non-multiple-16):', paddedSize);
console.log('Would differ if size was multiple of 16');

// Step 4: Check playtime value
console.log('\n=== Step 4: playtime analysis ===');
console.log('durationMs from silk-wasm:', durationMs);
console.log('playtime sent to WeChat:', durationMs);
console.log('Possible formats:');
console.log('  As ms:', durationMs);
console.log('  As seconds:', (durationMs / 1000).toFixed(1));
console.log('  As centiseconds:', Math.round(durationMs / 10));
