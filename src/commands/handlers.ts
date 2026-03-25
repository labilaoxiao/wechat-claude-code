import type { CommandContext, CommandResult } from './router.js';
import { scanAllSkills, formatSkillList, findSkill, type SkillInfo } from '../claude/skill-scanner.js';
import type { Config } from '../config.js';

const HELP_TEXT = `可用命令：

  /help           显示帮助
  /clear          清除当前会话
  /model <名称>   切换 Claude 模型
  /status         查看当前会话状态
  /skills         列出已安装的 skill
  /proactive on   开启主动闲聊
  /proactive off  关闭主动闲聊
  /proactive status 查看主动闲聊状态
  /proactive interval <分钟> <分钟>  设置间隔范围
  /voice on       开启语音回复（默认开启）
  /voice off      关闭语音回复
  /voice <音色>   切换 TTS 音色
  /voice status   查看语音设置
  /<skill> [参数] 触发已安装的 skill

直接输入文字即可与 Claude Code 对话`;

// 缓存 skill 列表，避免每次命令都扫描文件系统
let cachedSkills: SkillInfo[] | null = null;
let lastScanTime = 0;
const CACHE_TTL = 60_000; // 60秒

function getSkills(): SkillInfo[] {
  const now = Date.now();
  if (!cachedSkills || now - lastScanTime > CACHE_TTL) {
    cachedSkills = scanAllSkills();
    lastScanTime = now;
  }
  return cachedSkills;
}

/** 清除缓存，用于 /skills 命令强制刷新 */
export function invalidateSkillCache(): void {
  cachedSkills = null;
}

export function handleHelp(_args: string): CommandResult {
  return { reply: HELP_TEXT, handled: true };
}

export function handleClear(ctx: CommandContext): CommandResult {
  const newSession = ctx.clearSession();
  Object.assign(ctx.session, newSession);
  return { reply: '✅ 会话已清除，下次消息将开始新会话。', handled: true };
}

export function handleModel(ctx: CommandContext, args: string): CommandResult {
  if (!args) {
    return { reply: '用法: /model <模型名称>\n例: /model claude-sonnet-4-6', handled: true };
  }
  ctx.updateSession({ model: args });
  return { reply: `✅ 模型已切换为: ${args}`, handled: true };
}

export function handleStatus(ctx: CommandContext): CommandResult {
  const s = ctx.session;
  const lines = [
    '📊 会话状态',
    '',
    `工作目录: ${s.workingDirectory}`,
    `模型: ${s.model ?? '默认'}`,
    `会话ID: ${s.sdkSessionId ?? '无'}`,
    `状态: ${s.state}`,
  ];
  return { reply: lines.join('\n'), handled: true };
}

export function handleSkills(): CommandResult {
  invalidateSkillCache();
  const skills = getSkills();
  if (skills.length === 0) {
    return { reply: '未找到已安装的 skill。', handled: true };
  }
  const lines = skills.map(s => `/${s.name} — ${s.description}`);
  return { reply: `📋 已安装的 Skill (${skills.length}):\n\n${lines.join('\n')}`, handled: true };
}

export function handleUnknown(cmd: string, args: string): CommandResult {
  const skills = getSkills();
  const skill = findSkill(skills, cmd);

  if (skill) {
    const prompt = args ? `Use the ${skill.name} skill: ${args}` : `Use the ${skill.name} skill`;
    return { handled: true, claudePrompt: prompt };
  }

  return {
    handled: true,
    reply: `未找到 skill: ${cmd}\n输入 /skills 查看可用列表`,
  };
}

export function handleProactive(args: string, config: Config, updateConfig: (c: Config) => void): CommandResult {
  const sub = args.toLowerCase().split(/\s+/)[0] || '';
  const rest = args.substring(sub.length).trim();

  switch (sub) {
    case 'on':
      config.proactiveEnabled = true;
      if (!config.proactiveMinIntervalMinutes) config.proactiveMinIntervalMinutes = 30;
      if (!config.proactiveMaxIntervalMinutes) config.proactiveMaxIntervalMinutes = 180;
      updateConfig(config);
      return {
        handled: true,
        reply: `✅ 主动闲聊已开启\n间隔: ${config.proactiveMinIntervalMinutes}-${config.proactiveMaxIntervalMinutes} 分钟（随机）`,
      };
    case 'off':
      config.proactiveEnabled = false;
      updateConfig(config);
      return { handled: true, reply: '✅ 主动闲聊已关闭' };
    case 'status':
      return {
        handled: true,
        reply: [
          '📊 主动闲聊状态',
          '',
          `状态: ${config.proactiveEnabled ? '🟢 已开启' : '🔴 已关闭'}`,
          `间隔: ${config.proactiveMinIntervalMinutes ?? 30}-${config.proactiveMaxIntervalMinutes ?? 180} 分钟（随机）`,
        ].join('\n'),
      };
    case 'interval': {
      const parts = rest.split(/\s+/).map(Number).filter(n => !isNaN(n) && n > 0);
      if (parts.length < 2) {
        return { handled: true, reply: '用法: /proactive interval <最小分钟> <最大分钟>\n例: /proactive interval 30 180' };
      }
      const [min, max] = parts;
      if (min >= max) {
        return { handled: true, reply: '❌ 最小间隔必须小于最大间隔' };
      }
      config.proactiveMinIntervalMinutes = min;
      config.proactiveMaxIntervalMinutes = max;
      updateConfig(config);
      return { handled: true, reply: `✅ 间隔已更新为 ${min}-${max} 分钟` };
    }
    default:
      return {
        handled: true,
        reply: '用法:\n  /proactive on — 开启\n  /proactive off — 关闭\n  /proactive status — 查看状态\n  /proactive interval <min> <max> — 设置间隔',
      };
  }
}

export function handleVoice(args: string, config: Config, updateConfig: (c: Config) => void): CommandResult {
  const sub = args.toLowerCase().split(/\s+/)[0] || '';
  const rest = args.substring(sub.length).trim();

  switch (sub) {
    case 'on':
      config.voiceEnabled = true;
      updateConfig(config);
      return { handled: true, reply: '✅ 语音回复已开启' };
    case 'off':
      config.voiceEnabled = false;
      updateConfig(config);
      return { handled: true, reply: '✅ 语音回复已关闭' };
    case 'status':
      return {
        handled: true,
        reply: [
          '🎤 语音设置',
          '',
          `状态: ${config.voiceEnabled !== false ? '🟢 已开启' : '🔴 已关闭'}`,
          `音色: ${config.voiceName || 'zh-CN-XiaoyiNeural (晓伊-甜妹)'}`,
        ].join('\n'),
      };
    default: {
      // Treat as voice name
      if (rest || args) {
        const voiceName = rest || args;
        config.voiceName = voiceName;
        updateConfig(config);
        return { handled: true, reply: `✅ 音色已切换为: ${voiceName}` };
      }
      return {
        handled: true,
        reply: '用法:\n  /voice on — 开启语音回复\n  /voice off — 关闭语音回复\n  /voice status — 查看状态\n  /voice <音色名> — 切换音色\n\n可用音色:\n  zh-CN-XiaoyiNeural (晓伊-甜妹)\n  zh-CN-XiaoxiaoNeural (晓晓-温柔)\n  zh-CN-XiaochenNeural (晓辰-年轻)',
      };
    }
  }
}
