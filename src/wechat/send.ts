import { createHash, randomBytes } from 'node:crypto';
import { WeChatApi } from './api.js';
import { MessageItemType, MessageType, MessageState, UploadMediaType, type MessageItem, type OutboundMessage } from './types.js';
import { aesEcbPaddedSize, encryptAesEcb } from './crypto.js';
import { logger } from '../logger.js';

export function createSender(api: WeChatApi, botAccountId: string) {
  let clientCounter = 0;

  function generateClientId(): string {
    return `wcc-${Date.now()}-${++clientCounter}`;
  }

  async function sendText(toUserId: string, contextToken: string, text: string): Promise<void> {
    const clientId = generateClientId();

    const items: MessageItem[] = [
      {
        type: MessageItemType.TEXT,
        text_item: { text },
      },
    ];

    const msg: OutboundMessage = {
      from_user_id: botAccountId,
      to_user_id: toUserId,
      client_id: clientId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      context_token: contextToken,
      item_list: items,
    };

    logger.info('Sending text message', { toUserId, clientId, textLength: text.length });
    await api.sendMessage({ msg });
    logger.info('Text message sent', { toUserId, clientId });
  }

  async function sendVoice(toUserId: string, contextToken: string, audioBuffer: Buffer, durationMs: number): Promise<void> {
    const clientId = generateClientId();

    // 1. Prepare encryption key and file key
    const aesKey = randomBytes(16);
    const aesKeyHex = aesKey.toString('hex');
    const filekey = randomBytes(16).toString('hex');

    // 2. Compute MD5 of plaintext
    const md5 = createHash('md5').update(audioBuffer).digest('hex');

    // 3. Compute encrypted size (PKCS7 padding: ceil((size+1)/16)*16)
    const rawsize = audioBuffer.length;
    const filesize = aesEcbPaddedSize(rawsize);

    // 4. Get upload parameters
    logger.info('Requesting upload URL', { rawsize, filesize });
    const uploadResp = await api.getUploadUrl({
      filekey,
      media_type: UploadMediaType.VOICE,
      to_user_id: toUserId,
      rawsize,
      rawfilemd5: md5,
      filesize,
      no_need_thumb: true,
      aeskey: aesKeyHex,
      base_info: { channel_version: '1.0.2' },
    });

    if (!uploadResp.upload_param) {
      throw new Error(`getUploadUrl failed: ret=${uploadResp.ret}, retmsg=${uploadResp.retmsg}`);
    }

    // 5. Encrypt audio data with our AES key
    const encrypted = encryptAesEcb(aesKey, audioBuffer);

    // 6. Upload encrypted data to CDN, get back encrypted param
    const encryptedParam = await api.uploadToCdn(uploadResp.upload_param, filekey, encrypted);

    // 7. Send voice message referencing the uploaded file
    const playtimeMs = durationMs;
    const items: MessageItem[] = [
      {
        type: MessageItemType.VOICE,
        voice_item: {
          media: {
            aes_key: Buffer.from(aesKeyHex, 'hex').toString('base64'),
            encrypt_query_param: encryptedParam,
            encrypt_type: 1,
          },
          encode_type: 6,
          bits_per_sample: 16,
          sample_rate: 16000,
          playtime: playtimeMs,
        },
      },
    ];

    const msg: OutboundMessage = {
      from_user_id: botAccountId,
      to_user_id: toUserId,
      client_id: clientId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      context_token: contextToken,
      item_list: items,
    };

    logger.info('Sending voice message', { toUserId, clientId, audioSize: audioBuffer.length });
    await api.sendMessage({ msg });
    logger.info('Voice message sent', { toUserId, clientId });
  }

  return { sendText, sendVoice };
}
