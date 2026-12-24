import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { telegramVars } from './telegram-env.mjs';

const execFileAsync = promisify(execFile);

// Constant script: notification text arrives only through the environment and is inserted
// as XML text nodes, so no title/body character is ever parsed as PowerShell source.
const WIN_SCRIPT = [
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
  '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$x.LoadXml(\'<toast><visual><binding template="ToastGeneric"><text/><text/></binding></visual></toast>\')',
  "$t = $x.GetElementsByTagName('text')",
  '$t.Item(0).AppendChild($x.CreateTextNode([string]$env:TURBO_NOTIFY_TITLE)) > $null',
  '$t.Item(1).AppendChild($x.CreateTextNode([string]$env:TURBO_NOTIFY_BODY)) > $null',
  "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))',
].join('\n');
const WIN_ENCODED = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64');

// Truncate by code points so a surrogate pair is never split.
const cut = (s, n) => [...String(s ?? '')].slice(0, n).join('');

// Parser-independent argv hardening: drop C0 controls except \t \n \r, and make sure no text
// field can start with "-" (a leading U+200B), so no CLI parser can take it for an option.
// Idempotent: sanitized text no longer starts with "-".
const safeText = (s) => {
  const t = String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  return t.startsWith('-') ? `\u200B${t}` : t;
};

export function desktopCommand(platform, title, body) {
  const t = safeText(title);
  const b = safeText(body);
  if (platform === 'win32') {
    return {
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', WIN_ENCODED],
      env: { TURBO_NOTIFY_TITLE: t, TURBO_NOTIFY_BODY: b },
    };
  }
  if (platform === 'darwin') {
    return {
      cmd: 'osascript',
      args: ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', t, b],
      env: {},
    };
  }
  if (platform === 'linux') return { cmd: 'notify-send', args: ['--', t, b], env: {} };
  return null;
}

// Both channels at once: a slow desktop notifier (a cold PowerShell) never holds Telegram back, and the whole call takes
// timeoutMs at most.
export async function notify(config, { title, body }, { platform = process.platform, exec = execFileAsync, fetchImpl = globalThis.fetch, env = process.env, timeoutMs = 10000 } = {}) {
  const desktop = async () => {
    if (!config?.notify?.desktop) return false;
    // sanitize before cutting so the U+200B guard still fits the 120/1000 caps
    const c = desktopCommand(platform, cut(safeText(title), 120), cut(safeText(body), 1000));
    if (!c) return false;
    try {
      await exec(c.cmd, c.args, { windowsHide: true, timeout: timeoutMs, env: { ...process.env, ...c.env } });
      return true;
    } catch {
      // desktop notifier missing or timed out: telegram may still deliver
      return false;
    }
  };
  const telegram = async () => {
    const bot = telegramVars(env);
    if (!(config?.notify?.telegram && bot.TURBO_TELEGRAM_TOKEN && bot.TURBO_TELEGRAM_CHAT && fetchImpl)) return false;
    try {
      const r = await fetchImpl(`https://api.telegram.org/bot${bot.TURBO_TELEGRAM_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: bot.TURBO_TELEGRAM_CHAT, text: cut(`${title}\n${body}`, 4000) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return !!r?.ok;
    } catch {
      // network down or timed out: notification is best-effort
      return false;
    }
  };
  const [d, t] = await Promise.all([desktop(), telegram()]);
  return { desktop: d, telegram: t };
}

// Review of 2026-12-24: the supervisor's notices were sent once and recorded as told, whatever became of them: ten seconds
// without a network, and the owner on the phone never heard that a phase waits for them. A channel that did not take one
// gets it again as the watchdog's do (lib/watchdog.mjs), three sends at most, five minutes apart.
// tell(text, { now, still }) sends as notify does and returns its result; still: whether the notice is still true when
// its turn comes (a question answered meanwhile is not told again). again(now), once a tick: the oldest notice that is
// due on each channel, one each, so a long outage never holds a tick up. Kept in memory: a restart tells nothing twice.
const RETRY_MS = 5 * 60 * 1000;
const TRIES = 3;
export function retryingNotify(config, { send = notify } = {}) {
  const channels = ['desktop', 'telegram'].filter((c) => config?.notify?.[c]);
  let waiting = [];
  return {
    async tell(text, { now = new Date(), still = () => true } = {}) {
      const r = await send(config, text);
      for (const channel of channels) if (!r?.[channel]) waiting.push({ text, channel, still, sends: 1, at: now.getTime() });
      return r;
    },
    async again(now = new Date()) {
      await Promise.all(channels.map(async (channel) => {
        const w = waiting.find((x) => x.channel === channel && now.getTime() - x.at >= RETRY_MS);
        if (!w) return;
        const done = !w.still() || (await send({ ...config, notify: { [channel]: true } }, w.text))?.[channel];
        Object.assign(w, { sends: w.sends + 1, at: now.getTime() });
        if (done || w.sends >= TRIES) waiting = waiting.filter((x) => x !== w);
      }));
    },
  };
}
