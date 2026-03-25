import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { logger } from './logger.js';

/**
 * Transcribe audio buffer to text using local Whisper.
 * The audio is saved to a temp file, then passed to Whisper CLI.
 */
export async function transcribeAudio(audioBuffer: Buffer): Promise<string | null> {
  const tmpFile = join(tmpdir(), `wcc-voice-${Date.now()}.silk`);

  try {
    // Write audio data to temp file
    writeFileSync(tmpFile, audioBuffer);
    logger.info('Running Whisper transcription', { tmpFile, size: audioBuffer.length });

    const text = await new Promise<string>((resolve, reject) => {
      const args = [
        tmpFile,
        '--model', 'base',
        '--language', 'zh',
        '--output_format', 'txt',
        '--output_dir', tmpdir(),
        '--no_timestamps',
      ];

      execFile('whisper', args, { timeout: 120_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          logger.error('Whisper process failed', { error: error.message, stderr: stderr.slice(-500) });
          reject(new Error(`Whisper failed: ${error.message}`));
          return;
        }

        // Whisper outputs the transcription to stdout
        const trimmed = stdout.trim();
        if (trimmed) {
          resolve(trimmed);
        } else {
          // Try reading the output file
          const outFile = tmpFile.replace(/\.silk$/, '.txt');
          if (existsSync(outFile)) {
            const { readFileSync } = require('node:fs');
            const content = readFileSync(outFile, 'utf-8').trim();
            try { unlinkSync(outFile); } catch {}
            resolve(content);
          } else {
            resolve('');
          }
        }
      });
    });

    if (text) {
      logger.info('Whisper transcription succeeded', { textLength: text.length });
    } else {
      logger.warn('Whisper returned empty transcription');
    }

    return text || null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Audio transcription failed', { error: msg });
    return null;
  } finally {
    try { unlinkSync(tmpFile); } catch {}
    // Also clean up any .txt output file
    const txtFile = tmpFile.replace(/\.silk$/, '.txt');
    try { unlinkSync(txtFile); } catch {}
  }
}
