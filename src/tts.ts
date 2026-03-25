import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { logger } from './logger.js';

const DEFAULT_VOICE = 'zh-CN-XiaoyiNeural';

/**
 * Convert MP3 audio to SILK format using ffmpeg + silk-wasm.
 * Returns SILK audio as a Buffer.
 */
async function mp3ToSilk(mp3Buffer: Buffer): Promise<{ silkBuffer: Buffer; durationMs: number }> {
  const mp3File = join(tmpdir(), `wcc-tts-mp3-${Date.now()}.mp3`);
  const pcmFile = join(tmpdir(), `wcc-tts-pcm-${Date.now()}.pcm`);
  const silkFile = join(tmpdir(), `wcc-tts-silk-${Date.now()}.silk`);

  try {
    // Step 1: Write MP3 to temp file
    writeFileSync(mp3File, mp3Buffer);

    // Step 2: Convert MP3 to PCM (16kHz, 16-bit, mono) using ffmpeg
    await new Promise<void>(async (resolve, reject) => {
      const ffmpegInstaller = await import('@ffmpeg-installer/ffmpeg');
      const ffmpegPath = ffmpegInstaller.default.path;
      const args = [
        '-i', mp3File,
        '-f', 's16le',
        '-ar', '16000',
        '-ac', '1',
        pcmFile,
      ];
      execFile(ffmpegPath, args, { timeout: 30_000 }, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`ffmpeg failed: ${error.message}\n${stderr}`));
          return;
        }
        resolve();
      });
    });

    // Step 3: Read PCM data
    const pcmData = readFileSync(pcmFile);
    logger.debug('PCM data ready', { size: pcmData.length });

    // Step 4: Convert PCM to SILK using silk-wasm
    // silk-wasm output: 0x02 + #!SILK_V3 + frames (skip the 0x02 prefix byte)
    const silk = await import('silk-wasm');
    const result = await silk.encode(pcmData, 16000);
    const silkData = Buffer.from(result.data).subarray(1); // skip 0x02 prefix, keep #!SILK_V3 + frames

    logger.info('SILK encoding completed', { size: silkData.length, duration: result.duration });
    return { silkBuffer: silkData, durationMs: result.duration };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('MP3 to SILK conversion failed', { error: msg });
    throw new Error(`MP3 to SILK conversion failed: ${msg}`);
  } finally {
    for (const f of [mp3File, pcmFile, silkFile]) {
      try { unlinkSync(f); } catch {}
    }
  }
}

/**
 * Synthesize speech from text using Python edge-tts, then convert to SILK.
 * Returns { audio: Buffer, durationMs: number }.
 */
export async function synthesizeVoice(text: string, voiceName: string = DEFAULT_VOICE): Promise<{ audio: Buffer; durationMs: number }> {
  const mp3File = join(tmpdir(), `wcc-tts-${Date.now()}.mp3`);

  try {
    // Step 1: Generate MP3 using Python edge-tts
    await new Promise<void>((resolve, reject) => {
      const args = [
        '-m', 'edge_tts',
        '--voice', voiceName,
        '--text', text,
        '--write-media', mp3File,
      ];

      execFile('python', args, { timeout: 30_000 }, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`edge-tts CLI failed: ${error.message}\n${stderr}`));
          return;
        }
        resolve();
      });
    });

    const mp3Data = readFileSync(mp3File);
    logger.info('TTS MP3 generated', { voice: voiceName, size: mp3Data.length });

    // Step 2: Convert MP3 to SILK for WeChat
    const { silkBuffer, durationMs } = await mp3ToSilk(mp3Data);
    return { audio: silkBuffer, durationMs };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('TTS synthesis failed', { error: msg });
    throw new Error(`TTS synthesis failed: ${msg}`);
  } finally {
    try { unlinkSync(mp3File); } catch {}
  }
}
